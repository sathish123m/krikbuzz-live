import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { asc } from 'drizzle-orm';
import type { Router } from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { AiProvider, AiProvenance } from '../src/ai/ai.provider.js';
import { createApp, type CreateAppOptions } from '../src/app.js';
import { closeDatabase, db } from '../src/db/client.js';
import { chatMessages } from '../src/db/schema.js';
import {
  DEMO_ADMIN_ACCOUNT,
  DEMO_FAN_ACCOUNT,
  seedDemoMatch,
  seedDemoUsers,
} from '../src/db/seed.js';
import { createSlidingWindowRateLimiter } from '../src/http/rate-limit.js';
import { createChatRouter } from '../src/modules/chat/chat.routes.js';
import { createChatService, type ChatMessageDto } from '../src/modules/chat/chat.service.js';
import { createModerationService } from '../src/modules/chat/moderation.js';
import { attachRealtimeGateway, type RealtimeGateway } from '../src/realtime/gateway.js';
import { createRealtimeHub, type RealtimeHub } from '../src/realtime/hub.js';
import type { ServerFrame } from '../src/realtime/protocol.js';
import { resetDatabase } from './helpers/db.js';

const TEST_CORS_ORIGIN = 'http://localhost:5173';

const fallbackProvenance: AiProvenance = {
  source: 'fallback',
  provider: 'deterministic',
  model: null,
};

interface Session {
  token: string;
  user: {
    id: string;
    email: string;
    name: string;
    role: 'fan' | 'admin';
  };
}

type ChatFrame = Extract<ServerFrame, { type: 'chat' }>;

interface TestRealtimeServer {
  app: ReturnType<typeof createApp>;
  server: Server;
  gateway: RealtimeGateway;
  hub: RealtimeHub;
  wsBaseUrl: string;
  close(): Promise<void>;
}

interface TestWebSocketClient {
  socket: WebSocket;
  frames: ServerFrame[];
  waitFor(predicate: () => boolean, timeoutMs?: number, description?: string): Promise<void>;
  waitForClose(timeoutMs?: number): Promise<{ code: number; reason: string }>;
}

function createTestApp(options: Partial<CreateAppOptions> = {}) {
  return createApp({
    corsOrigin: TEST_CORS_ORIGIN,
    readinessProbe: async () => true,
    ...options,
  });
}

function expectErrorEnvelope(body: unknown, requestId: string, code: string, error: string): void {
  expect(body).toEqual({ error, code, requestId });
  expect(Object.keys(body as Record<string, unknown>).sort()).toEqual([
    'code',
    'error',
    'requestId',
  ]);
}

async function loginAs(
  app: ReturnType<typeof createTestApp>,
  account: { email: string; password: string },
): Promise<Session> {
  const response = await request(app)
    .post('/api/auth/login')
    .send({ email: account.email, password: account.password })
    .expect(200);
  return response.body as Session;
}

function submitChat(
  app: ReturnType<typeof createTestApp>,
  token: string,
  body: unknown,
  matchId = 'demo',
) {
  return request(app)
    .post(`/api/matches/${matchId}/chat/messages`)
    .set('authorization', `Bearer ${token}`)
    .send(body as object);
}

