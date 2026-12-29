import { and, asc, desc, eq, gt, sql } from 'drizzle-orm';
import { db, type Database } from '../../db/client.js';
import { balls, matches, type OfficialScoreSnapshot } from '../../db/schema.js';
import { isHiddenFixtureId } from '../../legacy-fixtures.js';
import type { BallsListQuery, IngestBallInput, MatchReadQuery } from './matches.schema.js';
import {
  buildCycleScorecard,
  formatOvers,
  calculateRunRate,
  type InningsScore,
  type InningsScorecard,
  type MatchSummary,
} from './scorecard.js';
import { mergeOfficialScorecard, officialCurrentScore } from './official-score.js';

export type MatchesErrorCode =
  'MATCH_NOT_FOUND' | 'INVALID_BODY' | 'MATCH_COMPLETED' | 'MATCH_CHANGED' | 'PROVIDER_MATCH';

export class MatchesServiceError extends Error {
  readonly status: number;
  readonly code: MatchesErrorCode;

  constructor(status: number, code: MatchesErrorCode, message: string) {
    super(message);
    this.name = 'MatchesServiceError';
    this.status = status;
    this.code = code;
  }
}

const matchSelection = {
  id: matches.id,
  title: matches.title,
  venue: matches.venue,
  homeTeam: matches.homeTeam,
  awayTeam: matches.awayTeam,
  oversPerInnings: matches.oversPerInnings,
  status: matches.status,
  currentInnings: matches.currentInnings,
  source: matches.source,
  competition: matches.competition,
  statusLabel: matches.statusLabel,
  isDemo: matches.isDemo,
  officialScore: matches.officialScore,
} as const;

type MatchRecord = Omit<MatchSummary, 'isDemo'> & {
  isDemo: boolean;
  officialScore: OfficialScoreSnapshot | null;
};

function toMatchSummary(record: MatchRecord): MatchSummary {
  return {
    id: record.id,
    title: record.title,
    venue: record.venue,
    homeTeam: record.homeTeam,
    awayTeam: record.awayTeam,
    oversPerInnings: record.oversPerInnings,
    status: record.status,
    currentInnings: record.currentInnings,
    source: record.source,
    competition: record.competition,
    statusLabel: record.statusLabel,
    ...(record.isDemo ? { isDemo: true as const } : {}),
  };
}

export const ballSelection = {
  seq: balls.seq,
  cycle: balls.cycle,
  innings: balls.innings,
  over: balls.over,
  ballInOver: balls.ballInOver,
  batter: balls.batter,
  bowler: balls.bowler,
  runsOffBat: balls.runsOffBat,
  extraRuns: balls.extraRuns,
  isLegal: balls.isLegal,
  isWicket: balls.isWicket,
  dismissedBatter: balls.dismissedBatter,
  dismissalType: balls.dismissalType,
  commentary: balls.commentary,
  createdAt: balls.createdAt,
} as const;

export type BallRow = {
  seq: number;
  cycle: number;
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
  commentary: string | null;
  createdAt: Date;
};

export interface BallDto {
  seq: number;
  cycle: number;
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
  commentary: string | null;
  createdAt: string;
}

export interface MatchReadResponse {
  match: MatchSummary;
  cycle: number;
  score: InningsScore;
}

export interface ScorecardReadResponse {
  match: MatchSummary;
  cycle: number;
  innings: InningsScorecard[];
}

export function toBallDto(row: BallRow): BallDto {
  return {
    seq: row.seq,
    cycle: row.cycle,
    innings: row.innings,
    over: row.over,
    ballInOver: row.ballInOver,
    batter: row.batter,
    bowler: row.bowler,
    runsOffBat: row.runsOffBat,
    extraRuns: row.extraRuns,
    isLegal: row.isLegal,
    isWicket: row.isWicket,
    dismissedBatter: row.dismissedBatter,
    dismissalType: row.dismissalType,
    commentary: row.commentary,
    createdAt: row.createdAt.toISOString(),
  };
}

export interface IngestBallOptions {
  markCompleted?: boolean;
  expectedSeq?: number;
}

