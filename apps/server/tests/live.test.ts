import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createAiProvider } from '../src/ai/ai.provider.js';
import { createApp } from '../src/app.js';
import { closeDatabase, db } from '../src/db/client.js';
import { matches, users } from '../src/db/schema.js';
import { DEMO_ADMIN_ACCOUNT, seedDemoMatch, seedDemoUsers } from '../src/db/seed.js';
import { env } from '../src/env.js';
import type { LiveFeed } from '../src/modules/live/live-feed.js';
import { attachRealtimeGateway } from '../src/realtime/gateway.js';
import { createRealtimeHub } from '../src/realtime/hub.js';
import type { ServerFrame } from '../src/realtime/protocol.js';
import { resetDatabase } from './helpers/db.js';

const TEST_CORS_ORIGIN = 'http://localhost:5173';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const clubBody = {
  battingFirst: 'Mumbai A',
  bowlingFirst: 'Mumbai B',
  venue: 'Wankhede',
  overs: 18,
};

function createTestApp(options: Parameters<typeof createApp>[0] = {}) {
  return createApp({
    corsOrigin: TEST_CORS_ORIGIN,
    readinessProbe: async () => true,
    ...options,
  });
}

function expectErrorEnvelope(body: unknown, code: string, error: string): void {
  expect(body).toEqual({
    error,
    code,
    requestId: expect.any(String),
  });
}

async function loginAs(app: ReturnType<typeof createTestApp>, email: string, password: string) {
  const response = await request(app).post('/api/auth/login').send({ email, password }).expect(200);
  return response.body.token as string;
}

async function insertMatch(
  id: string,
  status: 'upcoming' | 'live' | 'completed',
  title = 'Club fixture',
) {
  await db.insert(matches).values({
    id,
    title,
    venue: 'Local ground',
    homeTeam: 'Home',
    awayTeam: 'Away',
    oversPerInnings: 10,
    status,
    currentInnings: 1,
  });
}

function fakeFeed(): LiveFeed {
  return {
    snapshot: () => ({
      feed: 'current',
      checkedAt: '2026-12-27T10:00:00.000Z',
      fixtures: [
        {
          id: 'sportmonks-77',
          title: 'England vs South Africa',
          status: '1st Innings',
          competition: 'International',
          venue: 'Lord’s',
          innings: [{ team: 'England', number: 1, runs: 80, wickets: 2, overs: 12.4 }],
          commentary: [
            { at: '2026-12-27T10:00:00.000Z', text: 'Feed update', source: 'score feed' },
          ],
        },
      ],
      ai: {
        configured: false,
        provider: 'openai-compatible',
        model: null,
        baseUrlHost: null,
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastOutcome: null,
        lastHttpStatus: null,
        lastErrorCode: null,
        commentary: {
          lastAttemptAt: null,
          lastSuccessAt: null,
          lastOutcome: null,
          lastRejectionReason: null,
        },
      },
    }),
    refresh: async () => {},
    start: () => {},
    stop: () => {},
  };
}