async function selectChatRows() {
  return db.select().from(chatMessages).orderBy(asc(chatMessages.createdAt), asc(chatMessages.id));
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function chatFrames(client: Pick<TestWebSocketClient, 'frames'>): ChatMessageDto[] {
  return client.frames
    .filter((frame): frame is ChatFrame => frame.type === 'chat')
    .map((frame) => frame.message);
}

function fakeProvider(overrides: Partial<AiProvider> = {}): AiProvider {
  const aiProvenance: AiProvenance = {
    source: 'ai',
    provider: 'openai-compatible',
    model: 'fake-model',
  };

  return {
    isConfigured: () => true,
    provenance: () => aiProvenance,
    complete: async () => ({
      ok: true,
      text: JSON.stringify({ allowed: true, categories: [] }),
      provenance: aiProvenance,
    }),
    ...overrides,
  };
}

async function startChatServer(options: {
  hub?: RealtimeHub;
  chatRouter?: Router;
}): Promise<TestRealtimeServer> {
  const hub = options.hub ?? createRealtimeHub();
  const app = createApp({
    corsOrigin: TEST_CORS_ORIGIN,
    readinessProbe: async () => true,
    realtimeHub: hub,
    ...(options.chatRouter ? { chatRouter: options.chatRouter } : {}),
  });
  const server = createServer(app);
  const gateway = attachRealtimeGateway(server, { hub });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };

    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });

  const address = server.address() as AddressInfo | null;
  if (!address) {
    throw new Error('Chat test server did not bind to a port');
  }

  let closed = false;

  return {
    app,
    server,
    gateway,
    hub,
    wsBaseUrl: `ws://127.0.0.1:${address.port}`,
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;

      try {
        await gateway.close();
      } finally {
        hub.close();
        await new Promise<void>((resolve) => {
          if (!server.listening) {
            resolve();
            return;
          }
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
    },
  };
}

function createWebSocketClient(
  server: TestRealtimeServer,
  path: string,
  sockets: WebSocket[],
): TestWebSocketClient {
  const socket = new WebSocket(`${server.wsBaseUrl}${path}`);
  sockets.push(socket);

  const frames: ServerFrame[] = [];
  const waiters = new Set<() => void>();
  let closeInfo: { code: number; reason: string } | undefined;
  let socketError: Error | undefined;

  const notify = (): void => {
    for (const waiter of [...waiters]) {
      waiter();
    }
  };

  socket.on('message', (data) => {
    try {
      frames.push(JSON.parse(data.toString()) as ServerFrame);
    } catch (error) {
      socketError = error instanceof Error ? error : new Error(String(error));
    }
    notify();
  });

  socket.on('close', (code, reason) => {
    closeInfo = { code, reason: reason.toString() };
    notify();
  });

  socket.on('error', (error) => {
    socketError = error;
    notify();
  });

  function waitFor(
    predicate: () => boolean,
    timeoutMs = 5000,
    description = 'condition',
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (predicate()) {
        resolve();
        return;
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        waiters.delete(check);
        resolve();
      };
      const check = (): void => {
        if (predicate()) {
          finish();
        }
      };

      waiters.add(check);
      timer = setTimeout(() => {
        waiters.delete(check);
        reject(
          new Error(
            `Timed out waiting for ${description}; frames=${JSON.stringify(
              frames,
            )}; close=${JSON.stringify(closeInfo)}; error=${socketError?.message ?? 'none'}`,
          ),
        );
      }, timeoutMs);
      check();
    });
  }

  return {
    socket,
    frames,
    waitFor,
    async waitForClose(timeoutMs = 5000) {
      await waitFor(() => closeInfo !== undefined, timeoutMs, 'socket close');
      if (!closeInfo) {
        throw new Error('Socket closed without close info');
      }
      return closeInfo;
    },
  };
}

async function withChatServer(
  options: { hub?: RealtimeHub; chatRouter?: Router },
  run: (server: TestRealtimeServer, sockets: WebSocket[]) => Promise<void>,
): Promise<void> {
  const server = await startChatServer(options);
  const sockets: WebSocket[] = [];

  try {
    await run(server, sockets);
  } finally {
    for (const socket of sockets) {
      try {
        socket.terminate();
      } catch {
        // The socket may already be closed.
      }
    }
    await server.close();
  }
}

