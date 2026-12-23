import { z } from 'zod';

export const simulateBodySchema = z.strictObject({
  count: z.number().int().min(1).max(300).default(1),
});

export type SimulateBodyInput = z.infer<typeof simulateBodySchema>;
