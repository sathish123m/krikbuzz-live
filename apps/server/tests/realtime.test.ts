import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { closeDatabase, db } from '../src/db/client.js';
import { DEMO_ADMIN_ACCOUNT, seedDemoMatch, seedDemoUsers } from '../src/db/seed.js';
import type { CommentaryDto } from '../src/modules/analysis/commentary.service.js';
import type { BallDto } from '../src/modules/matches/matches.service.js';
import { attachRealtimeGateway, type RealtimeGateway } from '../src/realtime/gateway.js';
import { createRealtimeHub, type RealtimeHub } from '../src/realtime/hub.js';
import type { ServerFrame } from '../src/realtime/protocol.js';
import { resetDatabase } from './helpers/db.js';

const TEST_CORS_ORIGIN = 'http://localhost:5173';

type BallFrame = Extract<ServerFrame, { type: 'ball' }>;
type CommentaryFrame = Extract<ServerFrame, { type: 'commentary' }>;
type ReadyFrame = Extract<ServerFrame, { type: 'ready' }>;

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
  waitForBalls(count: number, timeoutMs?: number): Promise<BallDto[]>;
  waitForCommentaries(count: number, timeoutMs?: number): Promise<CommentaryDto[]>;
  send(value: unknown): void;
}

function ballFrames(client: TestWebSocketClient): BallDto[] {
  return client.frames
    .filter((frame): frame is BallFrame => frame.type === 'ball')
    .map((frame) => frame.ball);
}

function commentaryFrames(client: TestWebSocketClient): CommentaryDto[] {
  return client.frames
    .filter((frame): frame is CommentaryFrame => frame.type === 'commentary')
    .map((frame) => frame.commentary);
}