async function connectWs(url: string): Promise<{ frames: ServerFrame[]; code: number }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${url}/ws?matchId=demo&afterSeq=0`);
    const frames: ServerFrame[] = [];
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error('WebSocket check timed out'));
    }, 3000);

    socket.on('message', (data) => {
      frames.push(JSON.parse(data.toString()) as ServerFrame);
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on('close', (code) => {
      clearTimeout(timer);
      resolve({ frames, code });
    });
  });
}

describe('live match centre', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it('returns the provider snapshot and only live non-legacy club matches', async () => {
    await seedDemoMatch(db);
    await insertMatch('club-live', 'live', 'Live club');
    await insertMatch('club-done', 'completed', 'Completed club');
    await insertMatch('club-soon', 'upcoming', 'Upcoming club');

    const plain = await request(createTestApp()).get('/api/live').expect(200);
    expect(plain.body).toEqual({
      feed: 'unconfigured',
      checkedAt: null,
      fixtures: [],
      local: [{ id: 'club-live', title: 'Live club' }],
      ai: {
        configured: false,
        provider: 'openai-compatible',
        model: null,
        baseUrlHost: null,
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastOutcome: null,
        lastHttpStatus: null,
        lastErrorCode: null,
        commentary: {
          lastAttemptAt: null,
          lastSuccessAt: null,
          lastOutcome: null,
          lastRejectionReason: null,
        },
      },
    });

    const wired = await request(createTestApp({ liveFeed: fakeFeed() }))
      .get('/api/live')
      .expect(200);
    expect(wired.body).toEqual({
      ...fakeFeed().snapshot(),
      local: [{ id: 'club-live', title: 'Live club' }],
    });
  });

  it('exposes sanitized AI diagnostics on the live directory without a feed', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: 'Grounded.' } }] }), {
          status: 200,
        }),
    );
    const aiProvider = createAiProvider({
      apiKey: 'secret-test-key',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-helium',
      timeoutMs: 1000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const response = await request(createTestApp({ aiProvider })).get('/api/live').expect(200);

    expect(response.body.ai).toMatchObject({
      configured: true,
      provider: 'openai-compatible',
      model: 'gemini-helium',
      baseUrlHost: 'generativelanguage.googleapis.com',
      lastOutcome: null,
      lastErrorCode: null,
    });
    expect(JSON.stringify(response.body)).not.toContain('secret-test-key');
  });

  it('creates club matches only for authenticated admins with valid details', async () => {
    await seedDemoUsers(db);
    const app = createTestApp();

    const unauthenticated = await request(app).post('/api/live/club').send(clubBody).expect(401);
    expectErrorEnvelope(unauthenticated.body, 'UNAUTHORIZED', 'Unauthorized');

    const signup = await request(app)
      .post('/api/auth/signup')
      .send({ email: 'fan@example.com', password: 'CorrectHorse1!', name: 'Real Fan' })
      .expect(201);
    const fanToken = signup.body.token as string;

    const forbidden = await request(app)
      .post('/api/live/club')
      .set('authorization', `Bearer ${fanToken}`)
      .send(clubBody)
      .expect(403);
    expectErrorEnvelope(forbidden.body, 'FORBIDDEN', 'Forbidden');

    const adminToken = await loginAs(app, DEMO_ADMIN_ACCOUNT.email, DEMO_ADMIN_ACCOUNT.password);
    const invalidBodies: Array<Record<string, unknown>> = [
      {},
      { ...clubBody, extra: true },
      { ...clubBody, battingFirst: '  ' },
      { ...clubBody, venue: 'x'.repeat(121) },
      { ...clubBody, overs: 0 },
      { ...clubBody, overs: 51 },
      { ...clubBody, overs: 1.5 },
      { ...clubBody, overs: '20' },
      { ...clubBody, battingFirst: 'Mumbai A', bowlingFirst: 'mumbai a' },
      { ...clubBody, battingFirst: 'A'.repeat(64), bowlingFirst: 'B'.repeat(64) },
    ];

    for (const body of invalidBodies) {
      const response = await request(app)
        .post('/api/live/club')
        .set('authorization', `Bearer ${adminToken}`)
        .send(body)
        .expect(400);
      expectErrorEnvelope(response.body, 'INVALID_BODY', 'Invalid match details');
    }

    const created = await request(app)
      .post('/api/live/club')
      .set('authorization', `Bearer ${adminToken}`)
      .send(clubBody)
      .expect(201);
    expect(created.body).toEqual({
      id: expect.stringMatching(UUID_PATTERN),
      title: 'Mumbai A vs Mumbai B',
    });

    const [stored] = await db.select().from(matches).where(eq(matches.id, created.body.id));
    expect(stored).toMatchObject({
      id: created.body.id,
      title: 'Mumbai A vs Mumbai B',
      homeTeam: 'Mumbai A',
      awayTeam: 'Mumbai B',
      venue: 'Wankhede',
      oversPerInnings: 18,
      status: 'live',
      currentInnings: 1,
    });

    const directory = await request(app).get('/api/live').expect(200);
    expect(directory.body.local).toEqual([{ id: created.body.id, title: 'Mumbai A vs Mumbai B' }]);
  });

  it('scores a club match, lets an admin finish it and removes it from the live list', async () => {
    await seedDemoUsers(db);
    const app = createTestApp();
    const adminToken = await loginAs(app, DEMO_ADMIN_ACCOUNT.email, DEMO_ADMIN_ACCOUNT.password);

    const fanSignup = await request(app)
      .post('/api/auth/signup')
      .send({ email: 'scorer.fan@example.com', password: 'CorrectHorse1!', name: 'Scorer Fan' })
      .expect(201);
    const fanToken = fanSignup.body.token as string;

    const created = await request(app)
      .post('/api/live/club')
      .set('authorization', `Bearer ${adminToken}`)
      .send(clubBody)
      .expect(201);
    const matchId = created.body.id as string;

    const ball = {
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Asha',
      bowler: 'Bina',
      runsOffBat: 4,
      extraRuns: 0,
      isLegal: true,
      isWicket: false,
    };

    const fanBall = await request(app)
      .post(`/api/matches/${matchId}/balls`)
      .set('authorization', `Bearer ${fanToken}`)
      .send(ball)
      .expect(403);
    expectErrorEnvelope(fanBall.body, 'FORBIDDEN', 'Forbidden');

    await request(app)
      .post(`/api/matches/${matchId}/balls`)
      .set('authorization', `Bearer ${adminToken}`)
      .send(ball)
      .expect(201);

    const snapshot = await request(app).get(`/api/matches/${matchId}`).expect(200);
    expect(snapshot.body.score).toMatchObject({ runs: 4, wickets: 0, legalBalls: 1, overs: '0.1' });

    await request(app)
      .post(`/api/matches/${matchId}/finish`)
      .set('authorization', `Bearer ${fanToken}`)
      .send({})
      .expect(403);

    const finished = await request(app)
      .post(`/api/matches/${matchId}/finish`)
      .set('authorization', `Bearer ${adminToken}`)
      .send({})
      .expect(200);
    expect(finished.body).toEqual({ id: matchId, status: 'completed' });

    const directory = await request(app).get('/api/live').expect(200);
    expect(directory.body.local).toEqual([]);

    const again = await request(app)
      .post(`/api/matches/${matchId}/finish`)
      .set('authorization', `Bearer ${adminToken}`)
      .send({})
      .expect(409);
    expectErrorEnvelope(again.body, 'MATCH_COMPLETED', 'Match is already completed');

    const lateBall = await request(app)
      .post(`/api/matches/${matchId}/balls`)
      .set('authorization', `Bearer ${adminToken}`)
      .send({ ...ball, ballInOver: 2 })
      .expect(409);
    expectErrorEnvelope(lateBall.body, 'MATCH_COMPLETED', 'Match is already completed');

    const missing = await request(app)
      .post('/api/matches/missing/finish')
      .set('authorization', `Bearer ${adminToken}`)
      .send({})
      .expect(404);
    expectErrorEnvelope(missing.body, 'MATCH_NOT_FOUND', 'Match not found');
  });

  it('disables legacy fixtures, demo accounts and simulation outside tests while real auth works', async () => {
    await seedDemoMatch(db);
    await seedDemoUsers(db);
    await insertMatch('real-club', 'live', 'Real club');
    const app = createTestApp();
    const demoLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: DEMO_ADMIN_ACCOUNT.email, password: DEMO_ADMIN_ACCOUNT.password })
      .expect(200);
    const demoToken = demoLogin.body.token as string;
    const originalNodeEnv = env.NODE_ENV;
    const hub = createRealtimeHub();
    const server = createServer(app);
    const gateway = attachRealtimeGateway(server, { hub });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      env.NODE_ENV = 'production';

      await expect(seedDemoMatch(db)).rejects.toThrow(/restricted to test/);
      await expect(seedDemoUsers(db)).rejects.toThrow(/restricted to test/);

      const demoSignup = await request(app)
        .post('/api/auth/signup')
        .send({ email: 'new@demo.krikbuzz', password: 'CorrectHorse1!', name: 'Demo' })
        .expect(403);
      expectErrorEnvelope(demoSignup.body, 'FORBIDDEN', 'Reserved email domain');

      const demoLoginBlocked = await request(app)
        .post('/api/auth/login')
        .send({ email: DEMO_ADMIN_ACCOUNT.email, password: DEMO_ADMIN_ACCOUNT.password })
        .expect(401);
      expectErrorEnvelope(
        demoLoginBlocked.body,
        'INVALID_CREDENTIALS',
        'Invalid email or password',
      );

      const staleToken = await request(app)
        .get('/api/auth/me')
        .set('authorization', `Bearer ${demoToken}`)
        .expect(401);
      expectErrorEnvelope(staleToken.body, 'UNAUTHORIZED', 'Unauthorized');

      await request(app)
        .post('/api/live/club')
        .set('authorization', `Bearer ${demoToken}`)
        .send(clubBody)
        .expect(401);

      const signup = await request(app)
        .post('/api/auth/signup')
        .send({ email: 'real.scorer@example.com', password: 'CorrectHorse1!', name: 'Real Scorer' })
        .expect(201);
      expect(signup.body.user).toMatchObject({ email: 'real.scorer@example.com', role: 'fan' });
      const fanToken = signup.body.token as string;
      const me = await request(app)
        .get('/api/auth/me')
        .set('authorization', `Bearer ${fanToken}`)
        .expect(200);
      expect(me.body.user).toMatchObject({ email: 'real.scorer@example.com', role: 'fan' });

      const loggedIn = await loginAs(app, 'real.scorer@example.com', 'CorrectHorse1!');
      await request(app)
        .post('/api/live/club')
        .set('authorization', `Bearer ${loggedIn}`)
        .send(clubBody)
        .expect(403);

      await db
        .update(users)
        .set({ role: 'admin' })
        .where(eq(users.email, 'real.scorer@example.com'));
      const promoted = await loginAs(app, 'real.scorer@example.com', 'CorrectHorse1!');
      const club = await request(app)
        .post('/api/live/club')
        .set('authorization', `Bearer ${promoted}`)
        .send(clubBody)
        .expect(201);
      expect(club.body.id).toMatch(UUID_PATTERN);

      for (const path of [
        '/api/matches/demo',
        '/api/matches/%64emo',
        '/api/matches/demo/scorecard',
        '/api/matches/demo/balls',
        '/api/matches/demo/chat/messages',
        '/api/matches/demo/commentary',
        '/api/matches/demo/predictions/me',
      ]) {
        const response = await request(app).get(path).expect(404);
        expectErrorEnvelope(response.body, 'NOT_FOUND', 'Not found');
      }

      const simulated = await request(app)
        .post('/api/matches/real-club/simulate')
        .set('authorization', `Bearer ${fanToken}`)
        .send({ count: 1 })
        .expect(404);
      expectErrorEnvelope(simulated.body, 'NOT_FOUND', 'Not found');

      const simulatedDemo = await request(app)
        .post('/api/matches/demo/simulate')
        .set('authorization', `Bearer ${promoted}`)
        .send({ count: 1 })
        .expect(404);
      expectErrorEnvelope(simulatedDemo.body, 'NOT_FOUND', 'Not found');

      const address = server.address() as AddressInfo;
      const socketResult = await connectWs(`ws://127.0.0.1:${address.port}`);
      expect(socketResult.frames).toEqual([
        { type: 'error', code: 'MATCH_NOT_FOUND', message: 'Match not found' },
      ]);
      expect(socketResult.code).toBe(1008);
    } finally {
      env.NODE_ENV = originalNodeEnv;
      await gateway.close();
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
  });
});
