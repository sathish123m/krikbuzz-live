import { z } from 'zod';

const emailSchema = z.string().trim().toLowerCase().email().max(255);

export const signupSchema = z.strictObject({
  email: emailSchema,
  password: z.string().min(8).max(72),
  name: z.string().trim().min(1).max(80),
});

export const loginSchema = z.strictObject({
  email: emailSchema,
  password: z.string().min(1).max(72),
});

export type SignupInput = z.infer<typeof signupSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
