import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { closeDatabase, db } from '../src/db/client.js';
import { balls, matches, overSettlements, predictions } from '../src/db/schema.js';
import {
  DEMO_ADMIN_ACCOUNT,
  DEMO_FAN_ACCOUNT,
  seedDemoMatch,
  seedDemoUsers,
} from '../src/db/seed.js';
import { createMatchesService } from '../src/modules/matches/matches.service.js';
import { bucketForRuns } from '../src/modules/predictions/predictions.scoring.js';
import { createSettlementService } from '../src/modules/predictions/settlement.service.js';
import { generateMatchScript } from '../src/modules/simulation/script.js';
import { resetDatabase } from './helpers/db.js';

const TEST_CORS_ORIGIN = 'http://localhost:5173';

const demoScriptMatch = {
  id: 'demo',
  homeTeam: 'India',
  awayTeam: 'Australia',
  oversPerInnings: 10,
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
): Promise<Session> {
  const response = await request(app)
    .post('/api/auth/login')
    .send({ email: account.email, password: account.password })
    .expect(200);
  return response.body as Session;
}

async function signupUser(
  app: ReturnType<typeof createTestApp>,
  input: { email: string; password: string; name: string },
): Promise<Session> {
  const response = await request(app).post('/api/auth/signup').send(input).expect(201);
  return response.body as Session;
}

function predict(
  app: ReturnType<typeof createTestApp>,
  token: string,
  body: object,
  matchId = 'demo',
) {
  return request(app)
    .post(`/api/matches/${matchId}/predictions`)
    .set('authorization', `Bearer ${token}`)
    .send(body);
}

async function ingestBall(
  app: ReturnType<typeof createTestApp>,
  adminToken: string,
  payload: Record<string, unknown>,
  matchId = 'demo',
) {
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
      ...payload,
    })
    .expect(201);
  return response.body.ball as { seq: number };
}

async function selectSettlementRows() {
  return db.select().from(overSettlements).orderBy(overSettlements.id);
}

async function selectPredictionRows() {
  return db.select().from(predictions);
}

describe('prediction scoring', () => {
  it('maps over run totals to buckets at the exact boundaries', () => {
    expect(bucketForRuns(0)).toBe('0-5');
    expect(bucketForRuns(5)).toBe('0-5');
    expect(bucketForRuns(6)).toBe('6-10');
    expect(bucketForRuns(10)).toBe('6-10');
    expect(bucketForRuns(11)).toBe('11+');
    expect(bucketForRuns(20)).toBe('11+');
  });
});

