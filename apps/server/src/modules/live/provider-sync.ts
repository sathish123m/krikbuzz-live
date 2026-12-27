import { and, eq, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db, type Database } from '../../db/client.js';
import {
  balls,
  matches,
  type OfficialInnings,
  type OfficialScoreSnapshot,
} from '../../db/schema.js';
import type { RealtimeHub } from '../../realtime/hub.js';
import type { CommentaryService } from '../analysis/commentary.service.js';
import { ballSelection, toBallDto, type BallDto } from '../matches/matches.service.js';
import type { SettlementService } from '../predictions/settlement.service.js';

export interface ProviderFixtureInput {
  providerId: number;
  id: string;
  title: string;
  venue: string;
  homeTeam: string;
  awayTeam: string;
  homeProviderId: number;
  awayProviderId: number;
  competition: string;
  statusLabel: string;
  oversPerInnings: number;
  currentInnings: number;
  innings: OfficialInnings[];
  signature: string;
}

export interface ProviderSyncStatus {
  lastSyncAt: string | null;
  lastBallSyncAt: string | null;
  lastError: string | null;
  lastFixtures: number;
  lastBallsInserted: number;
  totalBallsInserted: number;
}

export interface ProviderSync {
  sync(fixtures: ProviderFixtureInput[]): Promise<void>;
  status(): ProviderSyncStatus;
}

export interface ProviderSyncOptions {
  token: string;
  database?: Database;
  request?: typeof fetch;
  realtimeHub?: RealtimeHub;
  commentaryService?: CommentaryService;
  settlementService?: SettlementService;
}

const flagSchema = z
  .union([z.boolean(), z.literal(0), z.literal(1)])
  .nullish()
  .transform((value) => value === true || value === 1);

const playerSchema = z
  .object({
    fullname: z.string().trim().min(1).nullish(),
    firstname: z.string().trim().min(1).nullish(),
    lastname: z.string().trim().min(1).nullish(),
    name: z.string().trim().min(1).nullish(),
  })
  .nullish();

const scoreSchema = z
  .object({
    id: z.number().int().optional(),
    name: z.string().trim().min(1).nullish(),
    runs: z.coerce.number().int().nonnegative().default(0),
    four: flagSchema,
    six: flagSchema,
    bye: z.coerce.number().int().nonnegative().default(0),
    leg_bye: z.coerce.number().int().nonnegative().default(0),
    noball: z.coerce.number().int().nonnegative().default(0),
    noball_runs: z.coerce.number().int().nonnegative().default(0),
    is_wicket: flagSchema,
    ball: flagSchema,
    out: flagSchema,
  })
  .nullish();

const providerBallSchema = z.object({
  id: z.number().int(),
  fixture_id: z.number().int().nullish(),
  team_id: z.number().int().nullish(),
  ball: z.coerce.number().finite().nonnegative(),
  scoreboard: z.string().trim().nullish(),
  batsman_id: z.number().int().nullish(),
  bowler_id: z.number().int().nullish(),
  batsmanout_id: z.number().int().nullish(),
  score_id: z.number().int().nullish(),
  batsman: playerSchema,
  bowler: playerSchema,
  batsmanout: playerSchema,
  score: scoreSchema,
  team: z.object({ name: z.string().trim().min(1).nullish() }).nullish(),
  updated_at: z.string().nullish(),
});

type ProviderScore = z.infer<typeof scoreSchema> & object;
type ProviderBallRaw = z.infer<typeof providerBallSchema>;

const providerBallIdOnlySchema = z.object({ id: z.number().int() }).passthrough();

const fixtureBallsResponseSchema = z.object({
  data: z.object({
    id: z.number().int(),
    balls: z
      .array(z.union([providerBallSchema, providerBallIdOnlySchema, z.number().int()]))
      .nullish(),
  }),
});

type ProviderBallResponseItem = z.infer<typeof fixtureBallsResponseSchema>['data']['balls'];