describe('chat API and realtime', () => {
  beforeEach(async () => {
    await resetDatabase();
    await seedDemoMatch(db);
    await seedDemoUsers(db);
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it('validates auth, bodies, queries, and unknown matches', async () => {
    const app = createTestApp();
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);

    const emptyHistory = await request(app).get('/api/matches/demo/chat/messages').expect(200);
    expect(emptyHistory.body).toEqual({ messages: [] });

    const unknownGet = await request(app)
      .get('/api/matches/nope/chat/messages')
      .set('x-request-id', 'chat-unknown-get')
      .expect(404);
    expectErrorEnvelope(unknownGet.body, 'chat-unknown-get', 'MATCH_NOT_FOUND', 'Match not found');

    const unknownPost = await submitChat(app, fan.token, { text: 'hello' }, 'nope')
      .set('x-request-id', 'chat-unknown-post')
      .expect(404);
    expectErrorEnvelope(
      unknownPost.body,
      'chat-unknown-post',
      'MATCH_NOT_FOUND',
      'Match not found',
    );

    const noToken = await request(app)
      .post('/api/matches/demo/chat/messages')
      .set('x-request-id', 'chat-no-token')
      .send({ text: 'hello' })
      .expect(401);
    expectErrorEnvelope(noToken.body, 'chat-no-token', 'UNAUTHORIZED', 'Unauthorized');

    const invalidBodies: unknown[] = [
      {},
      { text: '' },
      { text: '   ' },
      { text: 'a'.repeat(501) },
      { text: 123 },
      { text: 'hello', extra: true },
      { text: 'hello', userId: fan.user.id },
      [],
    ];

    for (const body of invalidBodies) {
      const response = await submitChat(app, fan.token, body)
        .set('x-request-id', 'chat-invalid-body')
        .expect(400);
      expectErrorEnvelope(
        response.body,
        'chat-invalid-body',
        'INVALID_BODY',
        'Invalid request body',
      );
    }

    const invalidQueries = [
      '?limit=0',
      '?limit=101',
      '?limit=abc',
      '?limit=1.5',
      '?limit=1&limit=2',
      '?limit=',
      '?unknown=1',
    ];

    for (const query of invalidQueries) {
      const response = await request(app)
        .get(`/api/matches/demo/chat/messages${query}`)
        .set('x-request-id', 'chat-invalid-query')
        .expect(400);
      expectErrorEnvelope(
        response.body,
        'chat-invalid-query',
        'INVALID_QUERY',
        'Invalid query parameters',
      );
    }

    expect(await selectChatRows()).toHaveLength(0);
  });

  it('stores benign messages, lists them chronologically with names, and leaks no sensitive fields', async () => {
    const app = createTestApp();
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    const firstResponse = await submitChat(app, fan.token, { text: '  What a six!  ' }).expect(201);
    expect(firstResponse.body).toEqual({
      message: {
        id: expect.any(String),
        matchId: 'demo',
        userId: fan.user.id,
        name: fan.user.name,
        text: 'What a six!',
        createdAt: expect.any(String),
      },
      moderation: {
        decision: 'allowed',
        source: 'fallback',
        model: null,
      },
    });
    expect(Object.keys(firstResponse.body).sort()).toEqual(['message', 'moderation']);
    expect(Object.keys(firstResponse.body.message).sort()).toEqual([
      'createdAt',
      'id',
      'matchId',
      'name',
      'text',
      'userId',
    ]);
    expect(Object.keys(firstResponse.body.moderation).sort()).toEqual([
      'decision',
      'model',
      'source',
    ]);
    expect(Number.isNaN(Date.parse(firstResponse.body.message.createdAt as string))).toBe(false);

    const rowsAfterFirst = await selectChatRows();
    expect(rowsAfterFirst).toHaveLength(1);
    expect(rowsAfterFirst[0]).toMatchObject({
      id: firstResponse.body.message.id,
      matchId: 'demo',
      userId: fan.user.id,
      text: 'What a six!',
    });

    await sleep(5);

    const secondResponse = await submitChat(app, admin.token, {
      text: 'What a catch!',
    }).expect(201);
    expect(secondResponse.body.message).toMatchObject({
      matchId: 'demo',
      userId: admin.user.id,
      name: admin.user.name,
      text: 'What a catch!',
    });
    expect(secondResponse.body.moderation).toEqual({
      decision: 'allowed',
      source: 'fallback',
      model: null,
    });

    const history = await request(app).get('/api/matches/demo/chat/messages').expect(200);
    expect(history.body).toEqual({
      messages: [firstResponse.body.message, secondResponse.body.message],
    });
    expect(Object.keys(history.body)).toEqual(['messages']);

    const serialised = JSON.stringify([firstResponse.body, secondResponse.body, history.body]);
    expect(serialised).not.toContain('passwordHash');
    expect(serialised).not.toContain('email');
    expect(serialised).not.toContain(fan.user.email);
    expect(serialised).not.toContain(admin.user.email);
    expect(serialised).not.toContain('AI_API_KEY');
  });

  it('returns the latest messages for GET limit in ascending chronological order', async () => {
    const app = createTestApp();
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    const inserted = await db
      .insert(chatMessages)
      .values([
        {
          matchId: 'demo',
          userId: fan.user.id,
          text: 'first',
          createdAt: new Date('2026-01-01T00:00:01.000Z'),
        },
        {
          matchId: 'demo',
          userId: admin.user.id,
          text: 'second',
          createdAt: new Date('2026-01-01T00:00:02.000Z'),
        },
        {
          matchId: 'demo',
          userId: fan.user.id,
          text: 'third',
          createdAt: new Date('2026-01-01T00:00:03.000Z'),
        },
      ])
      .returning({ id: chatMessages.id, text: chatMessages.text });

    const byText = new Map(inserted.map((row) => [row.text, row.id]));
    const limited = await request(app).get('/api/matches/demo/chat/messages?limit=2').expect(200);
    expect(limited.body).toEqual({
      messages: [
        {
          id: byText.get('second'),
          matchId: 'demo',
          userId: admin.user.id,
          name: admin.user.name,
          text: 'second',
          createdAt: '2026-01-01T00:00:02.000Z',
        },
        {
          id: byText.get('third'),
          matchId: 'demo',
          userId: fan.user.id,
          name: fan.user.name,
          text: 'third',
          createdAt: '2026-01-01T00:00:03.000Z',
        },
      ],
    });

    const defaultLimit = await request(app).get('/api/matches/demo/chat/messages').expect(200);
    expect(
      (defaultLimit.body.messages as Array<{ text: string }>).map((message) => message.text),
    ).toEqual(['first', 'second', 'third']);
  });

  it('rejects abusive and spam messages without inserting or broadcasting', async () => {
    const hub = createRealtimeHub();
    const publishSpy = vi.spyOn(hub, 'publishChat');
    const app = createTestApp({ realtimeHub: hub });
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);

    for (const text of ['fuck you', 'visit https://example.com', 'aaaaaaaaaaaa']) {
      const response = await submitChat(app, fan.token, { text })
        .set('x-request-id', 'chat-rejected')
        .expect(422);
      expectErrorEnvelope(
        response.body,
        'chat-rejected',
        'MESSAGE_REJECTED',
        'Message rejected by moderation',
      );
    }

    expect(await selectChatRows()).toHaveLength(0);
    expect(publishSpy).not.toHaveBeenCalled();
  });

  it('rejects a benign message when injected AI moderation rejects it, without insert or broadcast', async () => {
    const hub = createRealtimeHub();
    const publishSpy = vi.spyOn(hub, 'publishChat');
    const complete = vi.fn<AiProvider['complete']>(async () => ({
      ok: true,
      text: JSON.stringify({ allowed: false, categories: ['abuse'] }),
      provenance: {
        source: 'ai',
        provider: 'openai-compatible',
        model: 'fake-model',
      },
    }));
    const moderationService = createModerationService(fakeProvider({ complete }));
    const chatService = createChatService({
      database: db,
      moderationService,
      realtimeHub: hub,
    });
    const app = createTestApp({
      realtimeHub: hub,
      chatRouter: createChatRouter({ chatService }),
    });
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);

    const response = await submitChat(app, fan.token, { text: 'benign text' })
      .set('x-request-id', 'chat-ai-rejected')
      .expect(422);
    expectErrorEnvelope(
      response.body,
      'chat-ai-rejected',
      'MESSAGE_REJECTED',
      'Message rejected by moderation',
    );
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]?.[0]).toMatchObject({ user: 'benign text' });
    expect(await selectChatRows()).toHaveLength(0);
    expect(publishSpy).not.toHaveBeenCalled();
  });

  it('allows messages with fallback provenance when the injected provider fails', async () => {
    const moderationService = createModerationService(
      fakeProvider({
        complete: async () => ({
          ok: false,
          reason: 'provider_error',
          provenance: fallbackProvenance,
        }),
      }),
    );
    const chatService = createChatService({ database: db, moderationService });
    const app = createTestApp({ chatRouter: createChatRouter({ chatService }) });
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);

    const response = await submitChat(app, fan.token, { text: 'What a six!' }).expect(201);
    expect(response.body.moderation).toEqual({
      decision: 'allowed',
      source: 'fallback',
      model: null,
    });
    expect(await selectChatRows()).toHaveLength(1);
  });

  it('reports AI moderation provenance and model when the injected provider allows', async () => {
    const moderationService = createModerationService(fakeProvider());
    const chatService = createChatService({ database: db, moderationService });
    const app = createTestApp({ chatRouter: createChatRouter({ chatService }) });
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);

    const response = await submitChat(app, fan.token, { text: 'What a six!' }).expect(201);
    expect(response.body.moderation).toEqual({
      decision: 'allowed',
      source: 'ai',
      model: 'fake-model',
    });
    expect(await selectChatRows()).toHaveLength(1);
  });

  it('rate limits per user with Retry-After and never inserts or broadcasts rejected attempts', async () => {
    let now = 1000;
    const rateLimiter = createSlidingWindowRateLimiter({
      max: 2,
      windowMs: 10_000,
      now: () => now,
    });
    const hub = createRealtimeHub();
    const publishSpy = vi.spyOn(hub, 'publishChat');
    const chatService = createChatService({
      database: db,
      rateLimiter,
      realtimeHub: hub,
    });
    const app = createTestApp({
      realtimeHub: hub,
      chatRouter: createChatRouter({ chatService }),
    });
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    await submitChat(app, fan.token, { text: 'one' }).expect(201);
    await submitChat(app, fan.token, { text: 'two' }).expect(201);
    expect(await selectChatRows()).toHaveLength(2);
    expect(publishSpy).toHaveBeenCalledTimes(2);

    const limited = await submitChat(app, fan.token, { text: 'three' })
      .set('x-request-id', 'chat-rate-limited')
      .expect(429);
    expect(limited.headers['retry-after']).toBe('10');
    expectErrorEnvelope(limited.body, 'chat-rate-limited', 'RATE_LIMITED', 'Too many messages');
    expect(await selectChatRows()).toHaveLength(2);
    expect(publishSpy).toHaveBeenCalledTimes(2);

    await submitChat(app, admin.token, { text: 'other user' }).expect(201);
    expect(await selectChatRows()).toHaveLength(3);
    expect(publishSpy).toHaveBeenCalledTimes(3);

    now = 11_000;
    await submitChat(app, fan.token, { text: 'after window' }).expect(201);
    expect(await selectChatRows()).toHaveLength(4);
    expect(publishSpy).toHaveBeenCalledTimes(4);
  });

  it('broadcasts chat over /ws, buffers handshake chat, does not replay it, and skips rejected or limited posts', async () => {
    const hub = createRealtimeHub();
    const rateLimiter = createSlidingWindowRateLimiter({
      max: 4,
      windowMs: 10_000,
      now: () => 1000,
    });
    const chatService = createChatService({
      database: db,
      rateLimiter,
      realtimeHub: hub,
    });
    const chatRouter = createChatRouter({ chatService });

    const handshakeMessages: ChatMessageDto[] = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        matchId: 'demo',
        userId: '00000000-0000-4000-8000-000000000010',
        name: 'Demo Fan',
        text: 'Handshake one',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        matchId: 'demo',
        userId: '00000000-0000-4000-8000-000000000010',
        name: 'Demo Fan',
        text: 'Handshake two',
        createdAt: '2026-01-01T00:00:01.000Z',
      },
    ];

    const originalSubscribe = hub.subscribe.bind(hub);
    let injectHandshake = true;
    hub.subscribe = (matchId, ballListener, chatListener) => {
      const subscription = originalSubscribe(matchId, ballListener, chatListener);
      if (injectHandshake && matchId === 'demo') {
        injectHandshake = false;
        hub.publishChat(matchId, handshakeMessages[0]!);
        hub.publishChat(matchId, handshakeMessages[1]!);
      }
      return subscription;
    };

    await withChatServer({ hub, chatRouter }, async (server, sockets) => {
      const fan = await loginAs(server.app, DEMO_FAN_ACCOUNT);

      const clientOne = createWebSocketClient(server, '/ws?matchId=demo&afterSeq=0', sockets);
      await clientOne.waitFor(
        () =>
          clientOne.frames.some((frame) => frame.type === 'ready') &&
          chatFrames(clientOne).length === 2,
        5000,
        'ready and buffered handshake chat',
      );
      expect(clientOne.frames).toEqual([
        { type: 'ready', matchId: 'demo', lastSeq: 0 },
        { type: 'chat', message: handshakeMessages[0] },
        { type: 'chat', message: handshakeMessages[1] },
      ]);

      const clientTwo = createWebSocketClient(server, '/ws?matchId=demo&afterSeq=0', sockets);
      await clientTwo.waitFor(
        () => clientTwo.frames.some((frame) => frame.type === 'ready'),
        5000,
        'reconnecting client ready',
      );
      await sleep(50);
      expect(clientTwo.frames).toEqual([{ type: 'ready', matchId: 'demo', lastSeq: 0 }]);

      const liveOneResponse = await submitChat(server.app, fan.token, {
        text: 'Live one',
      }).expect(201);
      const liveOne = liveOneResponse.body.message as ChatMessageDto;
      await clientOne.waitFor(
        () => chatFrames(clientOne).some((message) => message.id === liveOne.id),
        5000,
        'client one live chat',
      );
      await clientTwo.waitFor(
        () => chatFrames(clientTwo).some((message) => message.id === liveOne.id),
        5000,
        'client two live chat',
      );
      expect(clientOne.frames[3]).toEqual({ type: 'chat', message: liveOne });
      expect(clientTwo.frames[1]).toEqual({ type: 'chat', message: liveOne });

      const rejectedResponse = await submitChat(server.app, fan.token, {
        text: 'fuck this',
      })
        .set('x-request-id', 'ws-chat-rejected')
        .expect(422);
      expectErrorEnvelope(
        rejectedResponse.body,
        'ws-chat-rejected',
        'MESSAGE_REJECTED',
        'Message rejected by moderation',
      );
      await sleep(50);
      expect(chatFrames(clientOne)).toEqual([...handshakeMessages, liveOne]);
      expect(chatFrames(clientTwo)).toEqual([liveOne]);
      expect(await selectChatRows()).toHaveLength(1);

      const liveTwoResponse = await submitChat(server.app, fan.token, {
        text: 'Live two',
      }).expect(201);
      const liveTwo = liveTwoResponse.body.message as ChatMessageDto;
      await clientOne.waitFor(
        () => chatFrames(clientOne).some((message) => message.id === liveTwo.id),
        5000,
        'client one second live chat',
      );
      await clientTwo.waitFor(
        () => chatFrames(clientTwo).some((message) => message.id === liveTwo.id),
        5000,
        'client two second live chat',
      );

      clientOne.socket.terminate();
      await clientOne.waitForClose();
      await sleep(50);

      const liveThreeResponse = await submitChat(server.app, fan.token, {
        text: 'Live three',
      }).expect(201);
      const liveThree = liveThreeResponse.body.message as ChatMessageDto;
      await clientTwo.waitFor(
        () => chatFrames(clientTwo).some((message) => message.id === liveThree.id),
        5000,
        'client two third live chat',
      );

      const limitedResponse = await submitChat(server.app, fan.token, {
        text: 'Live four',
      })
        .set('x-request-id', 'ws-chat-limited')
        .expect(429);
      expect(limitedResponse.headers['retry-after']).toBe('10');
      expectErrorEnvelope(
        limitedResponse.body,
        'ws-chat-limited',
        'RATE_LIMITED',
        'Too many messages',
      );
      await sleep(50);
      expect(chatFrames(clientTwo)).toEqual([liveOne, liveTwo, liveThree]);
      expect(await selectChatRows()).toHaveLength(3);

      expect(clientOne.frames).toEqual([
        { type: 'ready', matchId: 'demo', lastSeq: 0 },
        { type: 'chat', message: handshakeMessages[0] },
        { type: 'chat', message: handshakeMessages[1] },
        { type: 'chat', message: liveOne },
        { type: 'chat', message: liveTwo },
      ]);
      expect(clientTwo.frames).toEqual([
        { type: 'ready', matchId: 'demo', lastSeq: 0 },
        { type: 'chat', message: liveOne },
        { type: 'chat', message: liveTwo },
        { type: 'chat', message: liveThree },
      ]);

      const lateClient = createWebSocketClient(server, '/ws?matchId=demo&afterSeq=0', sockets);
      await lateClient.waitFor(
        () => lateClient.frames.some((frame) => frame.type === 'ready'),
        5000,
        'late client ready',
      );
      await sleep(100);
      expect(lateClient.frames).toEqual([{ type: 'ready', matchId: 'demo', lastSeq: 0 }]);
    });
  });
});