describe('predictions', () => {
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

  it('requires auth and rejects invalid prediction bodies and queries', async () => {
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);

    const noTokenPost = await request(app)
      .post('/api/matches/demo/predictions')
      .set('x-request-id', 'prediction-no-token')
      .send({ innings: 1, over: 0, bucket: '0-5' })
      .expect(401);
    expectErrorEnvelope(noTokenPost.body, 'prediction-no-token', 'UNAUTHORIZED', 'Unauthorized');

    const noTokenMe = await request(app)
      .get('/api/matches/demo/predictions/me')
      .set('x-request-id', 'prediction-me-no-token')
      .expect(401);
    expectErrorEnvelope(noTokenMe.body, 'prediction-me-no-token', 'UNAUTHORIZED', 'Unauthorized');

    const invalidBodies: object[] = [
      { innings: 1, over: 0, bucket: '0-5', userId: fan.user.id },
      { innings: 1, over: 0, bucket: '0-5', cycle: 1 },
      { innings: 1, over: 0, bucket: '7-10' },
      { innings: 0, over: 0, bucket: '0-5' },
      { innings: 3, over: 0, bucket: '0-5' },
      { innings: 1, over: -1, bucket: '0-5' },
      { innings: 1, over: '0', bucket: '0-5' },
      { innings: 1, over: 1.5, bucket: '0-5' },
      { innings: 1, over: 2147483648, bucket: '0-5' },
      { innings: 1, over: 0 },
    ];

    for (const body of invalidBodies) {
      const response = await predict(app, fan.token, body)
        .set('x-request-id', 'bad-prediction-body')
        .expect(400);
      expectErrorEnvelope(
        response.body,
        'bad-prediction-body',
        'INVALID_BODY',
        'Invalid request body',
      );
    }

    const invalidQueries: Array<{ path: string; auth: boolean }> = [
      { path: '/api/matches/demo/predictions/me?cycle=0', auth: true },
      { path: '/api/matches/demo/predictions/me?cycle=1&cycle=2', auth: true },
      { path: '/api/matches/demo/predictions/me?cycle=abc', auth: true },
      { path: '/api/matches/demo/predictions/me?unknown=1', auth: true },
      { path: '/api/matches/demo/leaderboard?cycle=0', auth: false },
      { path: '/api/matches/demo/leaderboard?cycle=2147483648', auth: false },
      { path: '/api/matches/demo/leaderboard?limit=0', auth: false },
      { path: '/api/matches/demo/leaderboard?limit=201', auth: false },
      { path: '/api/matches/demo/leaderboard?limit=abc', auth: false },
      { path: '/api/matches/demo/leaderboard?limit=1&limit=2', auth: false },
      { path: '/api/matches/demo/leaderboard?unknown=1', auth: false },
    ];

    for (const testCase of invalidQueries) {
      const pending = request(app).get(testCase.path).set('x-request-id', 'bad-prediction-query');
      if (testCase.auth) {
        pending.set('authorization', `Bearer ${fan.token}`);
      }
      const response = await pending.expect(400);
      expectErrorEnvelope(
        response.body,
        'bad-prediction-query',
        'INVALID_QUERY',
        'Invalid query parameters',
      );
    }

    expect(await selectPredictionRows()).toHaveLength(0);
  });

  it('returns MATCH_NOT_FOUND for unknown matches on all prediction endpoints', async () => {
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);

    const createResponse = await predict(
      app,
      fan.token,
      { innings: 1, over: 0, bucket: '0-5' },
      'nope',
    )
      .set('x-request-id', 'missing-prediction-match')
      .expect(404);
    expectErrorEnvelope(
      createResponse.body,
      'missing-prediction-match',
      'MATCH_NOT_FOUND',
      'Match not found',
    );

    const meResponse = await request(app)
      .get('/api/matches/nope/predictions/me')
      .set('authorization', `Bearer ${fan.token}`)
      .set('x-request-id', 'missing-prediction-me')
      .expect(404);
    expectErrorEnvelope(
      meResponse.body,
      'missing-prediction-me',
      'MATCH_NOT_FOUND',
      'Match not found',
    );

    const leaderboardResponse = await request(app)
      .get('/api/matches/nope/leaderboard')
      .set('x-request-id', 'missing-leaderboard')
      .expect(404);
    expectErrorEnvelope(
      leaderboardResponse.body,
      'missing-leaderboard',
      'MATCH_NOT_FOUND',
      'Match not found',
    );
  });

  it('creates a prediction with the exact public shape and persists the auth user id', async () => {
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);

    const response = await predict(app, fan.token, {
      innings: 1,
      over: 0,
      bucket: '0-5',
    }).expect(201);

    expect(response.body).toEqual({
      prediction: {
        id: expect.any(String),
        matchId: 'demo',
        cycle: 1,
        innings: 1,
        over: 0,
        bucket: '0-5',
        points: null,
        createdAt: expect.any(String),
      },
    });
    expect(Object.keys(response.body)).toEqual(['prediction']);
    expect(Object.keys(response.body.prediction).sort()).toEqual([
      'bucket',
      'createdAt',
      'cycle',
      'id',
      'innings',
      'matchId',
      'over',
      'points',
    ]);
    expect(Number.isNaN(Date.parse(response.body.prediction.createdAt as string))).toBe(false);
    expect(JSON.stringify(response.body)).not.toContain('passwordHash');
    expect(JSON.stringify(response.body)).not.toContain(fan.user.email);
    expect(JSON.stringify(response.body)).not.toContain(fan.token);

    const rows = await selectPredictionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: response.body.prediction.id,
      userId: fan.user.id,
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      over: 0,
      bucket: '0-5',
      points: null,
    });

    const me = await request(app)
      .get('/api/matches/demo/predictions/me')
      .set('authorization', `Bearer ${fan.token}`)
      .expect(200);
    expect(me.body).toEqual({
      matchId: 'demo',
      cycle: 1,
      predictions: [response.body.prediction],
    });
  });

  it('rejects duplicate predictions and allows another user to predict the same over', async () => {
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    await predict(app, fan.token, { innings: 1, over: 0, bucket: '0-5' }).expect(201);

    const duplicate = await predict(app, fan.token, {
      innings: 1,
      over: 0,
      bucket: '6-10',
    })
      .set('x-request-id', 'duplicate-prediction')
      .expect(409);
    expectErrorEnvelope(
      duplicate.body,
      'duplicate-prediction',
      'PREDICTION_EXISTS',
      'Prediction already submitted for this over',
    );
    expect(await selectPredictionRows()).toHaveLength(1);

    const secondUser = await predict(app, admin.token, {
      innings: 1,
      over: 0,
      bucket: '6-10',
    }).expect(201);
    expect(secondUser.body.prediction).toMatchObject({
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      over: 0,
      bucket: '6-10',
      points: null,
    });

    const rows = await selectPredictionRows();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.userId))).toEqual(new Set([fan.user.id, admin.user.id]));
  });

  it('enforces live status, innings window, over range, and per-over locks', async () => {
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    const wrongInnings = await predict(app, fan.token, {
      innings: 2,
      over: 0,
      bucket: '0-5',
    })
      .set('x-request-id', 'wrong-innings')
      .expect(400);
    expectErrorEnvelope(
      wrongInnings.body,
      'wrong-innings',
      'INVALID_PREDICTION',
      'Invalid prediction window',
    );

    const outOfRangeOver = await predict(app, fan.token, {
      innings: 1,
      over: 10,
      bucket: '0-5',
    })
      .set('x-request-id', 'over-out-of-range')
      .expect(400);
    expectErrorEnvelope(
      outOfRangeOver.body,
      'over-out-of-range',
      'INVALID_PREDICTION',
      'Invalid prediction window',
    );

    await ingestBall(app, admin.token, {
      innings: 1,
      over: 0,
      ballInOver: 1,
      runsOffBat: 1,
    });

    const locked = await predict(app, fan.token, {
      innings: 1,
      over: 0,
      bucket: '0-5',
    })
      .set('x-request-id', 'locked-over')
      .expect(409);
    expectErrorEnvelope(
      locked.body,
      'locked-over',
      'PREDICTION_LOCKED',
      'Predictions are locked for this over',
    );
    expect(await selectSettlementRows()).toHaveLength(0);

    await predict(app, fan.token, {
      innings: 1,
      over: 1,
      bucket: '6-10',
    }).expect(201);

    await db.update(matches).set({ status: 'completed' }).where(eq(matches.id, 'demo'));

    const closed = await predict(app, fan.token, {
      innings: 1,
      over: 2,
      bucket: '0-5',
    })
      .set('x-request-id', 'predictions-closed')
      .expect(409);
    expectErrorEnvelope(
      closed.body,
      'predictions-closed',
      'PREDICTION_CLOSED',
      'Predictions are closed',
    );
  });

  it('settles an over after six legal balls, includes illegal-delivery runs, and updates scores and leaderboard', async () => {
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    await predict(app, fan.token, { innings: 1, over: 0, bucket: '6-10' }).expect(201);
    await predict(app, admin.token, { innings: 1, over: 0, bucket: '0-5' }).expect(201);

    for (let ballInOver = 1; ballInOver <= 5; ballInOver += 1) {
      await ingestBall(app, admin.token, {
        innings: 1,
        over: 0,
        ballInOver,
        runsOffBat: 1,
      });
    }

    expect(await selectSettlementRows()).toHaveLength(0);
    expect((await selectPredictionRows()).map((row) => row.points)).toEqual([null, null]);

    await ingestBall(app, admin.token, {
      innings: 1,
      over: 0,
      ballInOver: 6,
      runsOffBat: 0,
      extraRuns: 2,
      isLegal: false,
    });

    expect(await selectSettlementRows()).toHaveLength(0);
    expect((await selectPredictionRows()).map((row) => row.points)).toEqual([null, null]);

    await ingestBall(app, admin.token, {
      innings: 1,
      over: 0,
      ballInOver: 6,
      runsOffBat: 0,
    });

    const settlements = await selectSettlementRows();
    expect(settlements).toHaveLength(1);
    expect(settlements[0]).toMatchObject({
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      over: 0,
      runs: 7,
      bucket: '6-10',
    });

    const predictionRows = await selectPredictionRows();
    expect(predictionRows).toHaveLength(2);
    expect(predictionRows.find((row) => row.userId === fan.user.id)?.points).toBe(10);
    expect(predictionRows.find((row) => row.userId === admin.user.id)?.points).toBe(0);

    const fanMe = await request(app)
      .get('/api/matches/demo/predictions/me')
      .set('authorization', `Bearer ${fan.token}`)
      .expect(200);
    expect(fanMe.body).toMatchObject({
      matchId: 'demo',
      cycle: 1,
      predictions: [{ innings: 1, over: 0, bucket: '6-10', points: 10 }],
    });

    const adminMe = await request(app)
      .get('/api/matches/demo/predictions/me')
      .set('authorization', `Bearer ${admin.token}`)
      .expect(200);
    expect(adminMe.body).toMatchObject({
      matchId: 'demo',
      cycle: 1,
      predictions: [{ innings: 1, over: 0, bucket: '0-5', points: 0 }],
    });

    const leaderboard = await request(app).get('/api/matches/demo/leaderboard').expect(200);
    expect(leaderboard.body).toEqual({
      matchId: 'demo',
      cycle: 1,
      leaderboard: [
        {
          rank: 1,
          userId: fan.user.id,
          name: fan.user.name,
          points: 10,
          predictions: 1,
          correct: 1,
        },
        {
          rank: 2,
          userId: admin.user.id,
          name: admin.user.name,
          points: 0,
          predictions: 1,
          correct: 0,
        },
      ],
    });
    expect(Object.keys(leaderboard.body).sort()).toEqual(['cycle', 'leaderboard', 'matchId']);
    for (const entry of leaderboard.body.leaderboard as Array<Record<string, unknown>>) {
      expect(Object.keys(entry).sort()).toEqual([
        'correct',
        'name',
        'points',
        'predictions',
        'rank',
        'userId',
      ]);
    }
    expect(JSON.stringify(leaderboard.body)).not.toContain('passwordHash');
    expect(JSON.stringify(leaderboard.body)).not.toContain('email');
    expect(JSON.stringify(leaderboard.body)).not.toContain(fan.user.email);
    expect(JSON.stringify(leaderboard.body)).not.toContain(admin.user.email);
  });

  it('settles exactly once under concurrent and repeated calls and is a no-op when nothing is complete', async () => {
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);
    const settlementService = createSettlementService(db);

    expect(await settlementService.settleCompletedOvers('demo')).toEqual({ settled: 0 });
    expect(await settlementService.settleCompletedOvers('missing-match')).toEqual({ settled: 0 });
    expect(await selectSettlementRows()).toHaveLength(0);

    await predict(app, fan.token, { innings: 1, over: 0, bucket: '6-10' }).expect(201);
    await predict(app, admin.token, { innings: 1, over: 0, bucket: '0-5' }).expect(201);

    const matchesService = createMatchesService(db);
    for (let ballInOver = 1; ballInOver <= 6; ballInOver += 1) {
      await matchesService.ingestBall('demo', {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver,
        batter: 'Asha',
        bowler: 'Bina',
        runsOffBat: 1,
        extraRuns: 0,
        isLegal: true,
        isWicket: false,
      });
    }

    const settledResults = await Promise.allSettled(
      Array.from({ length: 5 }, () => settlementService.settleCompletedOvers('demo')),
    );
    expect(settledResults.every((result) => result.status === 'fulfilled')).toBe(true);
    const settledCount = settledResults.reduce((total, result) => {
      if (result.status !== 'fulfilled') {
        return total;
      }
      return total + result.value.settled;
    }, 0);
    expect(settledCount).toBe(1);

    expect(await selectSettlementRows()).toHaveLength(1);
    const predictionRows = await selectPredictionRows();
    expect(predictionRows.find((row) => row.userId === fan.user.id)?.points).toBe(10);
    expect(predictionRows.find((row) => row.userId === admin.user.id)?.points).toBe(0);

    const leaderboardBefore = await request(app).get('/api/matches/demo/leaderboard').expect(200);
    expect(await settlementService.settleCompletedOvers('demo')).toEqual({ settled: 0 });
    const leaderboardAfter = await request(app).get('/api/matches/demo/leaderboard').expect(200);

    expect(await selectSettlementRows()).toHaveLength(1);
    const afterRows = await selectPredictionRows();
    expect(afterRows.find((row) => row.userId === fan.user.id)?.points).toBe(10);
    expect(afterRows.find((row) => row.userId === admin.user.id)?.points).toBe(0);
    expect(leaderboardAfter.body).toEqual(leaderboardBefore.body);
  });

  it('settles multiple overs, applies competition ranks, and respects the leaderboard limit', async () => {
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);
    const third = await signupUser(app, {
      email: 'third@example.com',
      password: 'ThirdPass123!',
      name: 'Third User',
    });

    await predict(app, fan.token, { innings: 1, over: 0, bucket: '6-10' }).expect(201);
    await predict(app, admin.token, { innings: 1, over: 0, bucket: '0-5' }).expect(201);
    await predict(app, third.token, { innings: 1, over: 0, bucket: '6-10' }).expect(201);
    await predict(app, admin.token, { innings: 1, over: 1, bucket: '0-5' }).expect(201);
    await predict(app, third.token, { innings: 1, over: 1, bucket: '0-5' }).expect(201);

    for (const over of [0, 1]) {
      for (let ballInOver = 1; ballInOver <= 6; ballInOver += 1) {
        await ingestBall(app, admin.token, {
          innings: 1,
          over,
          ballInOver,
          runsOffBat: 1,
        });
      }
    }

    const settlements = await selectSettlementRows();
    expect(settlements.map((row) => [row.over, row.runs, row.bucket])).toEqual([
      [0, 6, '6-10'],
      [1, 6, '6-10'],
    ]);

    const thirdMe = await request(app)
      .get('/api/matches/demo/predictions/me?cycle=1')
      .set('authorization', `Bearer ${third.token}`)
      .expect(200);
    expect(
      (thirdMe.body.predictions as Array<{ over: number; points: number | null }>).map(
        (prediction) => [prediction.over, prediction.points],
      ),
    ).toEqual([
      [0, 10],
      [1, 0],
    ]);

    const expectedLeaderboard = [
      {
        rank: 1,
        userId: fan.user.id,
        name: fan.user.name,
        points: 10,
        predictions: 1,
        correct: 1,
      },
      {
        rank: 1,
        userId: third.user.id,
        name: third.user.name,
        points: 10,
        predictions: 2,
        correct: 1,
      },
      {
        rank: 3,
        userId: admin.user.id,
        name: admin.user.name,
        points: 0,
        predictions: 2,
        correct: 0,
      },
    ];

    const fullLeaderboard = await request(app)
      .get('/api/matches/demo/leaderboard?cycle=1&limit=50')
      .expect(200);
    expect(fullLeaderboard.body).toEqual({
      matchId: 'demo',
      cycle: 1,
      leaderboard: expectedLeaderboard,
    });

    const limitedOne = await request(app).get('/api/matches/demo/leaderboard?limit=1').expect(200);
    expect(limitedOne.body.leaderboard).toEqual([expectedLeaderboard[0]]);

    const limitedTwo = await request(app).get('/api/matches/demo/leaderboard?limit=2').expect(200);
    expect(limitedTwo.body.leaderboard).toEqual([expectedLeaderboard[0], expectedLeaderboard[1]]);
  });

  it('settles every script over through the simulator path including the partial final over', async () => {
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);
    const script = generateMatchScript(demoScriptMatch);
    const firstOverBalls = script.filter(
      (ball) => ball.cycle === 1 && ball.innings === 1 && ball.over === 0,
    );
    const firstOverRuns = firstOverBalls.reduce(
      (total, ball) => total + ball.runsOffBat + ball.extraRuns,
      0,
    );
    const firstOverBucket = bucketForRuns(firstOverRuns);

    await predict(app, fan.token, {
      innings: 1,
      over: 0,
      bucket: firstOverBucket,
    }).expect(201);

    const simulation = await request(app)
      .post('/api/matches/demo/simulate')
      .set('authorization', `Bearer ${admin.token}`)
      .send({ count: 300 })
      .expect(200);

    expect(simulation.body.completed).toBe(true);
    expect(simulation.body.match).toMatchObject({ id: 'demo', status: 'completed' });
    expect(simulation.body.balls).toHaveLength(script.length);

    const storedBalls = await db.select().from(balls).where(eq(balls.matchId, 'demo'));
    expect(storedBalls).toHaveLength(script.length);

    const expectedGroups = new Map<
      string,
      { cycle: number; innings: number; over: number; runs: number }
    >();
    for (const ball of script) {
      const key = `${ball.cycle}:${ball.innings}:${ball.over}`;
      const existing = expectedGroups.get(key);
      if (existing) {
        existing.runs += ball.runsOffBat + ball.extraRuns;
      } else {
        expectedGroups.set(key, {
          cycle: ball.cycle,
          innings: ball.innings,
          over: ball.over,
          runs: ball.runsOffBat + ball.extraRuns,
        });
      }
    }

    const settlements = await selectSettlementRows();
    expect(settlements).toHaveLength(expectedGroups.size);
    for (const expected of expectedGroups.values()) {
      const settled = settlements.find(
        (row) =>
          row.cycle === expected.cycle &&
          row.innings === expected.innings &&
          row.over === expected.over,
      );
      expect(settled).toMatchObject({
        matchId: 'demo',
        runs: expected.runs,
        bucket: bucketForRuns(expected.runs),
      });
    }

    const overZeroSettlements = settlements.filter(
      (row) => row.cycle === 1 && row.innings === 1 && row.over === 0,
    );
    expect(overZeroSettlements).toHaveLength(1);
    expect(overZeroSettlements[0]).toMatchObject({
      runs: firstOverRuns,
      bucket: firstOverBucket,
    });

    const fanPredictions = await db
      .select()
      .from(predictions)
      .where(
        and(
          eq(predictions.userId, fan.user.id),
          eq(predictions.matchId, 'demo'),
          eq(predictions.cycle, 1),
          eq(predictions.innings, 1),
          eq(predictions.over, 0),
        ),
      );
    expect(fanPredictions).toHaveLength(1);
    expect(fanPredictions[0]?.points).toBe(10);

    const furtherSimulation = await request(app)
      .post('/api/matches/demo/simulate')
      .set('authorization', `Bearer ${admin.token}`)
      .send({ count: 1 })
      .set('x-request-id', 'simulate-after-settled-completion')
      .expect(409);
    expectErrorEnvelope(
      furtherSimulation.body,
      'simulate-after-settled-completion',
      'MATCH_COMPLETED',
      'Match is already completed',
    );

    const settlementService = createSettlementService(db);
    expect(await settlementService.settleCompletedOvers('demo')).toEqual({ settled: 0 });
    expect(await selectSettlementRows()).toHaveLength(expectedGroups.size);
  }, 30000);

  it('uses the latest cycle by default and respects explicit cycle reads and leaderboards', async () => {
    const fan = await loginAs(app, DEMO_FAN_ACCOUNT);
    const admin = await loginAs(app, DEMO_ADMIN_ACCOUNT);

    await predict(app, fan.token, { innings: 1, over: 0, bucket: '6-10' }).expect(201);
    await predict(app, admin.token, { innings: 1, over: 0, bucket: '0-5' }).expect(201);

    for (let ballInOver = 1; ballInOver <= 6; ballInOver += 1) {
      await ingestBall(app, admin.token, {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver,
        runsOffBat: 1,
      });
    }

    await ingestBall(app, admin.token, {
      cycle: 2,
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Rohit',
      bowler: 'Bumrah',
      runsOffBat: 4,
    });

    const cycleTwoFan = await predict(app, fan.token, {
      innings: 1,
      over: 1,
      bucket: '11+',
    }).expect(201);
    expect(cycleTwoFan.body.prediction).toMatchObject({ cycle: 2, points: null });
    const cycleTwoAdmin = await predict(app, admin.token, {
      innings: 1,
      over: 1,
      bucket: '0-5',
    }).expect(201);
    expect(cycleTwoAdmin.body.prediction).toMatchObject({ cycle: 2, points: null });

    const fanDefaultMe = await request(app)
      .get('/api/matches/demo/predictions/me')
      .set('authorization', `Bearer ${fan.token}`)
      .expect(200);
    expect(fanDefaultMe.body).toEqual({
      matchId: 'demo',
      cycle: 2,
      predictions: [cycleTwoFan.body.prediction],
    });

    const fanCycleOneMe = await request(app)
      .get('/api/matches/demo/predictions/me?cycle=1')
      .set('authorization', `Bearer ${fan.token}`)
      .expect(200);
    expect(fanCycleOneMe.body).toMatchObject({
      matchId: 'demo',
      cycle: 1,
      predictions: [{ cycle: 1, over: 0, bucket: '6-10', points: 10 }],
    });

    const defaultLeaderboard = await request(app).get('/api/matches/demo/leaderboard').expect(200);
    expect(defaultLeaderboard.body).toEqual({
      matchId: 'demo',
      cycle: 2,
      leaderboard: [
        {
          rank: 1,
          userId: admin.user.id,
          name: admin.user.name,
          points: 0,
          predictions: 1,
          correct: 0,
        },
        {
          rank: 1,
          userId: fan.user.id,
          name: fan.user.name,
          points: 0,
          predictions: 1,
          correct: 0,
        },
      ],
    });

    const cycleOneLeaderboard = await request(app)
      .get('/api/matches/demo/leaderboard?cycle=1')
      .expect(200);
    expect(cycleOneLeaderboard.body).toEqual({
      matchId: 'demo',
      cycle: 1,
      leaderboard: [
        {
          rank: 1,
          userId: fan.user.id,
          name: fan.user.name,
          points: 10,
          predictions: 1,
          correct: 1,
        },
        {
          rank: 2,
          userId: admin.user.id,
          name: admin.user.name,
          points: 0,
          predictions: 1,
          correct: 0,
        },
      ],
    });
  });
});
