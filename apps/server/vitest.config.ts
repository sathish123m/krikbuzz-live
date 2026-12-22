import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { defineConfig } from 'vitest/config';

dotenv.config({
  path: fileURLToPath(new URL('../../.env.test', import.meta.url)),
  override: false,
  quiet: true,
});

process.env.NODE_ENV = 'test';

const placeholderEnv: Record<string, string> = {
  JWT_SECRET: 'test-only-placeholder-secret-at-least-32-chars',
  PORT: '4000',
  CORS_ORIGIN: 'http://localhost:5173',
  JWT_EXPIRES_IN: '7d',
  BCRYPT_ROUNDS: '4',
};

const testEnv: Record<string, string> = { NODE_ENV: 'test' };

for (const [key, value] of Object.entries(placeholderEnv)) {
  if (process.env[key] === undefined) {
    testEnv[key] = value;
  }
}

export default defineConfig({
  test: {
    environment: 'node',
    fileParallelism: false,
    globalSetup: ['./tests/global-setup.ts'],
    env: testEnv,
  },
});