function isFullProviderBall(
  item: NonNullable<ProviderBallResponseItem>[number],
): item is ProviderBallRaw {
  return typeof item === 'object' && item !== null && 'ball' in item;
}

const scoresResponseSchema = z.object({
  data: z.array(scoreSchema),
});

interface MappedProviderBall {
  providerBallId: number;
  innings: number;
  over: number;
  ballInOver: number;
  batter: string;
  bowler: string;
  runsOffBat: number;
  extraRuns: number;
  isLegal: boolean;
  isWicket: boolean;
  dismissedBatter: string | null;
  dismissalType: string | null;
}

class ProviderSyncError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'ProviderSyncError';
  }
}

const SCORES_CACHE_MS = 6 * 60 * 60 * 1000;

function playerName(player: ReturnType<typeof playerSchema.parse>, fallback: string): string {
  if (!player) return fallback;
  if (player.fullname) return player.fullname.slice(0, 80);
  const joined = [player.firstname, player.lastname].filter(Boolean).join(' ').trim();
  if (joined) return joined.slice(0, 80);
  if (player.name) return player.name.slice(0, 80);
  return fallback;
}

function inningsFromBall(
  raw: ProviderBallRaw,
  homeProviderId: number,
  awayProviderId: number,
): number {
  const matched = /(\d+)/.exec(raw.scoreboard ?? '');
  if (matched) {
    const value = Number(matched[1]);
    if (Number.isInteger(value) && value >= 1 && value <= 9) return value;
  }
  if (raw.team_id === awayProviderId && awayProviderId !== homeProviderId) return 2;
  return 1;
}

function parseNameRuns(name: string): number | null {
  const numbers = [...name.matchAll(/\d+/g)].map((match) => Number(match[0]));
  if (numbers.length === 0) return null;
  const total = numbers.reduce((sum, value) => sum + value, 0);
  return Number.isSafeInteger(total) ? total : null;
}

function mapProviderBall(
  raw: ProviderBallRaw,
  score: NonNullable<ProviderScore> | undefined,
  homeProviderId: number,
  awayProviderId: number,
): MappedProviderBall | null {
  if (!score) return null;

  const name = score.name ?? 'Delivery';
  const isWide = /wide/i.test(name);
  const isNoBall = (score.noball ?? 0) > 0 || /no\s*ball|\bnb\b/i.test(name);
  const isWicket = score.is_wicket === true && score.out !== false;
  // Sportmonks stores byes/leg-byes separately and some compound outcomes count
  // the same runs in both the name and the extra columns. Prefer the delivery
  // name total when it is coherent, otherwise use the extra columns.
  const additiveTotal = score.runs + score.bye + score.leg_bye;
  const namedTotal = parseNameRuns(name);
  const totalRuns = Math.max(
    0,
    namedTotal !== null && namedTotal >= score.runs && namedTotal < additiveTotal
      ? namedTotal
      : additiveTotal,
  );
  const nonDelivery = score.ball === false && !isWide && !isWicket && totalRuns === 0;

  if (nonDelivery) return null;

  const batRuns = isWide
    ? 0
    : Math.max(0, totalRuns - score.bye - score.leg_bye - score.noball_runs);
  const extraRuns = Math.max(0, totalRuns - batRuns);

  const over = Math.floor(raw.ball + 1e-6);
  let ballInOver = Math.round((raw.ball - over) * 10);
  if (ballInOver < 1) ballInOver = 1;
  if (ballInOver > 15) ballInOver = 15;

  const batter = playerName(raw.batsman, 'Batter');
  const bowler = playerName(raw.bowler, 'Bowler');

  return {
    providerBallId: raw.id,
    innings: inningsFromBall(raw, homeProviderId, awayProviderId),
    over,
    ballInOver,
    batter,
    bowler,
    runsOffBat: batRuns,
    extraRuns,
    isLegal: score.ball !== false && !isNoBall && !isWide,
    isWicket,
    dismissedBatter: isWicket
      ? playerName(raw.batsmanout, playerName(raw.batsman, 'Batter')).slice(0, 80)
      : null,
    dismissalType: isWicket ? name.slice(0, 32) : null,
  };
}