describe('realtime hub chat buffering', () => {
  it('buffers chat for inactive subscribers until activation and does not replay it to new subscribers', () => {
    const hub = createRealtimeHub();
    const received: ChatMessageDto[] = [];
    const message = (id: string): ChatMessageDto => ({
      id,
      matchId: 'demo',
      userId: '00000000-0000-4000-8000-000000000010',
      name: 'Demo Fan',
      text: `message ${id}`,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    const subscription = hub.subscribe(
      'demo',
      () => undefined,
      (chat) => received.push(chat),
    );

    hub.publishChat('demo', message('1'));
    hub.publishChat('demo', message('2'));
    expect(received).toEqual([]);

    subscription.activate(0);
    expect(received.map((chat) => chat.id)).toEqual(['1', '2']);

    hub.publishChat('demo', message('3'));
    expect(received.map((chat) => chat.id)).toEqual(['1', '2', '3']);

    subscription.unsubscribe();
    hub.publishChat('demo', message('4'));
    expect(received.map((chat) => chat.id)).toEqual(['1', '2', '3']);

    const lateReceived: ChatMessageDto[] = [];
    const lateSubscription = hub.subscribe(
      'demo',
      () => undefined,
      (chat) => lateReceived.push(chat),
    );
    lateSubscription.activate(0);
    expect(lateReceived).toEqual([]);
    lateSubscription.unsubscribe();
    hub.close();
  });
});
