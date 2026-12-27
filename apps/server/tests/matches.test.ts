import { count, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { closeDatabase, db } from '../src/db/client.js';
import { balls, matches } from '../src/db/schema.js';
import {
  DEMO_ADMIN_ACCOUNT,
  DEMO_FAN_ACCOUNT,
  seedDemoMatch,
  seedDemoUsers,
} from '../src/db/seed.js';
import { env } from '../src/env.js';
import { resetDatabase } from './helpers/db.js';

const TEST_CORS_ORIGIN = 'http://localhost:5173';

const demoMatch = {
  id: 'demo',
  title: 'India vs Australia (Demo)',
  venue: 'Wankhede Stadium, Mumbai',
  homeTeam: 'India',
  awayTeam: 'Australia',
  oversPerInnings: 10,
  status: 'live',
  currentInnings: 1,
  source: 'club',
  competition: '',
  statusLabel: '',
};

function createTestApp() {
  return createApp({
    corsOrigin: TEST_CORS_ORIGIN,
    readinessProbe: async () => true,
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
): Promise<string> {
  const response = await request(app)
    .post('/api/auth/login')
    .send({ email: account.email, password: account.password })
    .expect(200);

  return response.body.token as string;
}

async function countBalls(): Promise<number> {
  const rows = await db.select({ value: count() }).from(balls);
  return rows[0]?.value ?? 0;
}

describe('matches', () => {
  let app: ReturnType<typeof createTestApp>;

  beforeEach(async () => {
    await resetDatabase();
    await seedDemoMatch(db);
    await seedDemoUsers(db);
    app = createTestApp();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it('returns seeded match details with zero score and default cycle 1', async () => {
    const response = await request(app).get('/api/matches/demo').expect(200);

    expect(response.body).toEqual({
      match: demoMatch,
      cycle: 1,
      score: {
        innings: 1,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        overs: '0.0',
        runRate: 0,
      },
    });
    expect(Object.keys(response.body.match).sort()).toEqual([
      'awayTeam',
      'competition',
      'currentInnings',
      'homeTeam',
      'id',
      'oversPerInnings',
      'source',
      'status',
      'statusLabel',
      'title',
      'venue',
    ]);
    expect(JSON.stringify(response.body)).not.toContain('passwordHash');
    expect(JSON.stringify(response.body)).not.toContain(env.JWT_SECRET);
  });

  it('returns 404 MATCH_NOT_FOUND for unknown matches on reads and ball ingestion', async () => {
    const adminToken = await loginAs(app, DEMO_ADMIN_ACCOUNT);
    const readPaths = [
      '/api/matches/nope',
      '/api/matches/nope/scorecard',
      '/api/matches/nope/balls',
    ];

    for (const path of readPaths) {
      const response = await request(app)
        .get(path)
        .set('x-request-id', 'missing-match')
        .expect(404);

      expectErrorEnvelope(response.body, 'missing-match', 'MATCH_NOT_FOUND', 'Match not found');
    }

    const postResponse = await request(app)
      .post('/api/matches/nope/balls')
      .set('authorization', `Bearer ${adminToken}`)
      .set('x-request-id', 'missing-match-ingest')
      .send({
        innings: 1,
        over: 0,
        ballInOver: 1,
        batter: 'Asha',
        bowler: 'Bina',
      })
      .expect(404);

    expectErrorEnvelope(
      postResponse.body,
      'missing-match-ingest',
      'MATCH_NOT_FOUND',
      'Match not found',
    );
    expect(await countBalls()).toBe(0);
  });

  it('rejects invalid and repeated query parameters with INVALID_QUERY', async () => {
    const paths = [
      '/api/matches/demo?limit=0',
      '/api/matches/demo/balls?limit=0',
      '/api/matches/demo/balls?limit=201',
      '/api/matches/demo?cycle=0',
      '/api/matches/demo/scorecard?cycle=0',
      '/api/matches/demo?unknown=1',
      '/api/matches/demo/balls?afterSeq=-1',
      '/api/matches/demo/balls?limit=abc',
      '/api/matches/demo/balls?limit=10.5',
      '/api/matches/demo?cycle=1&cycle=2',
      '/api/matches/demo/balls?limit=10&limit=20',
      '/api/matches/demo/scorecard?cycle=999999999999',
      '/api/matches/demo/balls?cycle=2147483648',
      '/api/matches/demo/balls?innings=999999999999',
      '/api/matches/demo/balls?afterSeq=999999999999999',
    ];

    for (const path of paths) {
      const response = await request(app).get(path).set('x-request-id', 'bad-query').expect(400);

      expectErrorEnvelope(response.body, 'bad-query', 'INVALID_QUERY', 'Invalid query parameters');
    }
  });

  it('requires admin auth to ingest balls and returns the exact ball shape', async () => {
    const fanToken = await loginAs(app, DEMO_FAN_ACCOUNT);
    const adminToken = await loginAs(app, DEMO_ADMIN_ACCOUNT);
    const payload = {
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: '  Asha  ',
      bowler: '  Bina  ',
    };

    const noToken = await request(app)
      .post('/api/matches/demo/balls')
      .set('x-request-id', 'no-token')
      .send(payload)
      .expect(401);
    expectErrorEnvelope(noToken.body, 'no-token', 'UNAUTHORIZED', 'Unauthorized');

    const fan = await request(app)
      .post('/api/matches/demo/balls')
      .set('authorization', `Bearer ${fanToken}`)
      .set('x-request-id', 'fan-token')
      .send(payload)
      .expect(403);
    expectErrorEnvelope(fan.body, 'fan-token', 'FORBIDDEN', 'Forbidden');

    const created = await request(app)
      .post('/api/matches/demo/balls')
      .set('authorization', `Bearer ${adminToken}`)
      .send(payload)
      .expect(201);

    expect(Object.keys(created.body)).toEqual(['ball']);
    expect(created.body.ball).toEqual({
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
      createdAt: expect.any(String),
    });
    expect(Object.keys(created.body.ball).sort()).toEqual(
      [
        'seq',
        'cycle',
        'innings',
        'over',
        'ballInOver',
        'batter',
        'bowler',
        'runsOffBat',
        'extraRuns',
        'isLegal',
        'isWicket',
        'dismissedBatter',
        'dismissalType',
        'commentary',
        'createdAt',
      ].sort(),
    );
    expect(Number.isNaN(Date.parse(created.body.ball.createdAt as string))).toBe(false);
    expect(JSON.stringify(created.body)).not.toContain('passwordHash');
    expect(JSON.stringify(created.body)).not.toContain(env.JWT_SECRET);
    expect(JSON.stringify(created.body)).not.toContain(DEMO_ADMIN_ACCOUNT.password);

    const stored = await db.select().from(balls).where(eq(balls.matchId, 'demo'));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      matchId: 'demo',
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
    });
  });

  it('rejects invalid ball bodies without changing stored balls', async () => {
    const adminToken = await loginAs(app, DEMO_ADMIN_ACCOUNT);
    const base = {
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Asha',
      bowler: 'Bina',
    };
    const invalidBodies: Array<Record<string, unknown>> = [
      { ...base, seq: 99 },
      { ...base, role: 'admin' },
      { ...base, id: 1 },
      { ...base, matchId: 'demo' },
      { ...base, createdAt: '2026-01-01T00:00:00.000Z' },
      { innings: 1, over: 0, ballInOver: 1, bowler: 'Bina' },
      { ...base, runsOffBat: 7 },
      { ...base, extraRuns: 6 },
      { ...base, innings: 0 },
      { ...base, innings: 3 },
      { ...base, over: -1 },
      { ...base, over: 10 },
      { ...base, ballInOver: 0 },
      { ...base, ballInOver: 7 },
      { ...base, isWicket: true },
      { ...base, isWicket: true, dismissedBatter: 'Asha' },
      { ...base, isWicket: true, dismissalType: 'caught' },
      { ...base, isWicket: false, dismissedBatter: 'Asha' },
      { ...base, isWicket: false, dismissalType: 'caught' },
      { ...base, isLegal: false, extraRuns: 0 },
      { ...base, isLegal: false },
    ];

    for (const body of invalidBodies) {
      const response = await request(app)
        .post('/api/matches/demo/balls')
        .set('authorization', `Bearer ${adminToken}`)
        .set('x-request-id', 'invalid-ball')
        .send(body)
        .expect(400);

      expectErrorEnvelope(response.body, 'invalid-ball', 'INVALID_BODY', 'Invalid request body');
    }

    expect(await countBalls()).toBe(0);
  });

  it('assigns contiguous seq values across cycles and innings and filters ball lists', async () => {
    const adminToken = await loginAs(app, DEMO_ADMIN_ACCOUNT);
    const payloads = [
      {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: 1,
        batter: 'Asha',
        bowler: 'Bina',
        runsOffBat: 1,
      },
      {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: 2,
        batter: 'Asha',
        bowler: 'Bina',
        extraRuns: 1,
        isLegal: false,
      },
      {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: 2,
        batter: 'Asha',
        bowler: 'Bina',
        runsOffBat: 4,
      },
      {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: 3,
        batter: 'Asha',
        bowler: 'Bina',
        isWicket: true,
        dismissedBatter: 'Asha',
        dismissalType: 'caught',
      },
      {
        cycle: 1,
        innings: 2,
        over: 0,
        ballInOver: 1,
        batter: 'Virat',
        bowler: 'Chahal',
        runsOffBat: 2,
      },
      {
        cycle: 1,
        innings: 2,
        over: 0,
        ballInOver: 2,
        batter: 'Virat',
        bowler: 'Chahal',
        runsOffBat: 6,
      },
      {
        cycle: 2,
        innings: 2,
        over: 1,
        ballInOver: 1,
        batter: 'Virat',
        bowler: 'Bumrah',
        runsOffBat: 1,
      },
    ];

    const seqs: number[] = [];
    for (const payload of payloads) {
      const response = await request(app)
        .post('/api/matches/demo/balls')
        .set('authorization', `Bearer ${adminToken}`)
        .send(payload)
        .expect(201);

      seqs.push(response.body.ball.seq as number);
    }

    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(await countBalls()).toBe(7);

    const cases: Array<{ path: string; expectedSeqs: number[] }> = [
      { path: '/api/matches/demo/balls', expectedSeqs: [1, 2, 3, 4, 5, 6, 7] },
      { path: '/api/matches/demo/balls?cycle=1', expectedSeqs: [1, 2, 3, 4, 5, 6] },
      { path: '/api/matches/demo/balls?cycle=2', expectedSeqs: [7] },
      { path: '/api/matches/demo/balls?innings=2', expectedSeqs: [5, 6, 7] },
      { path: '/api/matches/demo/balls?cycle=1&innings=2', expectedSeqs: [5, 6] },
      { path: '/api/matches/demo/balls?afterSeq=4', expectedSeqs: [5, 6, 7] },
      { path: '/api/matches/demo/balls?limit=2', expectedSeqs: [1, 2] },
      { path: '/api/matches/demo/balls?afterSeq=2&limit=2', expectedSeqs: [3, 4] },
      {
        path: '/api/matches/demo/balls?cycle=1&afterSeq=1&limit=3',
        expectedSeqs: [2, 3, 4],
      },
    ];

    for (const testCase of cases) {
      const response = await request(app).get(testCase.path).expect(200);
      expect((response.body.balls as Array<{ seq: number }>).map((ball) => ball.seq)).toEqual(
        testCase.expectedSeqs,
      );
    }
  });

  it('updates current innings and only transitions upcoming status to live', async () => {
    const adminToken = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    await db
      .update(matches)
      .set({ status: 'upcoming', currentInnings: 1 })
      .where(eq(matches.id, 'demo'));

    await request(app)
      .post('/api/matches/demo/balls')
      .set('authorization', `Bearer ${adminToken}`)
      .send({
        innings: 2,
        over: 0,
        ballInOver: 1,
        batter: 'Asha',
        bowler: 'Bina',
        runsOffBat: 4,
      })
      .expect(201);

    const afterUpcoming = await request(app).get('/api/matches/demo').expect(200);
    expect(afterUpcoming.body.match).toMatchObject({ status: 'live', currentInnings: 2 });
    expect(afterUpcoming.body.score).toEqual({
      innings: 2,
      runs: 4,
      wickets: 0,
      legalBalls: 1,
      overs: '0.1',
      runRate: 24,
    });

    await db.update(matches).set({ status: 'completed' }).where(eq(matches.id, 'demo'));

    await request(app)
      .post('/api/matches/demo/balls')
      .set('authorization', `Bearer ${adminToken}`)
      .send({
        innings: 2,
        over: 0,
        ballInOver: 2,
        batter: 'Asha',
        bowler: 'Bina',
        runsOffBat: 1,
      })
      .expect(409);

    const afterCompleted = await request(app).get('/api/matches/demo').expect(200);
    expect(afterCompleted.body.match).toMatchObject({ status: 'completed', currentInnings: 2 });
    expect(afterCompleted.body.score).toEqual(afterUpcoming.body.score);
  });

  it('returns scorecards from persisted balls and selects cycles with the default rule', async () => {
    const adminToken = await loginAs(app, DEMO_ADMIN_ACCOUNT);
    const cycleOneBalls = [
      {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: 1,
        batter: 'Asha',
        bowler: 'Bina',
        runsOffBat: 1,
      },
      {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: 2,
        batter: 'Asha',
        bowler: 'Bina',
        runsOffBat: 4,
      },
      {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: 2,
        batter: 'Asha',
        bowler: 'Bina',
        extraRuns: 1,
        isLegal: false,
      },
      {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: 3,
        batter: 'Asha',
        bowler: 'Bina',
        runsOffBat: 6,
      },
      {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: 4,
        batter: 'Asha',
        bowler: 'Bina',
        isWicket: true,
        dismissedBatter: 'Asha',
        dismissalType: 'caught',
      },
      {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: 5,
        batter: 'Virat',
        bowler: 'Bina',
        runsOffBat: 2,
      },
      {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: 6,
        batter: 'Virat',
        bowler: 'Bina',
        runsOffBat: 1,
      },
      {
        cycle: 1,
        innings: 1,
        over: 1,
        ballInOver: 1,
        batter: 'Virat',
        bowler: 'Chahal',
        extraRuns: 2,
        isLegal: false,
      },
      {
        cycle: 1,
        innings: 1,
        over: 1,
        ballInOver: 1,
        batter: 'Virat',
        bowler: 'Chahal',
        runsOffBat: 1,
      },
    ];

    for (const payload of cycleOneBalls) {
      await request(app)
        .post('/api/matches/demo/balls')
        .set('authorization', `Bearer ${adminToken}`)
        .send(payload)
        .expect(201);
    }

    const expectedScore = {
      innings: 1,
      runs: 18,
      wickets: 1,
      legalBalls: 7,
      overs: '1.1',
      runRate: 15.43,
    };
    const expectedInnings = {
      ...expectedScore,
      batting: [
        {
          batter: 'Asha',
          runs: 11,
          ballsFaced: 4,
          fours: 1,
          sixes: 1,
          dismissed: true,
          dismissalType: 'caught',
        },
        {
          batter: 'Virat',
          runs: 4,
          ballsFaced: 3,
          fours: 0,
          sixes: 0,
          dismissed: false,
          dismissalType: null,
        },
      ],
      bowling: [
        {
          bowler: 'Bina',
          legalBalls: 6,
          overs: '1.0',
          runsConceded: 15,
          wickets: 1,
        },
        {
          bowler: 'Chahal',
          legalBalls: 1,
          overs: '0.1',
          runsConceded: 3,
          wickets: 0,
        },
      ],
    };

    const matchCycleOne = await request(app).get('/api/matches/demo?cycle=1').expect(200);
    expect(matchCycleOne.body).toEqual({
      match: demoMatch,
      cycle: 1,
      score: expectedScore,
    });

    const scorecardCycleOne = await request(app)
      .get('/api/matches/demo/scorecard?cycle=1')
      .expect(200);
    expect(scorecardCycleOne.body).toEqual({
      match: demoMatch,
      cycle: 1,
      innings: [expectedInnings],
    });

    await request(app)
      .post('/api/matches/demo/balls')
      .set('authorization', `Bearer ${adminToken}`)
      .send({
        cycle: 2,
        innings: 1,
        over: 0,
        ballInOver: 1,
        batter: 'Rohit',
        bowler: 'Bumrah',
        runsOffBat: 4,
      })
      .expect(201);

    const latestMatch = await request(app).get('/api/matches/demo').expect(200);
    expect(latestMatch.body).toEqual({
      match: demoMatch,
      cycle: 2,
      score: {
        innings: 1,
        runs: 4,
        wickets: 0,
        legalBalls: 1,
        overs: '0.1',
        runRate: 24,
      },
    });

    const latestScorecard = await request(app).get('/api/matches/demo/scorecard').expect(200);
    expect(latestScorecard.body).toEqual({
      match: demoMatch,
      cycle: 2,
      innings: [
        {
          innings: 1,
          runs: 4,
          wickets: 0,
          legalBalls: 1,
          overs: '0.1',
          runRate: 24,
          batting: [
            {
              batter: 'Rohit',
              runs: 4,
              ballsFaced: 1,
              fours: 1,
              sixes: 0,
              dismissed: false,
              dismissalType: null,
            },
          ],
          bowling: [
            {
              bowler: 'Bumrah',
              legalBalls: 1,
              overs: '0.1',
              runsConceded: 4,
              wickets: 0,
            },
          ],
        },
      ],
    });

    const emptyCycleScorecard = await request(app)
      .get('/api/matches/demo/scorecard?cycle=5')
      .expect(200);
    expect(emptyCycleScorecard.body).toEqual({
      match: demoMatch,
      cycle: 5,
      innings: [],
    });
  });

  it('assigns unique contiguous seq values under concurrent ingestion', async () => {
    const adminToken = await loginAs(app, DEMO_ADMIN_ACCOUNT);
    const payloads = Array.from({ length: 12 }, (_, index) => ({
      cycle: (index % 2) + 1,
      innings: (index % 2) + 1,
      over: index % 10,
      ballInOver: (index % 6) + 1,
      batter: `Batter ${index}`,
      bowler: `Bowler ${index}`,
      runsOffBat: index % 7,
    }));

    const responses = await Promise.all(
      payloads.map((payload) =>
        request(app)
          .post('/api/matches/demo/balls')
          .set('authorization', `Bearer ${adminToken}`)
          .send(payload),
      ),
    );

    for (const response of responses) {
      expect(response.status).toBe(201);
    }

    const seqs = responses
      .map((response) => response.body.ball.seq as number)
      .sort((left, right) => left - right);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(await countBalls()).toBe(12);

    const list = await request(app).get('/api/matches/demo/balls?limit=200').expect(200);
    expect((list.body.balls as Array<{ seq: number }>).map((ball) => ball.seq)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
  });
});