export function inferOversPerInnings(type: string | null | undefined): number {
  const normalised = (type ?? '').toUpperCase();
  if (normalised.includes('TEST')) return 90;
  if (normalised.includes('T10')) return 10;
  if (normalised.includes('T20') || normalised.includes('TWENTY')) return 20;
  if (
    normalised.includes('ODI') ||
    normalised.includes('ONE DAY') ||
    normalised.includes('LIST A') ||
    normalised.includes('50 OVER')
  ) {
    return 50;
  }
  if (normalised.includes('THE HUNDRED')) return 20;
  return 20;
}

export function createProviderSync(options: ProviderSyncOptions): ProviderSync {
  const database = options.database ?? db;
  const request = options.request ?? fetch;
  const token = options.token;
  const status: ProviderSyncStatus = {
    lastSyncAt: null,
    lastBallSyncAt: null,
    lastError: null,
    lastFixtures: 0,
    lastBallsInserted: 0,
    totalBallsInserted: 0,
  };
  const syncedBallSignatures = new Map<number, string>();
  let scoreCache: Map<number, NonNullable<ProviderScore>> | null = null;
  let scoreCacheAt = 0;

  async function fetchFixtureBalls(providerId: number): Promise<ProviderBallRaw[]> {
    async function requestBalls(include: string): Promise<Response> {
      const url = new URL(`https://cricket.sportmonks.com/api/v2.0/fixtures/${providerId}`);
      url.searchParams.set('api_token', token);
      url.searchParams.set('include', include);
      return request(url, { signal: AbortSignal.timeout(10000), redirect: 'error' });
    }

    let response = await requestBalls('balls');
    if (!response.ok) {
      throw new ProviderSyncError(`fixture_http_${response.status}`);
    }
    let parsed = fixtureBallsResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      throw new ProviderSyncError('fixture_payload_invalid');
    }

    let rawBalls: NonNullable<ProviderBallResponseItem> = parsed.data.data.balls ?? [];
    if (rawBalls.some((item) => !isFullProviderBall(item))) {
      response = await requestBalls(
        'balls.batsman,balls.bowler,balls.batsmanout,balls.score,balls.team',
      );
      if (!response.ok) {
        throw new ProviderSyncError(`fixture_nested_http_${response.status}`);
      }
      parsed = fixtureBallsResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new ProviderSyncError('fixture_payload_invalid');
      }
      rawBalls = parsed.data.data.balls ?? [];
      if (rawBalls.some((item) => !isFullProviderBall(item))) {
        throw new ProviderSyncError('balls_ids_only');
      }
    }

    return rawBalls as ProviderBallRaw[];
  }

  async function loadScores(): Promise<Map<number, NonNullable<ProviderScore>>> {
    if (scoreCache && Date.now() - scoreCacheAt < SCORES_CACHE_MS) {
      return scoreCache;
    }
    const url = new URL('https://cricket.sportmonks.com/api/v2.0/scores');
    url.searchParams.set('api_token', token);
    const response = await request(url, { signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!response.ok) {
      throw new ProviderSyncError(`scores_http_${response.status}`);
    }
    const parsed = scoresResponseSchema.parse(await response.json());
    const map = new Map<number, NonNullable<ProviderScore>>();
    for (const score of parsed.data) {
      if (score && score.id !== undefined) map.set(score.id, score);
    }
    scoreCache = map;
    scoreCacheAt = Date.now();
    return map;
  }

  async function resolveBalls(
    rawBalls: ProviderBallRaw[],
    fixture: ProviderFixtureInput,
  ): Promise<MappedProviderBall[]> {
    const needsScores = rawBalls.some((ball) => !ball.score && ball.score_id !== undefined);
    const scoreMap = needsScores ? await loadScores() : undefined;
    const unique = new Map<number, MappedProviderBall>();

    for (const raw of rawBalls) {
      const score =
        raw.score ??
        (raw.score_id !== undefined && raw.score_id !== null
          ? (scoreMap?.get(raw.score_id) as ProviderScore | undefined)
          : undefined);
      const mapped = mapProviderBall(
        raw,
        score ?? undefined,
        fixture.homeProviderId,
        fixture.awayProviderId,
      );
      if (mapped) unique.set(mapped.providerBallId, mapped);
    }

    return [...unique.values()].sort(
      (left, right) =>
        left.innings - right.innings ||
        left.over - right.over ||
        left.ballInOver - right.ballInOver ||
        left.providerBallId - right.providerBallId,
    );
  }

  async function insertBalls(
    fixture: ProviderFixtureInput,
    mappedBalls: MappedProviderBall[],
  ): Promise<BallDto[]> {
    if (mappedBalls.length === 0) return [];

    return database.transaction(async (tx) => {
      const [locked] = await tx
        .select({ id: matches.id })
        .from(matches)
        .where(eq(matches.id, fixture.id))
        .for('update');
      if (!locked) return [];

      const existing = await tx
        .select({ providerBallId: balls.providerBallId })
        .from(balls)
        .where(eq(balls.matchId, fixture.id));
      const existingIds = new Set(
        existing
          .map((row) => row.providerBallId)
          .filter((value): value is number => value !== null),
      );

      const [maxSeqRow] = await tx
        .select({ maxSeq: sql<number>`COALESCE(MAX(${balls.seq}), 0)::int` })
        .from(balls)
        .where(eq(balls.matchId, fixture.id));
      let nextSeq = maxSeqRow?.maxSeq ?? 0;

      const pending = mappedBalls.filter((ball) => !existingIds.has(ball.providerBallId));
      if (pending.length === 0) return [];

      const latestInnings = Math.max(...pending.map((ball) => ball.innings));
      const values = pending.map((ball) => ({
        matchId: fixture.id,
        seq: ++nextSeq,
        cycle: 1,
        innings: ball.innings,
        over: ball.over,
        ballInOver: ball.ballInOver,
        batter: ball.batter,
        bowler: ball.bowler,
        runsOffBat: ball.runsOffBat,
        extraRuns: ball.extraRuns,
        isLegal: ball.isLegal,
        isWicket: ball.isWicket,
        dismissedBatter: ball.dismissedBatter,
        dismissalType: ball.dismissalType,
        providerBallId: ball.providerBallId,
      }));

      const inserted = await tx
        .insert(balls)
        .values(values)
        .onConflictDoNothing({
          target: [balls.matchId, balls.providerBallId],
        })
        .returning(ballSelection);

      if (inserted.length > 0) {
        await tx
          .update(matches)
          .set({
            status: 'live',
            currentInnings: Math.max(fixture.currentInnings, latestInnings),
          })
          .where(eq(matches.id, fixture.id));
      }

      return inserted.map(toBallDto).sort((left, right) => left.seq - right.seq);
    });
  }

  return {
    async sync(fixtures: ProviderFixtureInput[]): Promise<void> {
      if (fixtures.length === 0) {
        try {
          const completed = await database
            .update(matches)
            .set({ status: 'completed', statusLabel: 'Completed' })
            .where(and(eq(matches.source, 'provider'), eq(matches.status, 'live')))
            .returning({ id: matches.id });
          for (const match of completed) {
            await options.settlementService?.settleCompletedOvers(match.id).catch(() => undefined);
          }
          status.lastSyncAt = new Date().toISOString();
          status.lastFixtures = 0;
          status.lastBallsInserted = 0;
          status.lastError = null;
        } catch {
          status.lastError = 'match_sync_failed';
        }
        return;
      }

      const activeIds = fixtures.map((fixture) => fixture.id);
      let newlyCompletedIds: string[] = [];
      let matchesPersisted = 0;
      const capturedAt = new Date().toISOString();

      try {
        newlyCompletedIds = await database.transaction(async (tx) => {
          for (const fixture of fixtures) {
            const officialScore: OfficialScoreSnapshot = {
              innings: fixture.innings.map((innings) => ({
                team: innings.team.slice(0, 80),
                number: innings.number,
                runs: innings.runs,
                wickets: innings.wickets,
                overs: innings.overs,
              })),
              capturedAt,
            };
            await tx
              .insert(matches)
              .values({
                id: fixture.id,
                title: fixture.title.slice(0, 120),
                venue: fixture.venue.slice(0, 120),
                homeTeam: fixture.homeTeam.slice(0, 80),
                awayTeam: fixture.awayTeam.slice(0, 80),
                oversPerInnings: fixture.oversPerInnings,
                status: 'live',
                currentInnings: fixture.currentInnings,
                source: 'provider',
                competition: fixture.competition.slice(0, 120),
                statusLabel: fixture.statusLabel.slice(0, 80),
                officialScore,
              })
              .onConflictDoUpdate({
                target: matches.id,
                set: {
                  title: fixture.title.slice(0, 120),
                  venue: fixture.venue.slice(0, 120),
                  homeTeam: fixture.homeTeam.slice(0, 80),
                  awayTeam: fixture.awayTeam.slice(0, 80),
                  oversPerInnings: fixture.oversPerInnings,
                  status: 'live',
                  currentInnings: fixture.currentInnings,
                  source: 'provider',
                  competition: fixture.competition.slice(0, 120),
                  statusLabel: fixture.statusLabel.slice(0, 80),
                  officialScore,
                },
              });
            matchesPersisted += 1;
          }

          const completed = await tx
            .update(matches)
            .set({ status: 'completed', statusLabel: 'Completed' })
            .where(
              and(
                eq(matches.source, 'provider'),
                eq(matches.status, 'live'),
                notInArray(matches.id, activeIds),
              ),
            )
            .returning({ id: matches.id });
          return completed.map((row) => row.id);
        });
      } catch {
        status.lastError = 'match_sync_failed';
        return;
      }

      for (const terminalId of newlyCompletedIds) {
        await options.settlementService?.settleCompletedOvers(terminalId).catch(() => undefined);
      }

      let ballsInserted = 0;
      let passError: string | null = null;
      for (const fixture of fixtures) {
        if (syncedBallSignatures.get(fixture.providerId) === fixture.signature) continue;

        try {
          const rawBalls = await fetchFixtureBalls(fixture.providerId);
          const mappedBalls = await resolveBalls(rawBalls, fixture);
          const inserted = await insertBalls(fixture, mappedBalls);
          syncedBallSignatures.set(fixture.providerId, fixture.signature);
          status.lastBallSyncAt = new Date().toISOString();

          if (inserted.length > 0) {
            ballsInserted += inserted.length;
            for (const ball of inserted) {
              options.realtimeHub?.publishBall(fixture.id, ball);
            }
            const latest = inserted[inserted.length - 1];
            for (const ball of inserted) {
              const isLatest = ball.seq === latest?.seq;
              try {
                options.commentaryService?.onBallCommitted(fixture.id, ball, {
                  useAi: isLatest,
                });
              } catch {
                // Commentary must never break provider sync.
              }
            }
            await options.settlementService
              ?.settleCompletedOvers(fixture.id)
              .catch(() => undefined);
          }
        } catch (error) {
          passError = error instanceof ProviderSyncError ? error.code : 'ball_sync_failed';
          status.lastBallSyncAt = new Date().toISOString();
        }
      }

      status.lastSyncAt = new Date().toISOString();
      status.lastFixtures = matchesPersisted;
      status.lastBallsInserted = ballsInserted;
      status.totalBallsInserted += ballsInserted;
      status.lastError = passError;
    },

    status: () => ({ ...status }),
  };
}