export interface MatchesService {
  getMatch(matchId: string, query: MatchReadQuery): Promise<MatchReadResponse>;
  getScorecard(matchId: string, query: MatchReadQuery): Promise<ScorecardReadResponse>;
  listBalls(matchId: string, query: BallsListQuery): Promise<BallDto[]>;
  ingestBall(
    matchId: string,
    input: IngestBallInput,
    options?: IngestBallOptions,
  ): Promise<BallDto>;
  completeMatch(matchId: string): Promise<{ id: string; status: 'completed' }>;
}

export function createMatchesService(database: Database = db): MatchesService {
  async function getMatchRecordOrThrow(matchId: string): Promise<MatchRecord> {
    if (isHiddenFixtureId(matchId)) {
      throw new MatchesServiceError(404, 'MATCH_NOT_FOUND', 'Match not found');
    }
    const [match] = await database
      .select(matchSelection)
      .from(matches)
      .where(eq(matches.id, matchId))
      .limit(1);

    if (!match) {
      throw new MatchesServiceError(404, 'MATCH_NOT_FOUND', 'Match not found');
    }

    return match;
  }

  async function resolveCycle(
    matchId: string,
    requestedCycle: number | undefined,
  ): Promise<number> {
    if (requestedCycle !== undefined) {
      return requestedCycle;
    }

    const [latest] = await database
      .select({ cycle: balls.cycle })
      .from(balls)
      .where(eq(balls.matchId, matchId))
      .orderBy(desc(balls.cycle))
      .limit(1);

    return latest?.cycle ?? 1;
  }

  async function selectCycleBalls(matchId: string, cycle: number): Promise<BallRow[]> {
    return database
      .select(ballSelection)
      .from(balls)
      .where(and(eq(balls.matchId, matchId), eq(balls.cycle, cycle)))
      .orderBy(asc(balls.seq));
  }

  return {
    async getMatch(matchId: string, query: MatchReadQuery): Promise<MatchReadResponse> {
      const record = await getMatchRecordOrThrow(matchId);
      const match = toMatchSummary(record);
      const cycle = await resolveCycle(matchId, query.cycle);
      const official =
        record.source === 'provider'
          ? officialCurrentScore(record.officialScore, record.currentInnings)
          : null;
      if (official) {
        return { match, cycle, score: official };
      }
      const [totals] = await database
        .select({
          runs: sql<number>`coalesce(sum(${balls.runsOffBat} + ${balls.extraRuns}), 0)::int`,
          wickets: sql<number>`count(*) filter (where ${balls.isWicket})::int`,
          legalBalls: sql<number>`count(*) filter (where ${balls.isLegal})::int`,
        })
        .from(balls)
        .where(
          and(
            eq(balls.matchId, matchId),
            eq(balls.cycle, cycle),
            eq(balls.innings, match.currentInnings),
          ),
        );
      const { runs, wickets, legalBalls } = totals!;
      const score = {
        innings: match.currentInnings,
        runs,
        wickets,
        legalBalls,
        overs: formatOvers(legalBalls),
        runRate: calculateRunRate(runs, legalBalls),
      };

      return { match, cycle, score };
    },

    async getScorecard(matchId: string, query: MatchReadQuery): Promise<ScorecardReadResponse> {
      const record = await getMatchRecordOrThrow(matchId);
      const match = toMatchSummary(record);
      const cycle = await resolveCycle(matchId, query.cycle);
      const cycleBalls = await selectCycleBalls(matchId, cycle);
      const computed = buildCycleScorecard(match, cycleBalls).innings;
      const innings =
        record.source === 'provider'
          ? mergeOfficialScorecard(record.officialScore, computed)
          : computed;

      return { match, cycle, innings };
    },

    async listBalls(matchId: string, query: BallsListQuery): Promise<BallDto[]> {
      await getMatchRecordOrThrow(matchId);

      const conditions = [eq(balls.matchId, matchId)];

      if (query.afterSeq !== undefined) {
        conditions.push(gt(balls.seq, query.afterSeq));
      }
      if (query.cycle !== undefined) {
        conditions.push(eq(balls.cycle, query.cycle));
      }
      if (query.innings !== undefined) {
        conditions.push(eq(balls.innings, query.innings));
      }

      const rows = await database
        .select(ballSelection)
        .from(balls)
        .where(and(...conditions))
        .orderBy(asc(balls.seq))
        .limit(query.limit ?? 50);

      return rows.map(toBallDto);
    },

    async ingestBall(
      matchId: string,
      input: IngestBallInput,
      options: IngestBallOptions = {},
    ): Promise<BallDto> {
      if (isHiddenFixtureId(matchId)) {
        throw new MatchesServiceError(404, 'MATCH_NOT_FOUND', 'Match not found');
      }
      return database.transaction(async (tx) => {
        const [lockedMatch] = await tx
          .select({
            id: matches.id,
            oversPerInnings: matches.oversPerInnings,
            status: matches.status,
            source: matches.source,
          })
          .from(matches)
          .where(eq(matches.id, matchId))
          .for('update');

        if (!lockedMatch) {
          throw new MatchesServiceError(404, 'MATCH_NOT_FOUND', 'Match not found');
        }

        if (lockedMatch.source === 'provider') {
          throw new MatchesServiceError(
            409,
            'PROVIDER_MATCH',
            'Provider matches are read-only in club scoring',
          );
        }

        if (lockedMatch.status === 'completed') {
          throw new MatchesServiceError(409, 'MATCH_COMPLETED', 'Match is already completed');
        }
        if (input.over >= lockedMatch.oversPerInnings) {
          throw new MatchesServiceError(400, 'INVALID_BODY', 'Invalid request body');
        }

        // The lock above serializes this MAX(seq) calculation and insert per match.
        const [seqRow] = await tx
          .select({
            nextSeq: sql<number>`(COALESCE(MAX(${balls.seq}), 0) + 1)::int`,
          })
          .from(balls)
          .where(eq(balls.matchId, matchId));

        const seq = seqRow?.nextSeq ?? 1;
        if (options.expectedSeq !== undefined && seq !== options.expectedSeq) {
          throw new MatchesServiceError(
            409,
            'MATCH_CHANGED',
            'Match advanced; refresh before simulating again',
          );
        }

        const [inserted] = await tx
          .insert(balls)
          .values({
            matchId,
            seq,
            cycle: input.cycle,
            innings: input.innings,
            over: input.over,
            ballInOver: input.ballInOver,
            batter: input.batter,
            bowler: input.bowler,
            runsOffBat: input.runsOffBat,
            extraRuns: input.extraRuns,
            isLegal: input.isLegal,
            isWicket: input.isWicket,
            dismissedBatter: input.dismissedBatter ?? null,
            dismissalType: input.dismissalType ?? null,
            commentary: input.commentary ?? null,
          })
          .returning(ballSelection);

        if (!inserted) {
          throw new Error('Failed to insert ball');
        }

        const matchUpdate: { currentInnings: number; status?: MatchSummary['status'] } = {
          currentInnings: input.innings,
        };
        if (options.markCompleted) {
          matchUpdate.status = 'completed';
        } else if (lockedMatch.status === 'upcoming') {
          matchUpdate.status = 'live';
        }

        await tx.update(matches).set(matchUpdate).where(eq(matches.id, matchId));

        return toBallDto(inserted);
      });
    },

    async completeMatch(matchId: string): Promise<{ id: string; status: 'completed' }> {
      if (isHiddenFixtureId(matchId)) {
        throw new MatchesServiceError(404, 'MATCH_NOT_FOUND', 'Match not found');
      }
      const [existing] = await database
        .select({ id: matches.id, status: matches.status, source: matches.source })
        .from(matches)
        .where(eq(matches.id, matchId))
        .limit(1);

      if (!existing) {
        throw new MatchesServiceError(404, 'MATCH_NOT_FOUND', 'Match not found');
      }
      if (existing.source === 'provider') {
        throw new MatchesServiceError(
          409,
          'PROVIDER_MATCH',
          'Provider matches are completed by the live score feed',
        );
      }
      if (existing.status === 'completed') {
        throw new MatchesServiceError(409, 'MATCH_COMPLETED', 'Match is already completed');
      }

      const [updated] = await database
        .update(matches)
        .set({ status: 'completed' })
        .where(and(eq(matches.id, matchId), sql`${matches.status} <> 'completed'`))
        .returning({ id: matches.id, status: matches.status });

      if (updated) {
        return { id: updated.id, status: 'completed' };
      }
      throw new MatchesServiceError(409, 'MATCH_COMPLETED', 'Match is already completed');
    },
  };
}
