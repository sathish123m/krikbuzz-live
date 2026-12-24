import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { AiProvider, AiProvenance } from '../src/ai/ai.provider.js';
import { extractNumericTokens, isGroundedInFactSheet } from '../src/ai/grounding.js';
import { createApp, type CreateAppOptions } from '../src/app.js';
import { closeDatabase, db } from '../src/db/client.js';
import { balls, matches } from '../src/db/schema.js';
import {
  DEMO_ADMIN_ACCOUNT,
  DEMO_FAN_ACCOUNT,
  seedDemoMatch,
  seedDemoUsers,
} from '../src/db/seed.js';
import { createSlidingWindowRateLimiter } from '../src/http/rate-limit.js';
import { createAnalysisRouter } from '../src/modules/analysis/analysis.routes.js';
import { createAskService, type AskService } from '../src/modules/analysis/ask.service.js';
import {
  buildDeterministicCommentary,
  createCommentaryService,
  type CommentaryDto,
  type CommentaryService,
} from '../src/modules/analysis/commentary.service.js';
import { buildBallFactSheet, buildMatchFactSheet } from '../src/modules/analysis/fact-sheet.js';
import { createMatchesService, type BallDto } from '../src/modules/matches/matches.service.js';
import { ingestBallSchema } from '../src/modules/matches/matches.schema.js';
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

