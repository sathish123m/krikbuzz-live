import { asc, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { closeDatabase, db } from '../src/db/client.js';
import { balls, matches } from '../src/db/schema.js';
import {
  createProviderSync,
  inferOversPerInnings,
  type ProviderFixtureInput,
} from '../src/modules/live/provider-sync.js';
import {
  createMatchesService,
  MatchesServiceError,
} from '../src/modules/matches/matches.service.js';
import { buildDeterministicAnswer } from '../src/modules/analysis/ask.service.js';
import { buildMatchFactSheet } from '../src/modules/analysis/fact-sheet.js';
import type { CommentaryService } from '../src/modules/analysis/commentary.service.js';
import type { SettlementService } from '../src/modules/predictions/settlement.service.js';
import { resetDatabase } from './helpers/db.js';

const TOKEN = 'test-provider-token';

const fixtureInput: ProviderFixtureInput = {
  providerId: 501,
  id: 'sportmonks-501',
  title: 'India vs Australia',
  venue: 'MCG',
  homeTeam: 'India',
  awayTeam: 'Australia',
  homeProviderId: 1,
  awayProviderId: 2,
  competition: 'International',
  statusLabel: '1st Innings',
  oversPerInnings: 20,
  currentInnings: 1,
  innings: [{ team: 'India', number: 1, runs: 8, wickets: 1, overs: 0.3 }],
  signature: 'sig-1',
};

function ball(overrides: Record<string, unknown> = {}) {
  return {
    id: 9001,
    fixture_id: 501,
    team_id: 1,
    ball: 0.1,
    scoreboard: 'S1',
    batsman_id: 10,
    bowler_id: 20,
    batsmanout_id: null,
    score_id: 47,
    batsman: { fullname: 'Alex Batter' },
    bowler: { fullname: 'Ben Bowler' },
    score: {
      id: 47,
      name: 'FOUR',
      runs: 4,
      four: true,
      six: false,
      bye: 0,
      leg_bye: 0,
      noball: 0,
      noball_runs: 0,
      is_wicket: false,
      ball: true,
      out: false,
    },
    ...overrides,
  };
}

function fixtureResponse(ballsList: unknown[]) {
  return new Response(JSON.stringify({ data: { id: 501, balls: ballsList } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function mockFetch(handler: (url: URL) => Response | Promise<Response>) {
  return vi.fn(async (input: string | URL | Request) => {
    const url =
      input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
    return handler(url);
  }) as unknown as typeof fetch;
}

function fakeCommentary(): CommentaryService & { calls: Array<{ seq: number; useAi?: boolean }> } {
  const calls: Array<{ seq: number; useAi?: boolean }> = [];
  return {
    calls,
    listCommentary: async () => ({ matchId: '', cycle: 1, entries: [] }),
    onBallCommitted: (_matchId, ballDto, options) => {
      calls.push({ seq: ballDto.seq, useAi: options?.useAi });
    },
    flush: async () => {},
  };
}

function fakeSettlement(): SettlementService & { settled: string[] } {
  const settled: string[] = [];
  return {
    settled,
    settleCompletedOvers: async (matchId) => {
      settled.push(matchId);
      return { settled: 0 };
    },
  };
}

describe('provider fixture and ball sync', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it('infers innings length from provider fixture type', () => {
    expect(inferOversPerInnings('T20')).toBe(20);
    expect(inferOversPerInnings('T20I')).toBe(20);
    expect(inferOversPerInnings('ODI')).toBe(50);
    expect(inferOversPerInnings('Test')).toBe(90);
    expect(inferOversPerInnings('T10')).toBe(10);
    expect(inferOversPerInnings(null)).toBe(20);
  });

  it('persists provider fixtures and deliveries, maps outcomes and is idempotent', async () => {
    let ballsList = [
      ball(),
      ball({
        id: 9002,
        ball: 0.2,
        score_id: 17,
        score: {
          id: 17,
          name: '1 Wide',
          runs: 1,
          four: false,
          six: false,
          bye: 0,
          leg_bye: 0,
          noball: 0,
          noball_runs: 0,
          is_wicket: false,
          ball: false,
          out: false,
        },
      }),
      ball({
        id: 9003,
        ball: 0.3,
        score_id: 54,
        batsmanout_id: 10,
        batsmanout: { fullname: 'Alex Batter' },
        score: {
          id: 54,
          name: 'Catch Out',
          runs: 0,
          four: false,
          six: false,
          bye: 0,
          leg_bye: 0,
          noball: 0,
          noball_runs: 0,
          is_wicket: true,
          ball: true,
          out: true,
        },
      }),
      ball({
        id: 9004,
        ball: 0.4,
        score_id: 8,
        score: {
          id: 8,
          name: '1 No Ball + 1 Run',
          runs: 2,
          four: false,
          six: false,
          bye: 0,
          leg_bye: 0,
          noball: 1,
          noball_runs: 1,
          is_wicket: false,
          ball: true,
          out: false,
        },
      }),
      ball({
        id: 9005,
        ball: 0.5,
        score_id: 4,
        score: {
          id: 4,
          name: '1 Leg Bye',
          runs: 0,
          four: false,
          six: false,
          bye: 0,
          leg_bye: 1,
          noball: 0,
          noball_runs: 0,
          is_wicket: false,
          ball: true,
          out: false,
        },
      }),
    ];

    const request = mockFetch((url) => {
      expect(url.pathname).toBe('/api/v2.0/fixtures/501');
      expect(url.searchParams.get('api_token')).toBe(TOKEN);
      expect(url.searchParams.get('include')).toBe('balls');
      return fixtureResponse(ballsList);
    });
    const commentary = fakeCommentary();
    const settlement = fakeSettlement();
    // A redis-like realtime hub stub is not needed for DB assertions; sync calls optional methods.
    const sync = createProviderSync({
      token: TOKEN,
      request,
      commentaryService: commentary,
      settlementService: settlement,
    });

    await sync.sync([fixtureInput]);

    const [match] = await db.select().from(matches).where(eq(matches.id, 'sportmonks-501'));
    expect(match).toMatchObject({
      id: 'sportmonks-501',
      title: 'India vs Australia',
      venue: 'MCG',
      homeTeam: 'India',
      awayTeam: 'Australia',
      oversPerInnings: 20,
      status: 'live',
      currentInnings: 1,
      source: 'provider',
      competition: 'International',
      statusLabel: '1st Innings',
      officialScore: expect.objectContaining({ innings: fixtureInput.innings }),
    });

    const stored = await db
      .select()
      .from(balls)
      .where(eq(balls.matchId, 'sportmonks-501'))
      .orderBy(asc(balls.seq));
    expect(stored).toHaveLength(5);
    expect(stored.map((row) => row.providerBallId)).toEqual([9001, 9002, 9003, 9004, 9005]);
    expect(stored.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(stored[0]).toMatchObject({
      over: 0,
      ballInOver: 1,
      batter: 'Alex Batter',
      bowler: 'Ben Bowler',
      runsOffBat: 4,
      extraRuns: 0,
      isLegal: true,
      isWicket: false,
    });
    expect(stored[1]).toMatchObject({
      over: 0,
      ballInOver: 2,
      runsOffBat: 0,
      extraRuns: 1,
      isLegal: false,
      isWicket: false,
    });
    expect(stored[2]).toMatchObject({
      runsOffBat: 0,
      extraRuns: 0,
      isLegal: true,
      isWicket: true,
      dismissedBatter: 'Alex Batter',
      dismissalType: 'Catch Out',
    });
    expect(stored[3]).toMatchObject({
      runsOffBat: 1,
      extraRuns: 1,
      isLegal: false,
    });
    expect(stored[4]).toMatchObject({
      runsOffBat: 0,
      extraRuns: 1,
      isLegal: true,
    });

    expect(commentary.calls).toEqual([
      { seq: 1, useAi: false },
      { seq: 2, useAi: false },
      { seq: 3, useAi: false },
      { seq: 4, useAi: false },
      { seq: 5, useAi: true },
    ]);
    expect(settlement.settled).toContain('sportmonks-501');

    const service = createMatchesService(db);
    const card = await service.getScorecard('sportmonks-501', {});
    expect(card.innings[0]).toMatchObject({
      innings: 1,
      runs: 8,
      wickets: 1,
      legalBalls: 3,
      overs: '0.3',
    });
    expect(card.innings[0]?.batting.some((line) => line.batter === 'Alex Batter')).toBe(true);

    await sync.sync([fixtureInput]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await db.select().from(balls)).toHaveLength(5);

    ballsList = [
      ...ballsList,
      ball({
        id: 9006,
        ball: 0.6,
        runs: 0,
        score: { ...ball().score, name: 'No Run', runs: 0, four: false, id: 82 },
      }),
    ];
    await sync.sync([{ ...fixtureInput, signature: 'sig-2' }]);
    expect(request).toHaveBeenCalledTimes(2);
    const afterUpdate = await db
      .select()
      .from(balls)
      .where(eq(balls.matchId, 'sportmonks-501'))
      .orderBy(asc(balls.seq));
    expect(afterUpdate).toHaveLength(6);
    expect(afterUpdate[5]?.seq).toBe(6);
    expect(afterUpdate[5]?.providerBallId).toBe(9006);

    await sync.sync([]);
    const [completed] = await db.select().from(matches).where(eq(matches.id, 'sportmonks-501'));
    expect(completed?.status).toBe('completed');
    expect(sync.status().totalBallsInserted).toBe(6);
    expect(sync.status().lastError).toBeNull();
  });

  it('resolves score definitions from /scores when a delivery only carries score_id', async () => {
    const request = mockFetch((url) => {
      if (url.pathname === '/api/v2.0/fixtures/501') {
        return fixtureResponse([
          ball({
            id: 9101,
            score_id: 53,
            score: undefined,
          }),
        ]);
      }
      if (url.pathname === '/api/v2.0/scores') {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 53,
                name: 'SIX',
                runs: 6,
                four: false,
                six: true,
                bye: 0,
                leg_bye: 0,
                noball: 0,
                noball_runs: 0,
                is_wicket: false,
                ball: true,
                out: false,
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected ${url.pathname}`);
    });
    const sync = createProviderSync({ token: TOKEN, request });

    await sync.sync([fixtureInput]);
    const stored = await db.select().from(balls);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ runsOffBat: 6, extraRuns: 0, isLegal: true });
  });

  it('keeps the match and official innings when ball fetch fails and reports a sanitized sync error', async () => {
    const request = mockFetch(() => new Response('forbidden', { status: 403 }));
    const sync = createProviderSync({ token: TOKEN, request });
    const inningsFixture: ProviderFixtureInput = {
      ...fixtureInput,
      currentInnings: 2,
      innings: [
        { team: 'India', number: 1, runs: 176, wickets: 7, overs: 20 },
        { team: 'Australia', number: 2, runs: 51, wickets: 2, overs: 5 },
      ],
    };

    await sync.sync([inningsFixture]);
    const [match] = await db.select().from(matches);
    expect(match?.id).toBe('sportmonks-501');
    expect(match?.status).toBe('live');
    expect(match?.officialScore?.innings).toEqual(inningsFixture.innings);
    expect(await db.select().from(balls)).toHaveLength(0);
    expect(sync.status().lastError).toBe('fixture_http_403');

    const service = createMatchesService(db);
    const snapshot = await service.getMatch('sportmonks-501', {});
    expect(snapshot.score).toMatchObject({
      innings: 2,
      runs: 51,
      wickets: 2,
      overs: '5.0',
      runRate: 10.2,
    });
    const card = await service.getScorecard('sportmonks-501', {});
    expect(card.innings.map((innings) => [innings.innings, innings.runs])).toEqual([
      [1, 176],
      [2, 51],
    ]);
    const sheet = await buildMatchFactSheet(db, 'sportmonks-501');
    expect(sheet.score).toMatchObject({ innings: 2, runs: 51, wickets: 2 });
    expect(sheet.text).toContain('Official current score: 51/2 in 5.0 overs');
    expect(sheet.text).toContain('Innings 1 score: 176/7 in 20.0 overs');
    expect(sheet.text).toContain('Ball-by-ball batting and bowling figures are not available');
    expect(buildDeterministicAnswer('What is the score?', sheet)).toContain(
      'Australia 51/2 in 5.0 overs',
    );
    expect(buildDeterministicAnswer('Who is the top scorer?', sheet)).toContain(
      'Batting figures are not available',
    );

    const requestOk = mockFetch(() => fixtureResponse([ball({ id: 9201 })]));
    const nextSync = createProviderSync({ token: TOKEN, request: requestOk });
    await nextSync.sync([inningsFixture]);
    expect(await db.select().from(balls)).toHaveLength(1);
  });

  it('allows provider predictions only after provider delivery detail is available', async () => {
    const sync = createProviderSync({
      token: TOKEN,
      request: mockFetch(() => fixtureResponse([])),
    });
    await sync.sync([fixtureInput]);

    const app = createApp({ readinessProbe: async () => true });
    const signup = await request(app)
      .post('/api/auth/signup')
      .send({ email: 'provider-fan@example.com', password: 'CorrectHorse1!', name: 'Provider Fan' })
      .expect(201);

    await request(app)
      .post('/api/matches/sportmonks-501/predictions')
      .set('authorization', `Bearer ${signup.body.token}`)
      .send({ innings: 1, over: 0, bucket: '0-5' })
      .set('x-request-id', 'provider-no-detail')
      .expect(409)
      .expect(({ body }) => {
        expect(body).toMatchObject({ code: 'PREDICTION_CLOSED' });
      });
  });

  it('blocks local club scoring and completion on provider matches', async () => {
    const request = mockFetch(() => fixtureResponse([ball()]));
    const sync = createProviderSync({ token: TOKEN, request });
    await sync.sync([fixtureInput]);

    const service = createMatchesService(db);
    await expect(
      service.ingestBall('sportmonks-501', {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: 1,
        batter: 'X',
        bowler: 'Y',
        runsOffBat: 1,
        extraRuns: 0,
        isLegal: true,
        isWicket: false,
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'PROVIDER_MATCH',
    } satisfies Partial<MatchesServiceError>);

    await expect(service.completeMatch('sportmonks-501')).rejects.toMatchObject({
      status: 409,
      code: 'PROVIDER_MATCH',
    });
  });
});