async function startRealtimeServer(): Promise<TestRealtimeServer> {
  const hub = createRealtimeHub();
  const app = createApp({
    corsOrigin: TEST_CORS_ORIGIN,
    readinessProbe: async () => true,
    realtimeHub: hub,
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
    throw new Error('Realtime test server did not bind to a port');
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

  const client: TestWebSocketClient = {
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
    async waitForBalls(count, timeoutMs = 5000) {
      await waitFor(() => ballFrames(client).length >= count, timeoutMs, `${count} ball frames`);
      return ballFrames(client);
    },
    async waitForCommentaries(count, timeoutMs = 5000) {
      await waitFor(
        () => commentaryFrames(client).length >= count,
        timeoutMs,
        `${count} commentary frames`,
      );
      return commentaryFrames(client);
    },
    send(value) {
      socket.send(typeof value === 'string' ? value : JSON.stringify(value));
    },
  };

  return client;
}

async function loginAdmin(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await request(app)
    .post('/api/auth/login')
    .send({ email: DEMO_ADMIN_ACCOUNT.email, password: DEMO_ADMIN_ACCOUNT.password })
    .expect(200);
  return response.body.token as string;
}

async function simulate(
  app: ReturnType<typeof createApp>,
  adminToken: string,
  count: number,
): Promise<BallDto[]> {
  const response = await request(app)
    .post('/api/matches/demo/simulate')
    .set('authorization', `Bearer ${adminToken}`)
    .send({ count })
    .expect(200);
  return response.body.balls as BallDto[];
}

async function withRealtimeServer(
  run: (server: TestRealtimeServer, sockets: WebSocket[]) => Promise<void>,
): Promise<void> {
  const server = await startRealtimeServer();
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

describe('realtime WebSocket gateway', () => {
  beforeEach(async () => {
    await resetDatabase();
    await seedDemoMatch(db);
    await seedDemoUsers(db);
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it('rejects invalid queries and unknown matches with error frames and close 1008', async () => {
    await withRealtimeServer(async (server, sockets) => {
      const invalidPaths = [
        '/ws',
        '/ws?matchId=',
        '/ws?matchId=demo&unknown=1',
        '/ws?matchId=demo&afterSeq=-1',
        '/ws?matchId=demo&afterSeq=abc',
        '/ws?matchId=demo&afterSeq=2147483648',
        '/ws?matchId=demo&afterSeq=0&afterSeq=1',
        '/ws?matchId=demo&matchId=demo',
      ];

      for (const path of invalidPaths) {
        const client = createWebSocketClient(server, path, sockets);
        const close = await client.waitForClose();
        expect(close.code).toBe(1008);
        expect(client.frames).toEqual([
          {
            type: 'error',
            code: 'INVALID_QUERY',
            message: 'Invalid query parameters',
          },
        ]);
      }

      const missingMatch = createWebSocketClient(server, '/ws?matchId=nope&afterSeq=0', sockets);
      const close = await missingMatch.waitForClose();
      expect(close.code).toBe(1008);
      expect(missingMatch.frames).toEqual([
        {
          type: 'error',
          code: 'MATCH_NOT_FOUND',
          message: 'Match not found',
        },
      ]);
    });
  });

  it('streams ready, live balls, and replay with no duplicates or gaps', async () => {
    await withRealtimeServer(async (server, sockets) => {
      const adminToken = await loginAdmin(server.app);

      const liveClient = createWebSocketClient(server, '/ws?matchId=demo&afterSeq=0', sockets);
      await liveClient.waitFor(
        () => liveClient.frames.some((frame) => frame.type === 'ready'),
        5000,
        'initial ready',
      );
      expect(liveClient.frames).toEqual([{ type: 'ready', matchId: 'demo', lastSeq: 0 }]);

      const firstBatch = await simulate(server.app, adminToken, 3);
      expect(firstBatch.map((ball) => ball.seq)).toEqual([1, 2, 3]);

      const liveBalls = await liveClient.waitForBalls(3);
      expect(liveBalls.map((ball) => ball.seq)).toEqual([1, 2, 3]);
      const liveCommentaries = await liveClient.waitForCommentaries(3);
      expect(liveCommentaries.map((commentary) => commentary.seq)).toEqual([1, 2, 3]);
      expect(liveClient.frames.map((frame) => frame.type)).toEqual([
        'ready',
        'ball',
        'commentary',
        'ball',
        'commentary',
        'ball',
        'commentary',
      ]);

      const replayingClient = createWebSocketClient(server, '/ws?matchId=demo&afterSeq=1', sockets);
      await replayingClient.waitFor(
        () => replayingClient.frames.some((frame) => frame.type === 'ready'),
        5000,
        'replay ready',
      );

      const readyFrame = replayingClient.frames.find(
        (frame): frame is ReadyFrame => frame.type === 'ready',
      );
      expect(readyFrame).toEqual({ type: 'ready', matchId: 'demo', lastSeq: 3 });
      expect(replayingClient.frames.map((frame) => frame.type)).toEqual(['ball', 'ball', 'ready']);
      expect(ballFrames(replayingClient).map((ball) => ball.seq)).toEqual([2, 3]);
      expect(commentaryFrames(replayingClient)).toEqual([]);

      const nextBatch = await simulate(server.app, adminToken, 1);
      expect(nextBatch.map((ball) => ball.seq)).toEqual([4]);

      const replayedAndLiveBalls = await replayingClient.waitForBalls(3);
      expect(replayedAndLiveBalls.map((ball) => ball.seq)).toEqual([2, 3, 4]);
      const liveAfterReplay = await replayingClient.waitForCommentaries(1);
      expect(liveAfterReplay.map((commentary) => commentary.seq)).toEqual([4]);
      expect(replayingClient.frames.map((frame) => frame.type)).toEqual([
        'ball',
        'ball',
        'ready',
        'ball',
        'commentary',
      ]);
    });
  });

  it('broadcasts balls committed through the existing ball ingestion endpoint', async () => {
    await withRealtimeServer(async (server, sockets) => {
      const adminToken = await loginAdmin(server.app);
      const client = createWebSocketClient(server, '/ws?matchId=demo&afterSeq=0', sockets);
      await client.waitFor(
        () => client.frames.some((frame) => frame.type === 'ready'),
        5000,
        'initial ready',
      );

      await request(server.app)
        .post('/api/matches/demo/balls')
        .send({
          innings: 1,
          over: 0,
          ballInOver: 1,
          batter: 'Asha',
          bowler: 'Bina',
        })
        .expect(401);

      await request(server.app)
        .post('/api/matches/demo/balls')
        .set('authorization', `Bearer ${adminToken}`)
        .send({
          innings: 1,
          over: 0,
          ballInOver: 1,
          batter: 'Asha',
          bowler: 'Bina',
          seq: 99,
        })
        .expect(400);

      const created = await request(server.app)
        .post('/api/matches/demo/balls')
        .set('authorization', `Bearer ${adminToken}`)
        .send({
          innings: 1,
          over: 0,
          ballInOver: 1,
          batter: 'Asha',
          bowler: 'Bina',
          runsOffBat: 4,
        })
        .expect(201);

      const balls = await client.waitForBalls(1);
      expect(balls).toEqual([created.body.ball]);
      expect(balls[0]?.seq).toBe(1);
      const commentaries = await client.waitForCommentaries(1);
      expect(commentaries.map((commentary) => commentary.seq)).toEqual([1]);
      expect(client.frames.map((frame) => frame.type)).toEqual(['ready', 'ball', 'commentary']);
    });
  });

  it('converges clients connected while simulation is publishing', async () => {
    await withRealtimeServer(async (server, sockets) => {
      const adminToken = await loginAdmin(server.app);
      const simulatePromise = Promise.resolve().then(() =>
        request(server.app)
          .post('/api/matches/demo/simulate')
          .set('authorization', `Bearer ${adminToken}`)
          .send({ count: 5 })
          .then((response) => response),
      );

      const clients = Array.from({ length: 5 }, () =>
        createWebSocketClient(server, '/ws?matchId=demo&afterSeq=0', sockets),
      );

      const response = await simulatePromise;
      expect(response.status).toBe(200);

      for (const client of clients) {
        await client.waitFor(
          () =>
            client.frames.some((frame) => frame.type === 'ready') && ballFrames(client).length >= 5,
          10000,
          'ready and 5 balls',
        );

        const balls = ballFrames(client);
        expect(balls.map((ball) => ball.seq)).toEqual([1, 2, 3, 4, 5]);
        expect(client.frames.filter((frame) => frame.type === 'ready')).toHaveLength(1);

        const readyIndex = client.frames.findIndex((frame) => frame.type === 'ready');
        const ready = client.frames[readyIndex] as ReadyFrame;
        const framesBeforeReady = client.frames.slice(0, readyIndex);
        const ballsBeforeReady = framesBeforeReady.filter(
          (frame): frame is BallFrame => frame.type === 'ball',
        );
        expect(ready.lastSeq).toBe(ballsBeforeReady.length);
        expect(ballsBeforeReady.map((frame) => frame.ball.seq)).toEqual(
          Array.from({ length: ready.lastSeq }, (_, index) => index + 1),
        );
        expect(framesBeforeReady.some((frame) => frame.type === 'commentary')).toBe(false);

        const liveCommentaries = commentaryFrames(client);
        const liveCommentarySeqs = liveCommentaries.map((commentary) => commentary.seq);
        expect(new Set(liveCommentarySeqs).size).toBe(liveCommentarySeqs.length);
        expect(liveCommentarySeqs).toEqual([...liveCommentarySeqs].sort((a, b) => a - b));
        for (const seq of liveCommentarySeqs) {
          expect(balls.map((ball) => ball.seq)).toContain(seq);
        }
      }
    });
  });

  it('delivers live balls to 50 connected clients in order after replay', async () => {
    await withRealtimeServer(async (server, sockets) => {
      const adminToken = await loginAdmin(server.app);
      const initial = await simulate(server.app, adminToken, 3);
      expect(initial.map((ball) => ball.seq)).toEqual([1, 2, 3]);

      const clients = Array.from({ length: 50 }, () =>
        createWebSocketClient(server, '/ws?matchId=demo&afterSeq=3', sockets),
      );

      await Promise.all(
        clients.map((client) =>
          client.waitFor(
            () => client.frames.length === 1 && client.frames[0]?.type === 'ready',
            10000,
            'ready at seq 3',
          ),
        ),
      );

      for (const client of clients) {
        expect(client.frames).toEqual([{ type: 'ready', matchId: 'demo', lastSeq: 3 }]);
      }

      const nextBatch = await simulate(server.app, adminToken, 3);
      expect(nextBatch.map((ball) => ball.seq)).toEqual([4, 5, 6]);

      await Promise.all(clients.map((client) => client.waitForBalls(3, 15000)));
      await Promise.all(clients.map((client) => client.waitForCommentaries(3, 15000)));

      for (const client of clients) {
        expect(client.frames.map((frame) => frame.type)).toEqual([
          'ready',
          'ball',
          'commentary',
          'ball',
          'commentary',
          'ball',
          'commentary',
        ]);
        expect(ballFrames(client).map((ball) => ball.seq)).toEqual([4, 5, 6]);
        expect(commentaryFrames(client).map((commentary) => commentary.seq)).toEqual([4, 5, 6]);
      }
    });
  }, 20000);

  it('responds to ping frames and ignores malformed or unsupported inbound messages', async () => {
    await withRealtimeServer(async (server, sockets) => {
      const client = createWebSocketClient(server, '/ws?matchId=demo&afterSeq=0', sockets);
      await client.waitFor(
        () => client.frames.some((frame) => frame.type === 'ready'),
        5000,
        'initial ready',
      );

      client.send({ type: 'ping' });
      await client.waitFor(
        () => client.frames.some((frame) => frame.type === 'pong'),
        5000,
        'first pong',
      );

      client.send('not-json');
      client.send({ type: 'unknown' });
      client.send({ hello: 'world' });
      client.send({ type: 'ping' });

      await client.waitFor(
        () => client.frames.filter((frame) => frame.type === 'pong').length >= 2,
        5000,
        'second pong',
      );

      expect(client.frames).toEqual([
        { type: 'ready', matchId: 'demo', lastSeq: 0 },
        { type: 'pong' },
        { type: 'pong' },
      ]);
    });
  });
});
