import { count } from 'drizzle-orm';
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
import { ingestBallSchema } from '../src/modules/matches/matches.schema.js';
import { buildCycleScorecard } from '../src/modules/matches/scorecard.js';
import { generateMatchScript } from '../src/modules/simulation/script.js';
import { resetDatabase } from './helpers/db.js';

const TEST_CORS_ORIGIN = 'http://localhost:5173';
const demoScriptMatch = {
  id: 'demo',
  homeTeam: 'India',
  awayTeam: 'Australia',
  oversPerInnings: 10,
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

async function countStoredBalls(): Promise<number> {
  const rows = await db.select({ value: count() }).from(balls);
  return rows[0]?.value ?? 0;
}

describe('simulator script', () => {
  it('is deterministic for the same match input', () => {
    const first = generateMatchScript(demoScriptMatch);
    const second = generateMatchScript({ ...demoScriptMatch });
    const different = generateMatchScript({ ...demoScriptMatch, id: 'demo-2' });

    expect(first).toEqual(second);
    expect(JSON.stringify(first)).not.toBe(JSON.stringify(different));
  });

  it('produces a compact demo script with both innings and valid ingest shapes', () => {
    const script = generateMatchScript(demoScriptMatch);

    expect(script.length).toBeGreaterThan(0);
    expect(script.length).toBeLessThanOrEqual(300);
    expect(script.some((ball) => ball.innings === 1)).toBe(true);
    expect(script.some((ball) => ball.innings === 2)).toBe(true);

    for (const ball of script) {
      expect(ball.cycle).toBe(1);
      expect(ingestBallSchema.safeParse(ball).success).toBe(true);
    }
  });

  it('advances legal deliveries, repeats ballInOver on illegal deliveries, and respects innings limits', () => {
    const script = generateMatchScript(demoScriptMatch);

    for (const innings of [1, 2]) {
      const inningsBalls = script.filter((ball) => ball.innings === innings);
      let legalBalls = 0;

      for (const ball of inningsBalls) {
        expect(ball.over).toBe(Math.floor(legalBalls / 6));
        expect(ball.ballInOver).toBe((legalBalls % 6) + 1);
        expect(ball.over).toBeLessThan(demoScriptMatch.oversPerInnings);
        expect(ball.ballInOver).toBeGreaterThanOrEqual(1);
        expect(ball.ballInOver).toBeLessThanOrEqual(6);

        if (ball.isLegal) {
          expect(ball.extraRuns).toBe(0);
          legalBalls += 1;
        } else {
          expect(legalBalls).toBeLessThan(demoScriptMatch.oversPerInnings * 6);
          expect(ball.runsOffBat).toBe(0);
          expect(ball.extraRuns).toBeGreaterThanOrEqual(1);
          expect(ball.extraRuns).toBeLessThanOrEqual(2);
        }
      }

      expect(legalBalls).toBeLessThanOrEqual(demoScriptMatch.oversPerInnings * 6);
    }
  });

  it('keeps wicket fields consistent and caps wickets at 10 per innings', () => {
    const script = generateMatchScript(demoScriptMatch);

    for (const innings of [1, 2]) {
      const inningsBalls = script.filter((ball) => ball.innings === innings);
      const inningsBatters = new Set(inningsBalls.map((ball) => ball.batter));
      const wickets = inningsBalls.filter((ball) => ball.isWicket);

      expect(wickets.length).toBeLessThanOrEqual(10);

      for (const ball of inningsBalls) {
        expect(ball.batter.length).toBeGreaterThan(0);
        expect(ball.bowler.length).toBeGreaterThan(0);

        if (ball.isWicket) {
          expect(ball.dismissedBatter).toBeTruthy();
          expect(inningsBatters.has(ball.dismissedBatter ?? '')).toBe(true);
          expect(ball.dismissalType).toBeTruthy();
        } else {
          expect(ball.dismissedBatter).toBeUndefined();
          expect(ball.dismissalType).toBeUndefined();
        }
      }
    }
  });

  it('stops innings 2 immediately once the chase target is reached', () => {
    const script = generateMatchScript(demoScriptMatch);
    const inningsOne = script.filter((ball) => ball.innings === 1);
    const inningsTwo = script.filter((ball) => ball.innings === 2);
    const firstInningsRuns = inningsOne.reduce(
      (total, ball) => total + ball.runsOffBat + ball.extraRuns,
      0,
    );
    const target = firstInningsRuns + 1;

    let cumulative = 0;
    for (let index = 0; index < inningsTwo.length; index += 1) {
      const ball = inningsTwo[index];
      if (!ball) {
        continue;
      }
      cumulative += ball.runsOffBat + ball.extraRuns;

      if (index < inningsTwo.length - 1) {
        expect(cumulative).toBeLessThan(target);
      }
    }

    if (cumulative >= target) {
      const lastBall = inningsTwo[inningsTwo.length - 1];
      expect(lastBall).toBeDefined();
      const lastRuns = (lastBall?.runsOffBat ?? 0) + (lastBall?.extraRuns ?? 0);
      expect(cumulative - lastRuns).toBeLessThan(target);
    } else {
      const legalBalls = inningsTwo.filter((ball) => ball.isLegal).length;
      const wickets = inningsTwo.filter((ball) => ball.isWicket).length;
      expect(wickets === 10 || legalBalls === demoScriptMatch.oversPerInnings * 6).toBe(true);
    }
  });

  it('uses deterministic fallback batter and bowler names for unknown teams', () => {
    const script = generateMatchScript({
      id: 'fallback-match',
      homeTeam: 'Mumbai',
      awayTeam: 'Chennai',
      oversPerInnings: 2,
    });

    expect(script.length).toBeGreaterThan(0);
    expect(
      script.some((ball) => ball.innings === 1 && ball.batter.startsWith('Mumbai Batter ')),
    ).toBe(true);
    expect(
      script.some((ball) => ball.innings === 1 && ball.bowler.startsWith('Chennai Bowler ')),
    ).toBe(true);
    expect(
      script.some((ball) => ball.innings === 2 && ball.batter.startsWith('Chennai Batter ')),
    ).toBe(true);
    expect(
      script.some((ball) => ball.innings === 2 && ball.bowler.startsWith('Mumbai Bowler ')),
    ).toBe(true);
  });
});

describe('simulator API', () => {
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

  it('requires admin auth for simulate', async () => {
    const fanToken = await loginAs(app, DEMO_FAN_ACCOUNT);

    const noToken = await request(app)
      .post('/api/matches/demo/simulate')
      .set('x-request-id', 'simulate-no-token')
      .send({ count: 1 })
      .expect(401);
    expectErrorEnvelope(noToken.body, 'simulate-no-token', 'UNAUTHORIZED', 'Unauthorized');

    const fan = await request(app)
      .post('/api/matches/demo/simulate')
      .set('authorization', `Bearer ${fanToken}`)
      .set('x-request-id', 'simulate-fan')
      .send({ count: 1 })
      .expect(403);
    expectErrorEnvelope(fan.body, 'simulate-fan', 'FORBIDDEN', 'Forbidden');
    expect(await countStoredBalls()).toBe(0);
  });

  it('rejects invalid simulate bodies without ingesting balls', async () => {
    const adminToken = await loginAs(app, DEMO_ADMIN_ACCOUNT);
    const invalidBodies: object[] = [
      [],
      { count: 0 },
      { count: 301 },
      { count: 1.5 },
      { count: '1' },
      { count: true },
      { extra: true },
      { count: 1, extra: true },
    ];

    for (const body of invalidBodies) {
      const response = await request(app)
        .post('/api/matches/demo/simulate')
        .set('authorization', `Bearer ${adminToken}`)
        .set('x-request-id', 'bad-simulate')
        .send(body)
        .expect(400);
      expectErrorEnvelope(response.body, 'bad-simulate', 'INVALID_BODY', 'Invalid request body');
    }

    for (const rawBody of ['null', '"hello"', '1', 'true']) {
      const response = await request(app)
        .post('/api/matches/demo/simulate')
        .set('authorization', `Bearer ${adminToken}`)
        .set('x-request-id', 'bad-simulate-primitive')
        .set('content-type', 'application/json')
        .send(rawBody)
        .expect(400);
      expectErrorEnvelope(
        response.body,
        'bad-simulate-primitive',
        'INVALID_BODY',
        'Invalid request body',
      );
    }

    expect(await countStoredBalls()).toBe(0);
  });

  it('returns MATCH_NOT_FOUND for unknown matches', async () => {
    const adminToken = await loginAs(app, DEMO_ADMIN_ACCOUNT);
    const response = await request(app)
      .post('/api/matches/nope/simulate')
      .set('authorization', `Bearer ${adminToken}`)
      .set('x-request-id', 'simulate-missing-match')
      .send({ count: 1 })
      .expect(404);

    expectErrorEnvelope(
      response.body,
      'simulate-missing-match',
      'MATCH_NOT_FOUND',
      'Match not found',
    );
  });

  it('ingests one ball per call, defaults omitted bodies to count 1, and increments seq', async () => {
    const adminToken = await loginAs(app, DEMO_ADMIN_ACCOUNT);
    const first = await request(app)
      .post('/api/matches/demo/simulate')
      .set('authorization', `Bearer ${adminToken}`)
      .send({ count: 1 })
      .expect(200);

    expect(Object.keys(first.body).sort()).toEqual(['balls', 'completed', 'match']);
    expect(first.body.completed).toBe(false);
    expect(first.body.match).toMatchObject({
      id: 'demo',
      status: 'live',
      currentInnings: 1,
    });
    expect(first.body.balls).toHaveLength(1);
    expect(first.body.balls[0]).toMatchObject({ seq: 1, cycle: 1, innings: 1 });

    const second = await request(app)
      .post('/api/matches/demo/simulate')
      .set('authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(second.body.completed).toBe(false);
    expect(second.body.balls).toHaveLength(1);
    expect(second.body.balls[0]).toMatchObject({ seq: 2, cycle: 1, innings: 1 });
    expect(await countStoredBalls()).toBe(2);
  });

  it('completes the script within one large count, returns 409 afterwards, and matches the scorecard', async () => {
    const adminToken = await loginAs(app, DEMO_ADMIN_ACCOUNT);
    const expectedScript = generateMatchScript(demoScriptMatch);
    const simulate = () =>
      request(app)
        .post('/api/matches/demo/simulate')
        .set('authorization', `Bearer ${adminToken}`)
        .send({ count: 300 });
    const concurrent = await Promise.all([simulate(), simulate()]);
    expect(concurrent.map((result) => result.status).sort()).toEqual([200, 409]);
    const response = concurrent.find((result) => result.status === 200)!;

    expect(response.body.completed).toBe(true);
    expect(response.body.match.status).toBe('completed');
    expect(response.body.balls).toHaveLength(expectedScript.length);
    expect((response.body.balls as Array<{ seq: number }>).map((ball) => ball.seq)).toEqual(
      Array.from({ length: expectedScript.length }, (_, index) => index + 1),
    );
    expect(await countStoredBalls()).toBe(expectedScript.length);
    const manual = await request(app)
      .post('/api/matches/demo/balls')
      .set('authorization', `Bearer ${adminToken}`)
      .send(expectedScript[0])
      .expect(409);
    expect(manual.body.code).toBe('MATCH_COMPLETED');
    expect(await countStoredBalls()).toBe(expectedScript.length);

    const further = await request(app)
      .post('/api/matches/demo/simulate')
      .set('authorization', `Bearer ${adminToken}`)
      .set('x-request-id', 'already-completed')
      .send({ count: 1 })
      .expect(409);
    expectErrorEnvelope(
      further.body,
      'already-completed',
      'MATCH_COMPLETED',
      'Match is already completed',
    );

    const lastScriptBall = expectedScript[expectedScript.length - 1];
    const expectedCurrentInnings = lastScriptBall?.innings ?? 1;
    const expected = buildCycleScorecard(
      { currentInnings: expectedCurrentInnings },
      expectedScript.map((ball, index) => ({
        seq: index + 1,
        innings: ball.innings,
        batter: ball.batter,
        bowler: ball.bowler,
        runsOffBat: ball.runsOffBat,
        extraRuns: ball.extraRuns,
        isLegal: ball.isLegal,
        isWicket: ball.isWicket,
        dismissedBatter: ball.dismissedBatter ?? null,
        dismissalType: ball.dismissalType ?? null,
      })),
    );

    const scorecard = await request(app).get('/api/matches/demo/scorecard?cycle=1').expect(200);
    expect(scorecard.body.innings).toEqual(expected.innings);
    expect(scorecard.body.match).toMatchObject({
      status: 'completed',
      currentInnings: expectedCurrentInnings,
    });

    const matchResponse = await request(app).get('/api/matches/demo').expect(200);
    expect(matchResponse.body.score).toEqual(expected.score);

    const storedMatch = await db.select().from(matches);
    expect(storedMatch).toHaveLength(1);
    expect(storedMatch[0]).toMatchObject({ id: 'demo', status: 'completed' });
  });
});