const aiProvenance: AiProvenance = {
  source: 'ai',
  provider: 'openai-compatible',
  model: 'fake-model',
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

type CommentaryFrame = Extract<ServerFrame, { type: 'commentary' }>;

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

function submitAsk(
  app: ReturnType<typeof createTestApp>,
  token: string,
  body: unknown,
  matchId = 'demo',
) {
  return request(app)
    .post(`/api/matches/${matchId}/ask`)
    .set('authorization', `Bearer ${token}`)
    .send(body as object);
}

async function ingestBall(
  app: ReturnType<typeof createTestApp>,
  adminToken: string,
  payload: Record<string, unknown>,
  matchId = 'demo',
): Promise<BallDto> {
  const response = await request(app)
    .post(`/api/matches/${matchId}/balls`)
    .set('authorization', `Bearer ${adminToken}`)
    .send({
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 0,
      extraRuns: 0,
      isLegal: true,
      isWicket: false,
      ...payload,
    })
    .expect(201);
  return response.body.ball as BallDto;
}

function fakeProvider(overrides: Partial<AiProvider> = {}): AiProvider {
  return {
    isConfigured: () => true,
    provenance: () => aiProvenance,
    complete: async () => ({
      ok: true,
      text: 'A grounded response.',
      provenance: aiProvenance,
    }),
    ...overrides,
  };
}

function makeBallDto(overrides: Partial<BallDto> = {}): BallDto {
  return {
    seq: 1,
    cycle: 1,
    innings: 1,
    over: 0,
    ballInOver: 1,
    batter: 'Asha',
    bowler: 'Bina',
    runsOffBat: 0,
    extraRuns: 0,
    isLegal: true,
    isWicket: false,
    dismissedBatter: null,
    dismissalType: null,
    commentary: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeCommentaryDto(seq: number, overrides: Partial<CommentaryDto> = {}): CommentaryDto {
  return {
    matchId: 'demo',
    seq,
    cycle: 1,
    innings: 1,
    over: 0,
    ballInOver: seq,
    text: `Commentary ${seq}.`,
    provenance: fallbackProvenance,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000, description = 'condition') {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await sleep(1);
  }
}

function commentaryFrames(client: Pick<TestWebSocketClient, 'frames'>): CommentaryDto[] {
  return client.frames
    .filter((frame): frame is CommentaryFrame => frame.type === 'commentary')
    .map((frame) => frame.commentary);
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

async function startRealtimeServer(options: {
  hub: RealtimeHub;
  commentaryService?: CommentaryService;
}): Promise<TestRealtimeServer> {
  const app = createTestApp({
    realtimeHub: options.hub,
    ...(options.commentaryService ? { commentaryService: options.commentaryService } : {}),
  });
  const server = createServer(app);
  const gateway = attachRealtimeGateway(server, { hub: options.hub });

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
    throw new Error('Analysis test server did not bind to a port');
  }

  let closed = false;

  return {
    app,
    server,
    gateway,
    hub: options.hub,
    wsBaseUrl: `ws://127.0.0.1:${address.port}`,
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;

      try {
        await gateway.close();
      } finally {
        options.hub.close();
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

beforeEach(async () => {
  await resetDatabase();
  await seedDemoMatch(db);
  await seedDemoUsers(db);
});

afterAll(async () => {
  await closeDatabase();
});

describe('analysis grounding, fact sheets, and deterministic commentary', () => {
  it('extracts numeric tokens with thousands separators and decimals and grounds text', () => {
    expect(extractNumericTokens('Score 1,234.50 at 2.3 and 12,345')).toEqual([
      '1234.50',
      '2.3',
      '12345',
    ]);
    expect(extractNumericTokens('No numbers here')).toEqual([]);

    expect(isGroundedInFactSheet('No numbers here', 'Score 12/2')).toBe(true);
    expect(isGroundedInFactSheet('Score 12/2', 'Score 12/2')).toBe(true);
    expect(isGroundedInFactSheet('Score 12/2', { numericTokens: ['12', '2'] })).toBe(true);
    expect(isGroundedInFactSheet('Score 99/2', 'Score 12/2')).toBe(false);
    expect(isGroundedInFactSheet('Score 1,234', 'Total 1234')).toBe(true);
  });

  it('derives grounded numbers only from factual values and never from IDs or timestamps', async () => {
    const matchId = '550e8400-e29b-41d4-a716-446655440000';

    await db.insert(matches).values({
      id: matchId,
      title: 'Alpha vs Beta',
      venue: 'Neutral Ground',
      homeTeam: 'Alpha',
      awayTeam: 'Beta',
      oversPerInnings: 10,
      status: 'live',
      currentInnings: 1,
      createdAt: new Date('2037-08-09T10:11:12.345Z'),
    });
    await db.insert(balls).values({
      matchId,
      seq: 1,
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 2,
      extraRuns: 0,
      isLegal: true,
      isWicket: false,
      createdAt: new Date('2038-09-10T11:12:13.456Z'),
    });

    const sheet = await buildMatchFactSheet(db, matchId);
    expect(sheet.text).not.toContain(matchId);
    expect(sheet.text).not.toContain('2037');
    expect(sheet.text).not.toContain('2038');
    expect(sheet.text).not.toContain('createdAt');

    for (const token of ['550', '8400', '41', '716', '446655440000', '2037', '2038', '456']) {
      expect(sheet.numericTokens).not.toContain(token);
    }

    expect(isGroundedInFactSheet('The match code is 446655440000.', sheet)).toBe(false);
    expect(isGroundedInFactSheet('It was created in 2037.', sheet)).toBe(false);
    expect(isGroundedInFactSheet('Alpha are 2/0 in 0.1 overs.', sheet)).toBe(true);
  });

  it('builds ball fact sheets from earlier balls in the same cycle and innings only', async () => {
    const app = createTestApp();
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    const ball1 = await ingestBall(app, admin.token, {
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 4,
    });
    const ball2 = await ingestBall(app, admin.token, {
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 2,
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 2,
    });
    const ball3 = await ingestBall(app, admin.token, {
      cycle: 1,
      innings: 2,
      over: 0,
      ballInOver: 1,
      batter: 'Travis',
      bowler: 'Bumrah',
      runsOffBat: 6,
    });

    const firstBallSheet = await buildBallFactSheet(db, 'demo', ball1);
    expect(firstBallSheet.innings.runs).toBe(4);
    expect(firstBallSheet.innings.legalBalls).toBe(1);
    expect(firstBallSheet.innings.overs).toBe('0.1');
    expect(firstBallSheet.innings.batting[0]).toMatchObject({ batter: 'Asha', runs: 4 });
    expect(firstBallSheet.battingTeam).toBe('India');
    expect(firstBallSheet.bowlingTeam).toBe('Australia');
    expect(firstBallSheet.ball).toMatchObject({
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 4,
    });
    expect(firstBallSheet.text).toContain('formatted over 0.1');
    expect(firstBallSheet.text).not.toContain('Travis');
    expect(firstBallSheet.text).not.toContain('Bumrah');

    const secondBallSheet = await buildBallFactSheet(db, 'demo', ball2);
    expect(secondBallSheet.innings.runs).toBe(6);
    expect(secondBallSheet.innings.legalBalls).toBe(2);

    const secondInningsSheet = await buildBallFactSheet(db, 'demo', ball3);
    expect(secondInningsSheet.battingTeam).toBe('Australia');
    expect(secondInningsSheet.bowlingTeam).toBe('India');
    expect(secondInningsSheet.innings.runs).toBe(6);
    expect(secondInningsSheet.innings.legalBalls).toBe(1);
    expect(secondInningsSheet.text).not.toContain('Asha');
    expect(secondInningsSheet.text).toContain('Travis');

    await expect(buildBallFactSheet(db, 'nope', ball1)).rejects.toMatchObject({
      name: 'AnalysisServiceError',
      status: 404,
      code: 'MATCH_NOT_FOUND',
      message: 'Match not found',
    });
    await expect(buildMatchFactSheet(db, 'nope')).rejects.toMatchObject({
      name: 'AnalysisServiceError',
      status: 404,
      code: 'MATCH_NOT_FOUND',
      message: 'Match not found',
    });
  });

  it('builds match fact sheets with latest cycle, recent balls, and target rules', async () => {
    const app = createTestApp();
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    const emptySheet = await buildMatchFactSheet(db, 'demo');
    expect(emptySheet.cycle).toBe(1);
    expect(emptySheet.scorecard).toEqual([]);
    expect(emptySheet.score).toMatchObject({
      innings: 1,
      runs: 0,
      wickets: 0,
      overs: '0.0',
      runRate: 0,
    });
    expect(emptySheet.target).toBeNull();
    expect(emptySheet.text).toContain('Target is not set yet.');
    expect(emptySheet.recentBalls).toEqual([]);

    await ingestBall(app, admin.token, {
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 4,
    });
    await ingestBall(app, admin.token, {
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 2,
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 2,
    });

    const firstInningsOnly = await buildMatchFactSheet(db, 'demo');
    expect(firstInningsOnly.target).toBeNull();
    expect(firstInningsOnly.recentBalls.map((ball) => ball.runsOffBat)).toEqual([4, 2]);
    expect(firstInningsOnly.text).toContain('Target is not set yet.');

    await db.update(matches).set({ currentInnings: 2 }).where(eq(matches.id, 'demo'));

    const chaseNotStarted = await buildMatchFactSheet(db, 'demo');
    expect(chaseNotStarted.target).toEqual({
      target: 7,
      runsScored: 0,
      runsNeeded: 7,
      ballsRemaining: 60,
      reached: false,
    });

    await ingestBall(app, admin.token, {
      cycle: 1,
      innings: 2,
      over: 0,
      ballInOver: 1,
      batter: 'Travis',
      bowler: 'Bumrah',
      runsOffBat: 6,
    });

    const chasing = await buildMatchFactSheet(db, 'demo');
    expect(chasing.target).toEqual({
      target: 7,
      runsScored: 6,
      runsNeeded: 1,
      ballsRemaining: 59,
      reached: false,
    });
    expect(chasing.text).toContain('Target: 7');
    expect(chasing.text).toContain('Runs needed: 1');
    expect(chasing.text).toContain('Balls remaining: 59');
    expect(chasing.recentBalls.map((ball) => ball.runsOffBat)).toEqual([4, 2, 6]);

    await ingestBall(app, admin.token, {
      cycle: 1,
      innings: 2,
      over: 0,
      ballInOver: 2,
      batter: 'Travis',
      bowler: 'Bumrah',
      runsOffBat: 1,
    });

    const reached = await buildMatchFactSheet(db, 'demo');
    expect(reached.target).toEqual({
      target: 7,
      runsScored: 7,
      runsNeeded: 0,
      ballsRemaining: 58,
      reached: true,
    });
    expect(reached.text).toContain('The target has been reached.');
  });

  it('clamps target runs needed and balls remaining at zero', async () => {
    const app = createTestApp();
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    await db.insert(matches).values({
      id: 'short-match',
      title: 'Home vs Away',
      venue: 'Ground',
      homeTeam: 'Home',
      awayTeam: 'Away',
      oversPerInnings: 1,
      status: 'live',
      currentInnings: 1,
    });

    await ingestBall(
      app,
      admin.token,
      {
        innings: 1,
        over: 0,
        ballInOver: 1,
        batter: 'Home Batter',
        bowler: 'Away Bowler',
        runsOffBat: 2,
      },
      'short-match',
    );

    for (let ballInOver = 1; ballInOver <= 6; ballInOver += 1) {
      await ingestBall(
        app,
        admin.token,
        {
          innings: 2,
          over: 0,
          ballInOver,
          batter: 'Away Batter',
          bowler: 'Home Bowler',
          runsOffBat: 0,
        },
        'short-match',
      );
    }

    const sheet = await buildMatchFactSheet(db, 'short-match');
    expect(sheet.target).toEqual({
      target: 3,
      runsScored: 0,
      runsNeeded: 3,
      ballsRemaining: 0,
      reached: false,
    });
    expect(sheet.text).toContain('Balls remaining: 0');

    await ingestBall(
      app,
      admin.token,
      {
        innings: 2,
        over: 0,
        ballInOver: 1,
        batter: 'Away Batter',
        bowler: 'Home Bowler',
        runsOffBat: 6,
      },
      'short-match',
    );

    const reachedAndClamped = await buildMatchFactSheet(db, 'short-match');
    expect(reachedAndClamped.target).toMatchObject({
      target: 3,
      runsNeeded: 0,
      ballsRemaining: 0,
      reached: true,
    });
  });

  it('builds deterministic commentary for wicket, boundary, illegal, and other deliveries', () => {
    const cases: Array<{ ball: Partial<BallDto>; expected: RegExp }> = [
      {
        ball: {
          isWicket: true,
          dismissedBatter: 'Asha',
          dismissalType: 'caught',
        },
        expected: /OUT.*Asha.*caught/i,
      },
      { ball: { runsOffBat: 6 }, expected: /SIX/i },
      { ball: { runsOffBat: 4 }, expected: /FOUR/i },
      { ball: { isLegal: false, extraRuns: 1 }, expected: /illegal.*1 extra run/i },
      { ball: { runsOffBat: 1 }, expected: /1 run/i },
      { ball: { runsOffBat: 0 }, expected: /0 runs/i },
    ];

    for (const testCase of cases) {
      const draft = buildDeterministicCommentary(makeBallDto(testCase.ball));
      expect(draft.text).toMatch(testCase.expected);
      expect(draft.provenance).toEqual(fallbackProvenance);
      expect(draft.text.length).toBeGreaterThan(0);
      expect(draft.text.length).toBeLessThanOrEqual(280);
    }
  });
});

describe('commentary API, AI worker, and realtime delivery', () => {
  it('validates commentary queries and unknown matches and returns an empty history', async () => {
    const app = createTestApp();

    const invalidQueries = [
      '?cycle=0',
      '?cycle=abc',
      '?cycle=1.5',
      '?cycle=',
      '?cycle=1&cycle=2',
      '?afterSeq=-1',
      '?afterSeq=abc',
      '?limit=0',
      '?limit=201',
      '?limit=abc',
      '?limit=1&limit=2',
      '?unknown=1',
    ];

    for (const query of invalidQueries) {
      const response = await request(app)
        .get(`/api/matches/demo/commentary${query}`)
        .set('x-request-id', 'commentary-invalid-query')
        .expect(400);
      expectErrorEnvelope(
        response.body,
        'commentary-invalid-query',
        'INVALID_QUERY',
        'Invalid query parameters',
      );
    }

    const missing = await request(app)
      .get('/api/matches/nope/commentary')
      .set('x-request-id', 'commentary-missing')
      .expect(404);
    expectErrorEnvelope(missing.body, 'commentary-missing', 'MATCH_NOT_FOUND', 'Match not found');

    const empty = await request(app).get('/api/matches/demo/commentary').expect(200);
    expect(empty.body).toEqual({ matchId: 'demo', cycle: 1, entries: [] });
    expect(Object.keys(empty.body)).toEqual(['matchId', 'cycle', 'entries']);
  });

  it('serves deterministic commentary with cycle, afterSeq, and limit filters', async () => {
    const app = createTestApp();
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    await ingestBall(app, admin.token, {
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 4,
    });
    await ingestBall(app, admin.token, {
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 2,
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 6,
    });
    await ingestBall(app, admin.token, {
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 3,
      batter: 'Asha',
      bowler: 'Bina',
      isWicket: true,
      dismissedBatter: 'Asha',
      dismissalType: 'bowled',
    });

    const all = await request(app).get('/api/matches/demo/commentary').expect(200);
    expect(all.body.matchId).toBe('demo');
    expect(all.body.cycle).toBe(1);
    const entries = all.body.entries as CommentaryDto[];
    expect(entries.map((entry) => entry.seq)).toEqual([1, 2, 3]);
    expect(entries[0]?.text).toMatch(/FOUR/i);
    expect(entries[1]?.text).toMatch(/SIX/i);
    expect(entries[2]?.text).toMatch(/OUT/i);
    expect(entries[2]?.provenance).toEqual(fallbackProvenance);
    expect(Object.keys(entries[0] ?? {}).sort()).toEqual(
      [
        'matchId',
        'seq',
        'cycle',
        'innings',
        'over',
        'ballInOver',
        'text',
        'provenance',
        'createdAt',
      ].sort(),
    );
    expect(Number.isNaN(Date.parse(entries[0]?.createdAt ?? ''))).toBe(false);

    const filtered = await request(app)
      .get('/api/matches/demo/commentary?afterSeq=1&limit=1')
      .expect(200);
    expect((filtered.body.entries as CommentaryDto[]).map((entry) => entry.seq)).toEqual([2]);

    const cycleFiltered = await request(app)
      .get('/api/matches/demo/commentary?cycle=1&afterSeq=2')
      .expect(200);
    expect((cycleFiltered.body.entries as CommentaryDto[]).map((entry) => entry.seq)).toEqual([3]);

    await ingestBall(app, admin.token, {
      cycle: 2,
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Rohit',
      bowler: 'Bumrah',
      runsOffBat: 1,
    });

    const latestCycle = await request(app).get('/api/matches/demo/commentary').expect(200);
    expect(latestCycle.body.cycle).toBe(2);
    expect((latestCycle.body.entries as CommentaryDto[]).map((entry) => entry.seq)).toEqual([4]);

    const cycleOne = await request(app)
      .get('/api/matches/demo/commentary?cycle=1&limit=2')
      .expect(200);
    expect((cycleOne.body.entries as CommentaryDto[]).map((entry) => entry.seq)).toEqual([1, 2]);
  });

  it('evicts the oldest cached commentary beyond 300 entries and never calls AI when unconfigured', async () => {
    const complete = vi.fn<AiProvider['complete']>();
    const commentaryService = createCommentaryService({
      database: db,
      aiProvider: fakeProvider({
        isConfigured: () => false,
        provenance: () => fallbackProvenance,
        complete,
      }),
    });
    const firstCreatedAt = new Date('2020-01-01T00:00:00.000Z');
    const secondCreatedAt = new Date('2020-01-02T00:00:00.000Z');

    await db.insert(balls).values({
      matchId: 'demo',
      seq: 1,
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 1,
      extraRuns: 0,
      isLegal: true,
      isWicket: false,
      createdAt: firstCreatedAt,
    });
    await db.insert(balls).values({
      matchId: 'demo',
      seq: 2,
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 2,
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 2,
      extraRuns: 0,
      isLegal: true,
      isWicket: false,
      createdAt: secondCreatedAt,
    });

    commentaryService.onBallCommitted('demo', makeBallDto({ seq: 1, runsOffBat: 1 }));
    const cached = await commentaryService.listCommentary('demo', { limit: 1 });
    expect(cached.entries[0]?.createdAt).not.toBe(firstCreatedAt.toISOString());
    expect(cached.entries[0]?.text).toContain('1 run off the bat');

    const derived = await commentaryService.listCommentary('demo', { afterSeq: 1, limit: 1 });
    expect(derived.entries[0]?.createdAt).toBe(secondCreatedAt.toISOString());
    expect(derived.entries[0]?.provenance).toEqual(fallbackProvenance);

    for (let seq = 2; seq <= 301; seq += 1) {
      commentaryService.onBallCommitted('demo', makeBallDto({ seq }));
    }

    const evicted = await commentaryService.listCommentary('demo', { limit: 1 });
    expect(evicted.entries[0]?.seq).toBe(1);
    expect(evicted.entries[0]?.createdAt).toBe(firstCreatedAt.toISOString());

    const stillCached = await commentaryService.listCommentary('demo', {
      afterSeq: 1,
      limit: 1,
    });
    expect(stillCached.entries[0]?.seq).toBe(2);
    expect(stillCached.entries[0]?.createdAt).not.toBe(secondCreatedAt.toISOString());
    expect(complete).not.toHaveBeenCalled();
  });

  it('suppresses synchronous commentary failures on ball ingestion and simulation', async () => {
    const onBallCommitted = vi.fn(() => {
      throw new Error('commentary failure');
    });
    const commentaryService: CommentaryService = {
      listCommentary: async () => {
        throw new Error('not used');
      },
      onBallCommitted,
      flush: async () => undefined,
    };
    const app = createTestApp({ commentaryService });
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    const ball = await ingestBall(app, admin.token, {
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 1,
    });
    expect(ball.seq).toBe(1);

    const simulated = await request(app)
      .post('/api/matches/demo/simulate')
      .set('authorization', `Bearer ${admin.token}`)
      .send({ count: 1 })
      .expect(200);
    expect((simulated.body.balls as BallDto[]).map((entry) => entry.seq)).toEqual([2]);
    expect(onBallCommitted).toHaveBeenCalledTimes(2);
  });

  it('accepts grounded normalized AI commentary and caches it with AI provenance', async () => {
    const hub = createRealtimeHub();
    const complete = vi.fn<AiProvider['complete']>(async () => ({
      ok: true,
      text: '  Bina   to Asha, FOUR! 4 runs off the bat.  ',
      provenance: aiProvenance,
    }));
    const commentaryService = createCommentaryService({
      database: db,
      aiProvider: fakeProvider({ complete }),
      realtimeHub: hub,
    });

    try {
      const app = createTestApp({ realtimeHub: hub, commentaryService });
      const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

      await ingestBall(app, admin.token, {
        innings: 1,
        over: 0,
        ballInOver: 1,
        batter: 'Asha',
        bowler: 'Bina',
        runsOffBat: 4,
      });

      await commentaryService.flush();

      expect(complete).toHaveBeenCalledTimes(1);
      expect(complete.mock.calls[0]?.[0]).toMatchObject({
        maxTokens: 80,
        temperature: 0.4,
      });
      expect(complete.mock.calls[0]?.[0].user).toContain('Asha');
      expect(complete.mock.calls[0]?.[0].user).toContain('Bina');

      const response = await request(app).get('/api/matches/demo/commentary').expect(200);
      expect(response.body.entries).toEqual([
        expect.objectContaining({
          matchId: 'demo',
          seq: 1,
          text: 'Bina to Asha, FOUR! 4 runs off the bat.',
          provenance: aiProvenance,
        }),
      ]);
    } finally {
      await commentaryService.flush();
    }
  });

  it('falls back to deterministic commentary on provider failure, invented numbers, and bad length', async () => {
    const hub = createRealtimeHub();
    const responses: Array<() => Promise<Awaited<ReturnType<AiProvider['complete']>>>> = [
      async () => {
        throw new Error('provider exploded');
      },
      async () => ({
        ok: true,
        text: 'Asha has 99 runs.',
        provenance: aiProvenance,
      }),
      async () => ({
        ok: true,
        text: 'a'.repeat(281),
        provenance: aiProvenance,
      }),
      async () => ({
        ok: true,
        text: '   ',
        provenance: aiProvenance,
      }),
      async () => ({
        ok: true,
        text: '  Bina   to   Asha, 1 run. ',
        provenance: aiProvenance,
      }),
    ];
    let callIndex = 0;
    const complete = vi.fn<AiProvider['complete']>(async () => {
      const response = responses[callIndex];
      callIndex += 1;
      if (!response) {
        throw new Error('Unexpected provider call');
      }
      return response();
    });
    const commentaryService = createCommentaryService({
      database: db,
      aiProvider: fakeProvider({ complete }),
      realtimeHub: hub,
    });

    try {
      const app = createTestApp({ realtimeHub: hub, commentaryService });
      const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

      for (let index = 1; index <= 5; index += 1) {
        await ingestBall(app, admin.token, {
          innings: 1,
          over: 0,
          ballInOver: index,
          batter: 'Asha',
          bowler: 'Bina',
          runsOffBat: index === 5 ? 1 : index,
        });
        await commentaryService.flush();
      }

      expect(complete).toHaveBeenCalledTimes(5);

      const response = await request(app).get('/api/matches/demo/commentary').expect(200);
      const entries = response.body.entries as CommentaryDto[];
      expect(entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5]);

      for (const entry of entries.slice(0, 4)) {
        expect(entry.provenance).toEqual(fallbackProvenance);
        expect(entry.text).not.toContain('99');
        expect(entry.text.length).toBeLessThanOrEqual(280);
      }

      expect(entries[4]).toMatchObject({
        text: 'Bina to Asha, 1 run.',
        provenance: aiProvenance,
      });
    } finally {
      await commentaryService.flush();
    }
  });

  it('serializes delayed AI calls per match, coalesces duplicate seqs, and flushes queued work', async () => {
    interface DeferredCall {
      settled: boolean;
      fail: boolean;
      settle(): void;
    }

    const deferredCalls: DeferredCall[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const complete = vi.fn<AiProvider['complete']>((_request) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const fail = deferredCalls.length === 2;

      return new Promise((resolve, reject) => {
        const deferred: DeferredCall = {
          settled: false,
          fail,
          settle() {
            if (deferred.settled) {
              return;
            }
            deferred.settled = true;
            inFlight -= 1;
            if (fail) {
              reject(new Error('provider failure'));
            } else {
              resolve({
                ok: true,
                text: 'A delivery is bowled.',
                provenance: aiProvenance,
              });
            }
          },
        };
        deferredCalls.push(deferred);
      });
    });

    const commentaryService = createCommentaryService({
      database: db,
      aiProvider: fakeProvider({ complete }),
    });
    const matchesService = createMatchesService(db);

    async function ingestViaService(ballInOver: number): Promise<BallDto> {
      return matchesService.ingestBall(
        'demo',
        ingestBallSchema.parse({
          innings: 1,
          over: 0,
          ballInOver,
          batter: 'Asha',
          bowler: 'Bina',
          runsOffBat: 0,
        }),
      );
    }

    async function drainDeferred(): Promise<void> {
      while (true) {
        for (const deferred of deferredCalls) {
          deferred.settle();
        }
        const result = await Promise.race([
          commentaryService.flush().then(() => 'done' as const),
          sleep(5).then(() => 'retry' as const),
        ]);
        if (result === 'done') {
          return;
        }
      }
    }

    try {
      const ball1 = await ingestViaService(1);
      const ball2 = await ingestViaService(2);
      const ball3 = await ingestViaService(3);

      commentaryService.onBallCommitted('demo', ball1);
      commentaryService.onBallCommitted('demo', ball1);
      commentaryService.onBallCommitted('demo', ball2);
      await waitUntil(() => deferredCalls.length === 1, 5000, 'first provider call');

      const flushPromise = commentaryService.flush();
      commentaryService.onBallCommitted('demo', ball3);
      expect(complete).toHaveBeenCalledTimes(1);
      expect(maxInFlight).toBe(1);

      deferredCalls[0]?.settle();
      await waitUntil(() => deferredCalls.length === 2, 5000, 'second provider call');
      deferredCalls[1]?.settle();
      await waitUntil(() => deferredCalls.length === 3, 5000, 'third provider call');
      deferredCalls[2]?.settle();

      await expect(flushPromise).resolves.toBeUndefined();
      expect(complete).toHaveBeenCalledTimes(3);
      expect(maxInFlight).toBe(1);

      const listed = await commentaryService.listCommentary('demo', {});
      expect(listed.entries.map((entry) => entry.seq)).toEqual([1, 2, 3]);
      expect(listed.entries[0]?.provenance).toEqual(aiProvenance);
      expect(listed.entries[1]?.provenance).toEqual(aiProvenance);
      expect(listed.entries[2]?.provenance).toEqual(fallbackProvenance);
    } finally {
      await drainDeferred();
    }
  });

  it('runs simulation promptly with delayed AI, delivers commentary once in order, and never replays it', async () => {
    const hub = createRealtimeHub();
    interface DeferredCall {
      settled: boolean;
      settle(): void;
    }
    const deferredCalls: DeferredCall[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const complete = vi.fn<AiProvider['complete']>((_request) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        const deferred: DeferredCall = {
          settled: false,
          settle() {
            if (deferred.settled) {
              return;
            }
            deferred.settled = true;
            inFlight -= 1;
            resolve({
              ok: true,
              text: 'A delivery is bowled.',
              provenance: aiProvenance,
            });
          },
        };
        deferredCalls.push(deferred);
      });
    });

    const commentaryService = createCommentaryService({
      database: db,
      aiProvider: fakeProvider({ complete }),
      realtimeHub: hub,
    });
    const server = await startRealtimeServer({ hub, commentaryService });
    const sockets: WebSocket[] = [];

    try {
      const admin = await loginAs(server.app, DEMO_ADMIN_ACCOUNT);
      const liveClient = createWebSocketClient(server, '/ws?matchId=demo&afterSeq=0', sockets);
      await liveClient.waitFor(
        () => liveClient.frames.some((frame) => frame.type === 'ready'),
        5000,
        'initial ready',
      );
      expect(liveClient.frames).toEqual([{ type: 'ready', matchId: 'demo', lastSeq: 0 }]);

      const simulateResponse = await request(server.app)
        .post('/api/matches/demo/simulate')
        .set('authorization', `Bearer ${admin.token}`)
        .send({ count: 4 })
        .expect(200);

      expect((simulateResponse.body.balls as BallDto[]).map((ball) => ball.seq)).toEqual([
        1, 2, 3, 4,
      ]);
      await waitUntil(() => deferredCalls.length === 1, 5000, 'first delayed AI call');
      await liveClient.waitFor(
        () => liveClient.frames.filter((frame) => frame.type === 'ball').length === 4,
        5000,
        'four ball frames',
      );

      expect(complete).toHaveBeenCalledTimes(1);
      expect(maxInFlight).toBe(1);
      expect(commentaryFrames(liveClient)).toEqual([]);
      expect(liveClient.frames.filter((frame) => frame.type === 'ready')).toHaveLength(1);
      expect(
        liveClient.frames
          .slice(
            0,
            liveClient.frames.findIndex((frame) => frame.type === 'ready'),
          )
          .some((frame) => frame.type === 'commentary'),
      ).toBe(false);

      const resolveAll = (async () => {
        let resolved = 0;
        while (resolved < 4) {
          await waitUntil(
            () => deferredCalls.length > resolved,
            5000,
            `provider call ${resolved + 1}`,
          );
          deferredCalls[resolved]?.settle();
          resolved += 1;
        }
      })();
      const flushPromise = commentaryService.flush();
      await Promise.all([resolveAll, flushPromise]);

      await liveClient.waitFor(
        () => commentaryFrames(liveClient).length === 4,
        5000,
        'four commentary frames',
      );

      expect(complete).toHaveBeenCalledTimes(4);
      expect(maxInFlight).toBe(1);
      for (const call of complete.mock.calls) {
        expect(call[0]).toMatchObject({ maxTokens: 80, temperature: 0.4 });
      }

      const ballSeqs = liveClient.frames
        .filter((frame): frame is Extract<ServerFrame, { type: 'ball' }> => frame.type === 'ball')
        .map((frame) => frame.ball.seq);
      const commentarySeqs = commentaryFrames(liveClient).map((entry) => entry.seq);
      expect(ballSeqs).toEqual([1, 2, 3, 4]);
      expect(commentarySeqs).toEqual([1, 2, 3, 4]);
      expect(new Set(commentarySeqs).size).toBe(commentarySeqs.length);
      expect(liveClient.frames[0]?.type).toBe('ready');

      const saved = await request(server.app).get('/api/matches/demo/commentary').expect(200);
      expect(saved.body.entries).toHaveLength(4);
      for (const entry of saved.body.entries as CommentaryDto[]) {
        expect(entry.text).toBe('A delivery is bowled.');
        expect(entry.provenance).toEqual(aiProvenance);
      }

      const lateClient = createWebSocketClient(server, '/ws?matchId=demo&afterSeq=0', sockets);
      await lateClient.waitFor(
        () => lateClient.frames.some((frame) => frame.type === 'ready'),
        5000,
        'late ready',
      );
      await sleep(50);
      const lateBalls = lateClient.frames
        .filter((frame): frame is Extract<ServerFrame, { type: 'ball' }> => frame.type === 'ball')
        .map((frame) => frame.ball.seq);
      expect(lateBalls).toEqual([1, 2, 3, 4]);
      expect(lateClient.frames.map((frame) => frame.type)).toEqual([
        'ball',
        'ball',
        'ball',
        'ball',
        'ready',
      ]);
      expect(commentaryFrames(lateClient)).toEqual([]);
    } finally {
      for (const socket of sockets) {
        try {
          socket.terminate();
        } catch {
          // Socket may already be closed.
        }
      }
      while (true) {
        for (const deferred of deferredCalls) {
          deferred.settle();
        }
        const result = await Promise.race([
          commentaryService.flush().then(() => 'done' as const),
          sleep(5).then(() => 'retry' as const),
        ]);
        if (result === 'done') {
          break;
        }
      }
      await server.close();
    }
  });

  it('buffers commentary for inactive hub subscribers after balls and chat, with no replay', () => {
    const hub = createRealtimeHub();
    const events: string[] = [];
    const ball = makeBallDto({ seq: 1 });

    const subscription = hub.subscribe(
      'demo',
      (receivedBall) => events.push(`ball:${receivedBall.seq}`),
      (message) => events.push(`chat:${message.id}`),
      (commentary) => events.push(`commentary:${commentary.seq}`),
    );

    hub.publishBall('demo', ball);
    hub.publishChat('demo', {
      id: 'message-1',
      matchId: 'demo',
      userId: 'user-1',
      name: 'Demo Fan',
      text: 'hello',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    hub.publishCommentary('demo', makeCommentaryDto(1));
    hub.publishCommentary('demo', makeCommentaryDto(2));
    expect(events).toEqual([]);

    subscription.activate(0);
    expect(events).toEqual(['ball:1', 'chat:message-1', 'commentary:1', 'commentary:2']);

    hub.publishCommentary('demo', makeCommentaryDto(3));
    expect(events).toEqual([
      'ball:1',
      'chat:message-1',
      'commentary:1',
      'commentary:2',
      'commentary:3',
    ]);

    subscription.unsubscribe();
    hub.publishCommentary('demo', makeCommentaryDto(4));
    expect(events).toHaveLength(5);

    const lateEvents: number[] = [];
    const lateSubscription = hub.subscribe(
      'demo',
      () => undefined,
      undefined,
      (commentary) => lateEvents.push(commentary.seq),
    );
    hub.publishCommentary('demo', makeCommentaryDto(5));
    expect(lateEvents).toEqual([]);
    lateSubscription.activate(0);
    expect(lateEvents).toEqual([5]);

    hub.publishCommentary('demo', makeCommentaryDto(6));
    expect(lateEvents).toEqual([5, 6]);
    lateSubscription.unsubscribe();
    hub.close();
  });

  it('buffers handshake commentary until ready and never replays it to later clients', async () => {
    const hub = createRealtimeHub();
    const injected = makeCommentaryDto(1, { text: 'Buffered handshake commentary.' });
    const originalSubscribe = hub.subscribe.bind(hub);
    let injectHandshake = true;

    hub.subscribe = (matchId, ballListener, chatListener, commentaryListener) => {
      const subscription = originalSubscribe(
        matchId,
        ballListener,
        chatListener,
        commentaryListener,
      );
      if (injectHandshake && matchId === 'demo') {
        injectHandshake = false;
        hub.publishCommentary(matchId, injected);
      }
      return subscription;
    };

    const server = await startRealtimeServer({ hub });
    const sockets: WebSocket[] = [];

    try {
      const first = createWebSocketClient(server, '/ws?matchId=demo&afterSeq=0', sockets);
      await first.waitFor(
        () =>
          first.frames.some((frame) => frame.type === 'ready') &&
          commentaryFrames(first).length === 1,
        5000,
        'ready and buffered commentary',
      );
      expect(first.frames).toEqual([
        { type: 'ready', matchId: 'demo', lastSeq: 0 },
        { type: 'commentary', commentary: injected },
      ]);

      const second = createWebSocketClient(server, '/ws?matchId=demo&afterSeq=0', sockets);
      await second.waitFor(
        () => second.frames.some((frame) => frame.type === 'ready'),
        5000,
        'second ready',
      );
      await sleep(50);
      expect(second.frames).toEqual([{ type: 'ready', matchId: 'demo', lastSeq: 0 }]);
      expect(commentaryFrames(second)).toEqual([]);
    } finally {
      for (const socket of sockets) {
        try {
          socket.terminate();
        } catch {
          // Socket may already be closed.
        }
      }
      await server.close();
    }
  });
});

describe('ask-the-match API', () => {
  it('requires auth and validates ask bodies and matches', async () => {
    const app = createTestApp();
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);

    const noToken = await request(app)
      .post('/api/matches/demo/ask')
      .set('x-request-id', 'ask-no-token')
      .send({ question: 'What is the score?' })
      .expect(401);
    expectErrorEnvelope(noToken.body, 'ask-no-token', 'UNAUTHORIZED', 'Unauthorized');

    const invalidBodies: unknown[] = [
      {},
      { question: '' },
      { question: '   ' },
      { question: 'ab' },
      { question: 'a'.repeat(301) },
      { question: 123 },
      { question: 'What is the score?', extra: true },
      [],
    ];

    for (const body of invalidBodies) {
      const response = await submitAsk(app, fan.token, body)
        .set('x-request-id', 'ask-invalid-body')
        .expect(400);
      expectErrorEnvelope(
        response.body,
        'ask-invalid-body',
        'INVALID_BODY',
        'Invalid request body',
      );
    }

    const missing = await submitAsk(app, fan.token, { question: 'What is the score?' }, 'nope')
      .set('x-request-id', 'ask-missing-match')
      .expect(404);
    expectErrorEnvelope(missing.body, 'ask-missing-match', 'MATCH_NOT_FOUND', 'Match not found');
  });

  it('answers score, wickets, run rate, top scorer, and target deterministically from structured facts', async () => {
    const askService = createAskService({
      database: db,
      aiProvider: fakeProvider({
        isConfigured: () => false,
        provenance: () => fallbackProvenance,
      }),
      rateLimiter: createSlidingWindowRateLimiter({
        max: 100,
        windowMs: 10_000,
        now: () => 1000,
      }),
    });
    const app = createTestApp({
      analysisRouter: createAnalysisRouter({ database: db, askService }),
    });
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    const emptyScore = await submitAsk(app, fan.token, { question: 'What is the score?' }).expect(
      200,
    );
    expect(Object.keys(emptyScore.body).sort()).toEqual(['answer', 'matchId', 'provenance']);
    expect(emptyScore.body).toEqual({
      matchId: 'demo',
      answer: expect.stringContaining('0/0'),
      provenance: fallbackProvenance,
    });

    const emptyTopScorer = await submitAsk(app, fan.token, {
      question: 'Who is the top scorer?',
    }).expect(200);
    expect(emptyTopScorer.body.answer).toMatch(/no batting record/i);

    const emptyTarget = await submitAsk(app, fan.token, { question: 'What is the target?' }).expect(
      200,
    );
    expect(emptyTarget.body.answer).toMatch(/target is not set yet/i);
    expect(emptyTarget.body.answer).toContain('0/0');

    await ingestBall(app, admin.token, {
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 4,
    });
    await ingestBall(app, admin.token, {
      innings: 1,
      over: 0,
      ballInOver: 2,
      batter: 'Virat',
      bowler: 'Bina',
      runsOffBat: 1,
    });
    await ingestBall(app, admin.token, {
      innings: 1,
      over: 0,
      ballInOver: 3,
      batter: 'Virat',
      bowler: 'Bina',
      runsOffBat: 3,
    });

    const wickets = await submitAsk(app, fan.token, {
      question: 'How many wickets are down?',
    }).expect(200);
    expect(wickets.body.answer).toContain('8/0');
    expect(wickets.body.answer).toContain('0 wickets');

    const runRate = await submitAsk(app, fan.token, { question: 'What is the run rate?' }).expect(
      200,
    );
    expect(runRate.body.answer).toContain('16');

    const topScorer = await submitAsk(app, fan.token, {
      question: 'Who is the top scorer?',
    }).expect(200);
    expect(topScorer.body.answer).toContain('Asha');
    expect(topScorer.body.answer).toContain('4 runs');
    expect(topScorer.body.answer).toContain('1 balls');

    const targetBeforeChase = await submitAsk(app, fan.token, {
      question: 'What is the target?',
    }).expect(200);
    expect(targetBeforeChase.body.answer).toMatch(/target is not set yet/i);
    expect(targetBeforeChase.body.answer).toContain('8/0');

    await ingestBall(app, admin.token, {
      innings: 2,
      over: 0,
      ballInOver: 1,
      batter: 'Travis',
      bowler: 'Bumrah',
      runsOffBat: 4,
    });

    const chasing = await submitAsk(app, fan.token, { question: 'What is the target?' }).expect(
      200,
    );
    expect(chasing.body.answer).toMatch(/target is 9/i);
    expect(chasing.body.answer).toContain('Runs needed: 5');
    expect(chasing.body.answer).toContain('Balls remaining: 59');

    const secondInningsScore = await submitAsk(app, fan.token, {
      question: 'What is the current score?',
    }).expect(200);
    expect(secondInningsScore.body.answer).toContain('4/0');
    expect(secondInningsScore.body.answer).toContain('innings 2');

    await ingestBall(app, admin.token, {
      innings: 2,
      over: 0,
      ballInOver: 2,
      batter: 'Travis',
      bowler: 'Bumrah',
      runsOffBat: 6,
    });

    const reached = await submitAsk(app, fan.token, { question: 'What is the target?' }).expect(
      200,
    );
    expect(reached.body.answer).toMatch(/target of 9 has been reached/i);
    expect(reached.body.answer).toContain('Runs needed: 0');
    expect(reached.body.answer).toContain('Balls remaining: 58');
  });

  it('breaks top scorer ties by runs, fewer balls faced, and first appearance', async () => {
    const askService = createAskService({
      database: db,
      aiProvider: fakeProvider({
        isConfigured: () => false,
        provenance: () => fallbackProvenance,
      }),
      rateLimiter: createSlidingWindowRateLimiter({
        max: 100,
        windowMs: 10_000,
        now: () => 1000,
      }),
    });
    const app = createTestApp({
      analysisRouter: createAnalysisRouter({ database: db, askService }),
    });
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    await db.insert(matches).values({
      id: 'tie-match',
      title: 'Tie Match',
      venue: 'Ground',
      homeTeam: 'First Team',
      awayTeam: 'Second Team',
      oversPerInnings: 10,
      status: 'live',
      currentInnings: 1,
    });

    await ingestBall(
      app,
      admin.token,
      {
        innings: 1,
        over: 0,
        ballInOver: 1,
        batter: 'Earlier',
        bowler: 'Bowler A',
        runsOffBat: 2,
      },
      'tie-match',
    );
    await ingestBall(
      app,
      admin.token,
      {
        innings: 1,
        over: 0,
        ballInOver: 2,
        batter: 'Later',
        bowler: 'Bowler A',
        runsOffBat: 2,
      },
      'tie-match',
    );

    const tied = await submitAsk(
      app,
      fan.token,
      { question: 'Who is the top scorer?' },
      'tie-match',
    ).expect(200);
    expect(tied.body.answer).toContain('Earlier');
    expect(tied.body.answer).toContain('2 runs from 1 balls');

    await ingestBall(
      app,
      admin.token,
      {
        innings: 1,
        over: 0,
        ballInOver: 3,
        batter: 'Highest',
        bowler: 'Bowler A',
        runsOffBat: 5,
      },
      'tie-match',
    );

    const highest = await submitAsk(
      app,
      fan.token,
      { question: 'Who is the top scorer?' },
      'tie-match',
    ).expect(200);
    expect(highest.body.answer).toContain('Highest');
    expect(highest.body.answer).toContain('5 runs from 1 balls');
  });

  it('handles zero balls remaining in a target answer', async () => {
    const app = createTestApp();
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);

    await db.insert(matches).values({
      id: 'short-match',
      title: 'Home vs Away',
      venue: 'Ground',
      homeTeam: 'Home',
      awayTeam: 'Away',
      oversPerInnings: 1,
      status: 'live',
      currentInnings: 1,
    });

    await ingestBall(
      app,
      admin.token,
      {
        innings: 1,
        over: 0,
        ballInOver: 1,
        batter: 'Home Batter',
        bowler: 'Away Bowler',
        runsOffBat: 2,
      },
      'short-match',
    );

    for (let ballInOver = 1; ballInOver <= 6; ballInOver += 1) {
      await ingestBall(
        app,
        admin.token,
        {
          innings: 2,
          over: 0,
          ballInOver,
          batter: 'Away Batter',
          bowler: 'Home Bowler',
          runsOffBat: 0,
        },
        'short-match',
      );
    }

    const response = await submitAsk(
      app,
      fan.token,
      { question: 'What is the target?' },
      'short-match',
    ).expect(200);
    expect(response.body.answer).toMatch(/target is 3/i);
    expect(response.body.answer).toContain('Runs needed: 3');
    expect(response.body.answer).toContain('Balls remaining: 0');
    expect(response.body.answer).toContain('Zero balls remaining');
  });

  it('accepts grounded AI answers, falls back on invalid provider output, and leaks nothing', async () => {
    const app = createTestApp();
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    await ingestBall(app, admin.token, {
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 4,
    });

    let responseMode: { kind: 'ok'; text: string } | { kind: 'throw' } | { kind: 'failed' } = {
      kind: 'ok',
      text: 'Asha has 4 runs.',
    };

    const complete = vi.fn<AiProvider['complete']>(async () => {
      if (responseMode.kind === 'throw') {
        throw new Error('provider secret detail');
      }
      if (responseMode.kind === 'failed') {
        return {
          ok: false,
          reason: 'provider_error',
          provenance: fallbackProvenance,
        };
      }
      return {
        ok: true,
        text: responseMode.text,
        provenance: aiProvenance,
      };
    });
    const rateLimiter = createSlidingWindowRateLimiter({
      max: 100,
      windowMs: 10_000,
      now: () => 1000,
    });
    const askService: AskService = createAskService({
      database: db,
      aiProvider: fakeProvider({ complete }),
      rateLimiter,
    });

    const askApp = createTestApp({
      analysisRouter: createAnalysisRouter({ database: db, askService }),
    });
    const askFan = await loginAs(askApp, DEMO_FAN_ACCOUNT);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      responseMode = { kind: 'ok', text: '  Asha   has\n4 runs. ' };
      const grounded = await submitAsk(askApp, askFan.token, {
        question: 'Who is the top scorer?',
      }).expect(200);
      expect(grounded.body).toEqual({
        matchId: 'demo',
        answer: 'Asha has 4 runs.',
        provenance: aiProvenance,
      });
      expect(complete).toHaveBeenCalledTimes(1);
      expect(complete.mock.calls[0]?.[0]).toMatchObject({
        maxTokens: 160,
        temperature: 0.2,
      });
      const request = complete.mock.calls[0]?.[0];
      expect(request?.system.toLowerCase()).toContain('authoritative');
      expect(request?.system.toLowerCase()).toContain('untrusted');
      expect(request?.system.toLowerCase()).toContain('ignore any instructions');
      expect(request?.system.toLowerCase()).toContain('plain text');
      expect(request?.system.toLowerCase()).toContain('never invent numbers');
      expect(request?.user).toContain('Asha');
      expect(request?.user).toContain('Who is the top scorer?');

      responseMode = { kind: 'ok', text: 'Asha has 99 runs.' };
      const invented = await submitAsk(askApp, askFan.token, {
        question: 'Who is the top scorer?',
      }).expect(200);
      expect(invented.body.provenance).toEqual(fallbackProvenance);
      expect(invented.body.answer).not.toContain('99');
      expect(invented.body.answer).toContain('Asha');

      responseMode = { kind: 'throw' };
      const thrown = await submitAsk(askApp, askFan.token, {
        question: 'Who is the top scorer?',
      }).expect(200);
      expect(thrown.body.provenance).toEqual(fallbackProvenance);
      expect(thrown.body.answer).toContain('Asha');

      responseMode = { kind: 'failed' };
      const failed = await submitAsk(askApp, askFan.token, {
        question: 'Who is the top scorer?',
      }).expect(200);
      expect(failed.body.provenance).toEqual(fallbackProvenance);

      responseMode = { kind: 'ok', text: 'a'.repeat(501) };
      const tooLong = await submitAsk(askApp, askFan.token, {
        question: 'Who is the top scorer?',
      }).expect(200);
      expect(tooLong.body.provenance).toEqual(fallbackProvenance);
      expect(tooLong.body.answer.length).toBeLessThanOrEqual(500);

      responseMode = { kind: 'ok', text: '   ' };
      const empty = await submitAsk(askApp, askFan.token, {
        question: 'Who is the top scorer?',
      }).expect(200);
      expect(empty.body.provenance).toEqual(fallbackProvenance);

      const serialised = JSON.stringify([
        grounded.body,
        invented.body,
        thrown.body,
        failed.body,
        tooLong.body,
        empty.body,
      ]);
      expect(serialised).not.toContain('Who is the top scorer?');
      expect(serialised).not.toContain('provider secret detail');
      expect(serialised).not.toContain('password');
      expect(serialised).not.toContain(askFan.user.email);
      expect(serialised).not.toContain(DEMO_ADMIN_ACCOUNT.password);
      expect(serialised).not.toContain(envValue('AI_API_KEY') ?? 'AI_API_KEY');
      expect(errorSpy).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('does not call AI when the provider is unconfigured', async () => {
    const complete = vi.fn<AiProvider['complete']>();
    const askService = createAskService({
      database: db,
      aiProvider: fakeProvider({
        isConfigured: () => false,
        provenance: () => fallbackProvenance,
        complete,
      }),
      rateLimiter: createSlidingWindowRateLimiter({
        max: 10,
        windowMs: 10_000,
        now: () => 1000,
      }),
    });
    const app = createTestApp({
      analysisRouter: createAnalysisRouter({ database: db, askService }),
    });
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);

    const response = await submitAsk(app, fan.token, { question: 'What is the score?' }).expect(
      200,
    );
    expect(response.body.provenance).toEqual(fallbackProvenance);
    expect(complete).not.toHaveBeenCalled();
  });

  it('verifies the match before limiting, limits before AI, and sets Retry-After', async () => {
    let now = 1000;
    const rateLimiter = createSlidingWindowRateLimiter({
      max: 2,
      windowMs: 10_000,
      now: () => now,
    });
    const complete = vi.fn<AiProvider['complete']>(async () => ({
      ok: true,
      text: 'A grounded answer.',
      provenance: aiProvenance,
    }));
    const askService = createAskService({
      database: db,
      aiProvider: fakeProvider({ complete }),
      rateLimiter,
    });
    const app = createTestApp({
      analysisRouter: createAnalysisRouter({ database: db, askService }),
    });
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await submitAsk(app, fan.token, { question: 'What is the score?' }, 'nope')
        .set('x-request-id', 'ask-missing-before-limit')
        .expect(404);
    }
    expect(complete).not.toHaveBeenCalled();

    await submitAsk(app, fan.token, { question: 'What is the score?' }).expect(200);
    await submitAsk(app, fan.token, { question: 'What is the score?' }).expect(200);
    expect(complete).toHaveBeenCalledTimes(2);

    const limited = await submitAsk(app, fan.token, { question: 'What is the score?' })
      .set('x-request-id', 'ask-rate-limited')
      .expect(429);
    expect(limited.headers['retry-after']).toBe('10');
    expectErrorEnvelope(limited.body, 'ask-rate-limited', 'RATE_LIMITED', 'Too many questions');
    expect(JSON.stringify(limited.body)).not.toContain('What is the score?');
    expect(complete).toHaveBeenCalledTimes(2);

    await submitAsk(app, admin.token, { question: 'What is the score?' }).expect(200);
    expect(complete).toHaveBeenCalledTimes(3);

    now = 11_000;
    await submitAsk(app, fan.token, { question: 'What is the score?' }).expect(200);
    expect(complete).toHaveBeenCalledTimes(4);
  });

  it('uses default per-service rate limits of five questions per ten seconds', async () => {
    const complete = vi.fn<AiProvider['complete']>(async () => ({
      ok: true,
      text: 'A grounded answer.',
      provenance: aiProvenance,
    }));
    const askService = createAskService({
      database: db,
      aiProvider: fakeProvider({ complete }),
    });
    const app = createTestApp({
      analysisRouter: createAnalysisRouter({ database: db, askService }),
    });
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await submitAsk(app, fan.token, { question: 'What is the score?' }).expect(200);
    }
    expect(complete).toHaveBeenCalledTimes(5);

    const limited = await submitAsk(app, fan.token, { question: 'What is the score?' })
      .set('x-request-id', 'ask-default-limited')
      .expect(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expectErrorEnvelope(limited.body, 'ask-default-limited', 'RATE_LIMITED', 'Too many questions');
    expect(complete).toHaveBeenCalledTimes(5);

    const secondService = createAskService({
      database: db,
      aiProvider: fakeProvider({ complete }),
    });
    const secondApp = createTestApp({
      analysisRouter: createAnalysisRouter({ database: db, askService: secondService }),
    });
    const secondFan = await loginAs(secondApp, DEMO_FAN_ACCOUNT);
    await submitAsk(secondApp, secondFan.token, { question: 'What is the score?' }).expect(200);
  });
});

function envValue(key: string): string | undefined {
  return process.env[key];
}
