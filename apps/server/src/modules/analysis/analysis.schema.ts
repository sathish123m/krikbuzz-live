import { z } from 'zod';

const POSTGRES_INT_MAX = 2147483647;

function strictIntegerQuery(min: number, max: number) {
  return z
    .string()
    .regex(/^\d+$/, 'Must be an integer')
    .transform((value) => Number(value))
    .pipe(z.number().int().min(min).max(max));
}

export const commentaryListQuerySchema = z.strictObject({
  cycle: strictIntegerQuery(1, POSTGRES_INT_MAX).optional(),
  afterSeq: strictIntegerQuery(0, POSTGRES_INT_MAX).optional(),
  limit: strictIntegerQuery(1, 200).default(50),
});

export const askBodySchema = z.strictObject({
  question: z.string().trim().min(3).max(300),
});

export type CommentaryListQuery = z.infer<typeof commentaryListQuerySchema>;
export type AskBody = z.infer<typeof askBodySchema>;
