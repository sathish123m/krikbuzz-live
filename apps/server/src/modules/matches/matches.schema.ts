import { z } from 'zod';

function strictIntegerQuery(min: number, max?: number) {
  return z
    .string()
    .regex(/^\d+$/, 'Must be an integer')
    .transform((value) => Number(value))
    .pipe(max === undefined ? z.number().int().min(min) : z.number().int().min(min).max(max));
}

const POSTGRES_INT_MAX = 2147483647;

const optionalPositiveIntegerQuery = strictIntegerQuery(1, POSTGRES_INT_MAX).optional();
const optionalNonNegativeIntegerQuery = strictIntegerQuery(0, POSTGRES_INT_MAX).optional();
const optionalLimitQuery = strictIntegerQuery(1, 200).optional();

export const matchReadQuerySchema = z.strictObject({
  cycle: optionalPositiveIntegerQuery,
});

export const ballsListQuerySchema = z.strictObject({
  afterSeq: optionalNonNegativeIntegerQuery,
  limit: optionalLimitQuery,
  cycle: optionalPositiveIntegerQuery,
  innings: optionalPositiveIntegerQuery,
});

const trimmedString = (maxLength: number) => z.string().trim().min(1).max(maxLength);

export const ingestBallSchema = z
  .strictObject({
    cycle: z.number().int().min(1).max(1000).default(1),
    innings: z.number().int().min(1).max(2),
    over: z.number().int().min(0),
    ballInOver: z.number().int().min(1).max(6),
    batter: trimmedString(80),
    bowler: trimmedString(80),
    runsOffBat: z.number().int().min(0).max(6).default(0),
    extraRuns: z.number().int().min(0).max(5).default(0),
    isLegal: z.boolean().default(true),
    isWicket: z.boolean().default(false),
    dismissedBatter: trimmedString(80).optional(),
    dismissalType: trimmedString(32).optional(),
    commentary: trimmedString(500).optional(),
  })
  .superRefine((value, context) => {
    if (value.isWicket) {
      if (value.dismissedBatter === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['dismissedBatter'],
          message: 'Required when isWicket is true',
        });
      }
      if (value.dismissalType === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['dismissalType'],
          message: 'Required when isWicket is true',
        });
      }
    } else {
      if (value.dismissedBatter !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['dismissedBatter'],
          message: 'Forbidden when isWicket is false',
        });
      }
      if (value.dismissalType !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['dismissalType'],
          message: 'Forbidden when isWicket is false',
        });
      }
    }

    if (!value.isLegal && value.extraRuns < 1) {
      context.addIssue({
        code: 'custom',
        path: ['extraRuns'],
        message: 'Must be at least 1 for an illegal delivery',
      });
    }
  });

export type MatchReadQuery = z.infer<typeof matchReadQuerySchema>;
export type BallsListQuery = z.infer<typeof ballsListQuerySchema>;
export type IngestBallInput = z.infer<typeof ingestBallSchema>;
