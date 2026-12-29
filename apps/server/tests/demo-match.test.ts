import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { closeDatabase, db } from '../src/db/client.js';
import { balls, matches, overSettlements, predictions } from '../src/db/schema.js';
import {
  DEMO_MATCH_ID,
  DEMO_MATCH_TITLE,
  createDemoMatchLoop,
  type DemoMatchLoop,
} from '../src/modules/simulation/demo-match.js';
import { attachRealtimeGateway, type RealtimeGateway } from '../src/realtime/gateway.js';
import { createRealtimeHub, type RealtimeHub } from '../src/realtime/hub.js';
import type { ServerFrame } from '../src/realtime/protocol.js';
import { resetDatabase } from './helpers/db.js';

const TEST_CORS_ORIGIN = 'http://localhost:5173';

type BallFrame = Extract<ServerFrame, { type: 'ball' }>;

interface TestServer {
  app: ReturnType<typeof createApp>;
  server: Server;
  gateway: RealtimeGateway;
  hub: RealtimeHub;
  wsBaseUrl: string;
  close(): Promise<void>;
}

async function startTestServer(): Promise<TestServer> {
  const hub = createRealtimeHub();
  const app = createApp({
    corsOrigin: TEST_CORS_ORIGIN,
    readinessProbe: async () => true,
    realtimeHub: hub,
  });
  const server = createServer(app);
  const gateway = attachRealtimeGateway(server, { hub });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;

  return {
    app,
    server,
    gateway,
    hub,
    wsBaseUrl: `ws://127.0.0.1:${address.port}`,
    async close() {
      await gateway.close();
      hub.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function demoLoop(hub: RealtimeHub, overrides: { oversPerInnings?: number } = {}) {
  return createDemoMatchLoop({
    database: db,
    realtimeHub: hub,
    oversPerInnings: overrides.oversPerInnings ?? 1,
    aiCommentaryIntervalMs: 0,
  });
}

async function expectDemoBallOverWebSocket(
  wsBaseUrl: string,
  matchId: string,
  onReady: () => Promise<void>,
): Promise<BallFrame['ball']> {
  const socket = new WebSocket(`${wsBaseUrl}/ws?matchId=${matchId}&afterSeq=0`);
  try {
    return await new Promise<BallFrame['ball']>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Demo websocket timed out')), 4000);
      let advanced = false;
      socket.on('message', (data) => {
        const frame = JSON.parse(data.toString()) as ServerFrame;
        if (frame.type === 'ready' && !advanced) {
          advanced = true;
          void onReady().catch((error: unknown) => {
            clearTimeout(timer);
            reject(error);
          });
        } else if (frame.type === 'ball') {
          clearTimeout(timer);
          resolve(frame.ball);
        }
      });
      socket.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  } finally {
    socket.terminate();
  }
}

async function advanceUntilCompleted(loop: DemoMatchLoop): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const [row] = await db
      .select({ status: matches.status })
      .from(matches)
      .where(eq(matches.id, DEMO_MATCH_ID));
    if (row?.status === 'completed') return;
    await loop.advanceOnce();
  }
  throw new Error('Demo match did not complete');
}

describe('looping demo match', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it('exposes the labelled demo separately from real local and provider matches', async () => {
    await db.insert(matches).values({
      id: 'real-club-live',
      title: 'Mumbai A vs Mumbai B',
      venue: 'Wankhede',
      homeTeam: 'Mumbai A',
      awayTeam: 'Mumbai B',
      oversPerInnings: 10,
      status: 'live',
    });
    const server = await startTestServer();
    const loop = demoLoop(server.hub);

    try {
      await loop.ensureMatch();

      const directory = await request(server.app).get('/api/live').expect(200);
      expect(directory.body.demo).toEqual({ id: DEMO_MATCH_ID, title: DEMO_MATCH_TITLE });
      expect(directory.body.local).toEqual([
        { id: 'real-club-live', title: 'Mumbai A vs Mumbai B' },
      ]);
      expect(directory.body.fixtures).toEqual([]);
      expect(directory.body.demo.title).toMatch(/simulated/i);

      const match = await request(server.app).get(`/api/matches/${DEMO_MATCH_ID}`).expect(200);
      expect(match.body.match).toMatchObject({
        id: DEMO_MATCH_ID,
        title: DEMO_MATCH_TITLE,
        source: 'club',
        status: 'live',
        competition: 'Demo simulation',
        statusLabel: 'Simulated · autoplay',
        isDemo: true,
      });

      const real = await request(server.app).get('/api/matches/real-club-live').expect(200);
      expect(real.body.match).not.toHaveProperty('isDemo');
    } finally {
      loop.stop();
      await server.close();
    }
  });

  it('runs all match features on the demo and loops into fresh cycles with cleanup', async () => {
    const server = await startTestServer();
    const loop = demoLoop(server.hub);

    try {
      await loop.ensureMatch();
      const signup = await request(server.app)
        .post('/api/auth/signup')
        .send({
          email: 'demo.evaluator@example.com',
          password: 'CorrectHorse1!',
          name: 'Evaluator',
        })
        .expect(201);
      const token = signup.body.token as string;

      const base = `/api/matches/${DEMO_MATCH_ID}`;
      await request(server.app)
        .post(`${base}/predictions`)
        .set('authorization', `Bearer ${token}`)
        .send({ innings: 1, over: 0, bucket: '0-5' })
        .expect(201);

      const firstBall = await expectDemoBallOverWebSocket(
        server.wsBaseUrl,
        DEMO_MATCH_ID,
        async () => {
          await loop.advanceOnce();
        },
      );
      expect(firstBall).toMatchObject({ seq: 1, cycle: 1, innings: 1 });

      await request(server.app)
        .post(`${base}/chat/messages`)
        .set('authorization', `Bearer ${token}`)
        .send({ text: 'Great demo match' })
        .expect(201);

      const ask = await request(server.app)
        .post(`${base}/ask`)
        .set('authorization', `Bearer ${token}`)
        .send({ question: 'What is the score?' })
        .expect(200);
      expect(ask.body.answer).toContain('Current score');

      await advanceUntilCompleted(loop);

      const completed = await request(server.app).get(base).expect(200);
      expect(completed.body.match.status).toBe('completed');
      const scorecard = await request(server.app).get(`${base}/scorecard`).expect(200);
      expect(scorecard.body.innings.length).toBeGreaterThanOrEqual(1);
      const commentary = await request(server.app).get(`${base}/commentary`).expect(200);
      expect(commentary.body.entries.length).toBeGreaterThan(0);
      const ballsList = await request(server.app).get(`${base}/balls`).expect(200);
      expect(ballsList.body.balls.length).toBeGreaterThan(0);

      const mine = await request(server.app)
        .get(`${base}/predictions/me`)
        .set('authorization', `Bearer ${token}`)
        .expect(200);
      expect(mine.body.predictions[0]).toMatchObject({ cycle: 1, innings: 1, over: 0 });
      expect(mine.body.predictions[0].points).not.toBeNull();
      const leaderboard = await request(server.app).get(`${base}/leaderboard`).expect(200);
      expect(leaderboard.body.leaderboard[0]).toMatchObject({
        name: 'Evaluator',
        predictions: 1,
      });
      const chat = await request(server.app).get(`${base}/chat/messages`).expect(200);
      expect(chat.body.messages[0]).toMatchObject({ text: 'Great demo match' });

      const cycleOneLastSeq = ballsList.body.balls.at(-1).seq as number;
      await loop.advanceOnce();
      const cycleTwo = await request(server.app).get(base).expect(200);
      expect(cycleTwo.body).toMatchObject({
        cycle: 2,
        match: { status: 'live', currentInnings: 1, isDemo: true },
      });
      const cycleTwoBalls = await request(server.app).get(`${base}/balls?cycle=2`).expect(200);
      expect(cycleTwoBalls.body.balls).toHaveLength(1);
      expect(cycleTwoBalls.body.balls[0].seq).toBeGreaterThan(cycleOneLastSeq);

      await db.update(matches).set({ status: 'completed' }).where(eq(matches.id, DEMO_MATCH_ID));
      await loop.advanceOnce();
      const cycleThree = await request(server.app).get(base).expect(200);
      expect(cycleThree.body).toMatchObject({ cycle: 3, match: { status: 'live' } });

      const cycleOneBalls = await db
        .select()
        .from(balls)
        .where(and(eq(balls.matchId, DEMO_MATCH_ID), eq(balls.cycle, 1)));
      const cycleOneSettlements = await db
        .select()
        .from(overSettlements)
        .where(and(eq(overSettlements.matchId, DEMO_MATCH_ID), eq(overSettlements.cycle, 1)));
      const cycleOnePredictions = await db
        .select()
        .from(predictions)
        .where(and(eq(predictions.matchId, DEMO_MATCH_ID), eq(predictions.cycle, 1)));
      const cycleTwoRows = await db
        .select()
        .from(balls)
        .where(and(eq(balls.matchId, DEMO_MATCH_ID), eq(balls.cycle, 2)));
      const cycleThreeRows = await db
        .select()
        .from(balls)
        .where(and(eq(balls.matchId, DEMO_MATCH_ID), eq(balls.cycle, 3)));
      expect(cycleOneBalls).toHaveLength(0);
      expect(cycleOneSettlements).toHaveLength(0);
      expect(cycleOnePredictions).toHaveLength(0);
      expect(cycleTwoRows.length).toBeGreaterThan(0);
      expect(cycleThreeRows).toHaveLength(1);
    } finally {
      loop.stop();
      await server.close();
    }
  });
});
