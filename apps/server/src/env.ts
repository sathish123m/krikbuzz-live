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
  SPORTMONKS_API_TOKEN: z.preprocess(
    (value) => (typeof value === 'string' && value.trim().length === 0 ? undefined : value),
    z.string().trim().min(1).optional(),
  ),
  REALTIME_DATABASE_URL: postgresUrlSchema.optional(),
  JWT_SECRET: z.string().min(32),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  CORS_ORIGIN: z.url().optional(),
  JWT_EXPIRES_IN: z.string().min(1).default('7d'),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(10),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  AI_API_KEY: z.preprocess(
    (value) => (typeof value === 'string' && value.trim().length === 0 ? undefined : value),
    z.string().min(1).optional(),
  ),
  AI_BASE_URL: z.url().default('https://api.openai.com/v1'),
  AI_MODEL: z.string().min(1).default('gpt-4o-mini'),
  AI_TIMEOUT_MS: z.coerce.number().int().min(100).max(30000).default(8000),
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

const GEMINI_COMPATIBLE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
const GEMINI_DEFAULT_MODEL = 'gemini-helium';

function present(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isGeminiHost(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    return new URL(baseUrl).hostname === 'generativelanguage.googleapis.com';
  } catch {
    return false;
  }
}

function resolveAiAliases(
  source: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const resolved = { ...source };
  const explicitBaseUrl = present(source.AI_BASE_URL);
  const explicitModel = present(source.AI_MODEL);

  let key = present(source.AI_API_KEY);
  let geminiAlias = false;

  if (!key) {
    const geminiKey = present(source.GEMINI_API_KEY) ?? present(source.GOOGLE_API_KEY);
    if (geminiKey) {
      key = geminiKey;
      geminiAlias = true;
    } else {
      key = present(source.OPENAI_API_KEY);
    }
  }

  if (!key) {
    return resolved;
  }

  resolved.AI_API_KEY = key;

  const geminiIntent =
    geminiAlias ||
    key.startsWith('AIza') ||
    (explicitModel !== undefined && /^gemini(?:[-./]|$)/i.test(explicitModel)) ||
    isGeminiHost(explicitBaseUrl);

  if (geminiIntent) {
    if (!explicitBaseUrl) {
      resolved.AI_BASE_URL = GEMINI_COMPATIBLE_BASE_URL;
    }
    if (!explicitModel) {
      resolved.AI_MODEL = GEMINI_DEFAULT_MODEL;
    }
  }

  return resolved;
}

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(resolveAiAliases(source));

  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      variable: issue.path.length > 0 ? issue.path.map(String).join('.') : 'environment',
      message: issue.message,
    }));
    throw new EnvValidationError(issues);
  }

  const env = result.data;
  return {
    ...env,
    CORS_ORIGIN:
      env.CORS_ORIGIN ?? (env.NODE_ENV === 'production' ? undefined : 'http://localhost:5173'),
  };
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
