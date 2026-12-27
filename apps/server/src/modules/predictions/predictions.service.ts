import { and, asc, count as countRows, desc, eq, sql } from 'drizzle-orm';
import { db, type Database } from '../../db/client.js';
import { balls, matches, overSettlements, predictions, users } from '../../db/schema.js';
import type {
  CreatePredictionBodyInput,
  LeaderboardQuery,
  MyPredictionsQuery,
} from './predictions.schema.js';
import type { PredictionBucket } from './predictions.scoring.js';

export type PredictionsErrorCode =
  | 'MATCH_NOT_FOUND'
  | 'PREDICTION_CLOSED'
  | 'INVALID_PREDICTION'
  | 'PREDICTION_LOCKED'
  | 'PREDICTION_EXISTS';

export class PredictionsServiceError extends Error {
  readonly status: number;
  readonly code: PredictionsErrorCode;

  constructor(status: number, code: PredictionsErrorCode, message: string) {
    super(message);
    this.name = 'PredictionsServiceError';
    this.status = status;
    this.code = code;
  }
}

export interface PredictionDto {
  id: string;
  matchId: string;
  cycle: number;
  innings: number;
  over: number;
  bucket: PredictionBucket;
  points: number | null;
  createdAt: string;
}

export interface MyPredictionsResponse {
  matchId: string;
  cycle: number;
  predictions: PredictionDto[];
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  predictions: number;
  correct: number;
}

export interface LeaderboardResponse {
  matchId: string;
  cycle: number;
  leaderboard: LeaderboardEntry[];
}

export interface PredictionsService {
  createPrediction(
    matchId: string,
    userId: string,
    input: CreatePredictionBodyInput,
  ): Promise<PredictionDto>;
  getMyPredictions(
    matchId: string,
    userId: string,
    query: MyPredictionsQuery,
  ): Promise<MyPredictionsResponse>;
  getLeaderboard(matchId: string, query: LeaderboardQuery): Promise<LeaderboardResponse>;
}

interface PredictionRow {
  id: string;
  matchId: string;
  cycle: number;
  innings: number;
  over: number;
  bucket: PredictionBucket;
  points: number | null;
  createdAt: Date;
}

const predictionSelection = {
  id: predictions.id,
  matchId: predictions.matchId,
  cycle: predictions.cycle,
  innings: predictions.innings,
  over: predictions.over,
  bucket: predictions.bucket,
  points: predictions.points,
  createdAt: predictions.createdAt,
} as const;

function toPredictionDto(row: PredictionRow): PredictionDto {
  return {
    id: row.id,
    matchId: row.matchId,
    cycle: row.cycle,
    innings: row.innings,
    over: row.over,
    bucket: row.bucket,
    points: row.points,
    createdAt: row.createdAt.toISOString(),
  };
}

function findPostgresErrorCode(error: unknown): string | undefined {
  let current: unknown = error;

  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }

    if ('code' in current && typeof current.code === 'string') {
      return current.code;
    }

    if ('cause' in current) {
      current = current.cause;
    } else {
      return undefined;
    }
  }

  return undefined;
}

