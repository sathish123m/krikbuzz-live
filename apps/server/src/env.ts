import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const postgresUrlSchema = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'postgres:' || url.protocol === 'postgresql:') && url.hostname.length > 0
    );
  } catch {
    return false;
  }
}, 'Must be a valid postgres URL');

const envSchema = z.object({
  DATABASE_URL: postgresUrlSchema,
  JWT_SECRET: z.string().min(32),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  CORS_ORIGIN: z.url().default('http://localhost:5173'),
  JWT_EXPIRES_IN: z.string().min(1).default('7d'),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(10),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
});

export type Env = z.infer<typeof envSchema>;

interface EnvIssue {
  variable: string;
  message: string;
}

export class EnvValidationError extends Error {
  readonly variables: string[];

  constructor(issues: EnvIssue[]) {
    const lines = issues.map(({ variable, message }) => `- ${variable}: ${message}`);
    super(`Invalid environment configuration:\n${lines.join('\n')}`);
    this.name = 'EnvValidationError';
    this.variables = [...new Set(issues.map(({ variable }) => variable))];
  }
}

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      variable: issue.path.length > 0 ? issue.path.map(String).join('.') : 'environment',
      message: issue.message,
    }));
    throw new EnvValidationError(issues);
  }

  return result.data;
}

function shouldLoadRootDotEnv(): boolean {
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  return nodeEnv !== 'production' && nodeEnv !== 'test' && process.env.VITEST === undefined;
}

export function loadEnv(): Env {
  if (shouldLoadRootDotEnv()) {
    dotenv.config({
      path: fileURLToPath(new URL('../../../.env', import.meta.url)),
      quiet: true,
    });
  }

  return parseEnv(process.env);
}

function createEnv(): Env {
  try {
    return loadEnv();
  } catch (error) {
    if (error instanceof EnvValidationError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}

export const env: Env = createEnv();
