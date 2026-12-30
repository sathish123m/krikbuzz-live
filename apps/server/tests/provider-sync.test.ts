import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { closeDatabase, db } from '../src/db/client.js';
import { balls, matches } from '../src/db/schema.js';
import {
  createOfficialScoreSync,
  inferOversPerInnings,
  type ProviderFixtureInput,
} from '../src/modules/live/provider-sync.js';
import {
  createMatchesService,
  MatchesServiceError,
} from '../src/modules/matches/matches.service.js';
import { buildDeterministicAnswer } from '../src/modules/analysis/ask.service.js';
import { buildMatchFactSheet } from '../src/modules/analysis/fact-sheet.js';
import type { SettlementService } from '../src/modules/predictions/settlement.service.js';
import { resetDatabase } from './helpers/db.js';

const fixtureInput: ProviderFixtureInput = {
  providerId: 501,
  id: 'cricbuzz-501',
  title: 'India Women vs South Africa Women',
  venue: 'Senwes Park, Potchefstroom',
  homeTeam: 'India Women',
  awayTeam: 'South Africa Women',
  homeProviderId: 97,
  awayProviderId: 260,
  competition: 'India Women tour of South Africa, 2026',
  statusLabel: 'South Africa Women need 38 runs in 46 balls',
  oversPerInnings: 20,
  currentInnings: 1,
  innings: [{ team: 'India Women', number: 1, runs: 8, wickets: 1, overs: 0.3 }],
  signature: 'sig-1',
};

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

describe('provider fixture and official score sync', () => {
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

  it('persists and updates official provider fixtures and completes missing provider matches', async () => {
    await db.insert(matches).values({
      id: 'club-live',
      title: 'Mumbai A vs Mumbai B',
      venue: 'Wankhede',
      homeTeam: 'Mumbai A',
      awayTeam: 'Mumbai B',
      oversPerInnings: 10,
      status: 'live',
    });
    const settlement = fakeSettlement();
    const sync = createOfficialScoreSync({ settlementService: settlement });

    await sync.sync([fixtureInput]);

    const [match] = await db.select().from(matches).where(eq(matches.id, 'cricbuzz-501'));
    expect(match).toMatchObject({
      id: 'cricbuzz-501',
      title: 'India Women vs South Africa Women',
      venue: 'Senwes Park, Potchefstroom',
      homeTeam: 'India Women',
      awayTeam: 'South Africa Women',
      oversPerInnings: 20,
      status: 'live',
      currentInnings: 1,
      source: 'provider',
      competition: 'India Women tour of South Africa, 2026',
      statusLabel: 'South Africa Women need 38 runs in 46 balls',
    });
    expect(match?.officialScore?.innings).toEqual([
      { team: 'India Women', number: 1, runs: 8, wickets: 1, overs: 0.3 },
    ]);
    expect(sync.status()).toMatchObject({
      lastFixtures: 1,
      lastBallsInserted: 0,
      totalBallsInserted: 0,
      lastError: null,
    });

    await sync.sync([
      {
        ...fixtureInput,
        currentInnings: 2,
        innings: [
          { team: 'India Women', number: 1, runs: 134, wickets: 7, overs: 20 },
          { team: 'South Africa Women', number: 2, runs: 97, wickets: 1, overs: 12.2 },
        ],
        signature: 'sig-2',
      },
    ]);
    const [updated] = await db.select().from(matches).where(eq(matches.id, 'cricbuzz-501'));
    expect(updated?.currentInnings).toBe(2);
    expect(updated?.officialScore?.innings).toEqual([
      { team: 'India Women', number: 1, runs: 134, wickets: 7, overs: 20 },
      { team: 'South Africa Women', number: 2, runs: 97, wickets: 1, overs: 12.2 },
    ]);

    await sync.sync([]);
    const [completed] = await db.select().from(matches).where(eq(matches.id, 'cricbuzz-501'));
    expect(completed?.status).toBe('completed');
    expect(completed?.statusLabel).toBe('Completed');
    expect(settlement.settled).toEqual(['cricbuzz-501']);
    const [club] = await db.select().from(matches).where(eq(matches.id, 'club-live'));
    expect(club?.status).toBe('live');
    expect(sync.status()).toMatchObject({ lastFixtures: 0, lastError: null });
    expect(await db.select().from(balls)).toHaveLength(0);
  });

  it('serves official innings totals in match, scorecard, fact sheet and Ask without deliveries', async () => {
    const sync = createOfficialScoreSync();
    const inningsFixture: ProviderFixtureInput = {
      ...fixtureInput,
      currentInnings: 2,
      innings: [
        { team: 'India Women', number: 1, runs: 176, wickets: 7, overs: 20 },
        { team: 'South Africa Women', number: 2, runs: 51, wickets: 2, overs: 5 },
      ],
    };
    await sync.sync([inningsFixture]);

    const service = createMatchesService(db);
    const snapshot = await service.getMatch('cricbuzz-501', {});
    expect(snapshot.score).toMatchObject({
      innings: 2,
      runs: 51,
      wickets: 2,
      overs: '5.0',
      runRate: 10.2,
    });
    const card = await service.getScorecard('cricbuzz-501', {});
    expect(card.innings.map((innings) => [innings.innings, innings.runs])).toEqual([
      [1, 176],
      [2, 51],
    ]);
    const sheet = await buildMatchFactSheet(db, 'cricbuzz-501');
    expect(sheet.score).toMatchObject({ innings: 2, runs: 51, wickets: 2 });
    expect(sheet.text).toContain('Data source: Cricbuzz live cricket score feed.');
    expect(sheet.text).toContain('Official current score: 51/2 in 5.0 overs');
    expect(sheet.text).toContain('Innings 1 score: 176/7 in 20.0 overs');
    expect(sheet.text).toContain('Ball-by-ball batting and bowling figures are not available');
    expect(buildDeterministicAnswer('What is the score?', sheet)).toContain(
      'South Africa Women 51/2 in 5.0 overs',
    );
    expect(buildDeterministicAnswer('Who is the top scorer?', sheet)).toContain(
      'Batting figures are not available',
    );
  });

  it('blocks predictions, local club scoring and completion on provider matches without deliveries', async () => {
    const sync = createOfficialScoreSync();
    await sync.sync([fixtureInput]);

    const app = createApp({ readinessProbe: async () => true });
    const signup = await request(app)
      .post('/api/auth/signup')
      .send({ email: 'provider-fan@example.com', password: 'CorrectHorse1!', name: 'Provider Fan' })
      .expect(201);

    await request(app)
      .post('/api/matches/cricbuzz-501/predictions')
      .set('authorization', `Bearer ${signup.body.token}`)
      .send({ innings: 1, over: 0, bucket: '0-5' })
      .set('x-request-id', 'provider-no-detail')
      .expect(409)
      .expect(({ body }) => {
        expect(body).toMatchObject({ code: 'PREDICTION_CLOSED' });
      });

    const service = createMatchesService(db);
    await expect(
      service.ingestBall('cricbuzz-501', {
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

    await expect(service.completeMatch('cricbuzz-501')).rejects.toMatchObject({
      status: 409,
      code: 'PROVIDER_MATCH',
    });
  });
});