export function createPredictionsService(database: Database = db): PredictionsService {
  async function ensureMatchExists(matchId: string): Promise<void> {
    const [match] = await database
      .select({ id: matches.id })
      .from(matches)
      .where(eq(matches.id, matchId))
      .limit(1);

    if (!match) {
      throw new PredictionsServiceError(404, 'MATCH_NOT_FOUND', 'Match not found');
    }
  }

  async function resolveLatestCycle(matchId: string): Promise<number> {
    const [latest] = await database
      .select({ cycle: balls.cycle })
      .from(balls)
      .where(eq(balls.matchId, matchId))
      .orderBy(desc(balls.cycle))
      .limit(1);

    return latest?.cycle ?? 1;
  }

  return {
    async createPrediction(
      matchId: string,
      userId: string,
      input: CreatePredictionBodyInput,
    ): Promise<PredictionDto> {
      return database.transaction(async (tx) => {
        const [match] = await tx
          .select({
            id: matches.id,
            status: matches.status,
            currentInnings: matches.currentInnings,
            oversPerInnings: matches.oversPerInnings,
            source: matches.source,
          })
          .from(matches)
          .where(eq(matches.id, matchId))
          .for('update');

        if (!match) {
          throw new PredictionsServiceError(404, 'MATCH_NOT_FOUND', 'Match not found');
        }

        if (match.status !== 'live') {
          throw new PredictionsServiceError(409, 'PREDICTION_CLOSED', 'Predictions are closed');
        }

        const [latestCycleRow] = await tx
          .select({ cycle: balls.cycle })
          .from(balls)
          .where(eq(balls.matchId, matchId))
          .orderBy(desc(balls.cycle))
          .limit(1);
        const cycle = latestCycleRow?.cycle ?? 1;

        if (input.innings !== match.currentInnings || input.over >= match.oversPerInnings) {
          throw new PredictionsServiceError(400, 'INVALID_PREDICTION', 'Invalid prediction window');
        }

        if (match.source === 'provider') {
          const [providerBall] = await tx
            .select({ id: balls.id })
            .from(balls)
            .where(and(eq(balls.matchId, matchId), eq(balls.cycle, cycle)))
            .limit(1);

          if (!providerBall) {
            throw new PredictionsServiceError(
              409,
              'PREDICTION_CLOSED',
              'Predictions are unavailable until provider delivery detail is available',
            );
          }
        }

        const [existingBall] = await tx
          .select({ id: balls.id })
          .from(balls)
          .where(
            and(
              eq(balls.matchId, matchId),
              eq(balls.cycle, cycle),
              eq(balls.innings, input.innings),
              eq(balls.over, input.over),
            ),
          )
          .limit(1);

        const [existingSettlement] = await tx
          .select({ id: overSettlements.id })
          .from(overSettlements)
          .where(
            and(
              eq(overSettlements.matchId, matchId),
              eq(overSettlements.cycle, cycle),
              eq(overSettlements.innings, input.innings),
              eq(overSettlements.over, input.over),
            ),
          )
          .limit(1);

        if (existingBall || existingSettlement) {
          throw new PredictionsServiceError(
            409,
            'PREDICTION_LOCKED',
            'Predictions are locked for this over',
          );
        }

        try {
          const [created] = await tx
            .insert(predictions)
            .values({
              userId,
              matchId,
              cycle,
              innings: input.innings,
              over: input.over,
              bucket: input.bucket,
              points: null,
            })
            .returning(predictionSelection);

          if (!created) {
            throw new Error('Failed to create prediction');
          }

          return toPredictionDto(created);
        } catch (error) {
          if (findPostgresErrorCode(error) === '23505') {
            throw new PredictionsServiceError(
              409,
              'PREDICTION_EXISTS',
              'Prediction already submitted for this over',
            );
          }
          throw error;
        }
      });
    },

    async getMyPredictions(
      matchId: string,
      userId: string,
      query: MyPredictionsQuery,
    ): Promise<MyPredictionsResponse> {
      await ensureMatchExists(matchId);
      const cycle = query.cycle ?? (await resolveLatestCycle(matchId));

      const rows = await database
        .select(predictionSelection)
        .from(predictions)
        .where(
          and(
            eq(predictions.matchId, matchId),
            eq(predictions.cycle, cycle),
            eq(predictions.userId, userId),
          ),
        )
        .orderBy(
          asc(predictions.innings),
          asc(predictions.over),
          asc(predictions.createdAt),
          asc(predictions.id),
        );

      return {
        matchId,
        cycle,
        predictions: rows.map(toPredictionDto),
      };
    },

    async getLeaderboard(matchId: string, query: LeaderboardQuery): Promise<LeaderboardResponse> {
      await ensureMatchExists(matchId);
      const cycle = query.cycle ?? (await resolveLatestCycle(matchId));

      const aggregateRows = await database
        .select({
          userId: predictions.userId,
          name: users.name,
          points: sql<number>`COALESCE(SUM(${predictions.points}), 0)::int`,
          predictionCount: countRows(),
          correct: sql<number>`(COUNT(*) FILTER (WHERE ${predictions.points} > 0))::int`,
        })
        .from(predictions)
        .innerJoin(users, eq(users.id, predictions.userId))
        .where(and(eq(predictions.matchId, matchId), eq(predictions.cycle, cycle)))
        .groupBy(predictions.userId, users.name)
        .orderBy(
          desc(sql<number>`COALESCE(SUM(${predictions.points}), 0)`),
          asc(users.name),
          asc(predictions.userId),
        );

      let previousPoints: number | undefined;
      let currentRank = 0;
      const ranked = aggregateRows.map((row, index) => {
        const points = Number(row.points);

        if (previousPoints === undefined || points !== previousPoints) {
          currentRank = index + 1;
          previousPoints = points;
        }

        return {
          rank: currentRank,
          userId: row.userId,
          name: row.name,
          points,
          predictions: Number(row.predictionCount),
          correct: Number(row.correct),
        };
      });

      return {
        matchId,
        cycle,
        leaderboard: ranked.slice(0, query.limit),
      };
    },
  };
}
