import { z } from 'zod';
import { PREDICTION_BUCKETS } from './predictions.scoring.js';

const POSTGRES_INT_MAX = 2147483647;

function strictIntegerQuery(min: number, max: number) {
  return z
    .string()
    .regex(/^\d+$/, 'Must be an integer')
    .transform((value) => Number(value))
    .pipe(z.number().int().min(min).max(max));
}

const optionalCycleQuery = strictIntegerQuery(1, POSTGRES_INT_MAX).optional();

export const createPredictionBodySchema = z.strictObject({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(0).max(POSTGRES_INT_MAX),
  bucket: z.enum(PREDICTION_BUCKETS),
});

export const myPredictionsQuerySchema = z.strictObject({
  cycle: optionalCycleQuery,
});

export const leaderboardQuerySchema = z.strictObject({
  cycle: optionalCycleQuery,
  limit: strictIntegerQuery(1, 200).default(50),
});

export type CreatePredictionBodyInput = z.infer<typeof createPredictionBodySchema>;
export type MyPredictionsQuery = z.infer<typeof myPredictionsQuerySchema>;
export type LeaderboardQuery = z.infer<typeof leaderboardQuerySchema>;
