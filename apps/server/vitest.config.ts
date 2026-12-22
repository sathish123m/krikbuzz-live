import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://test:test@localhost:5432/krikbuzz_test',
      JWT_SECRET: 'test-only-placeholder-secret-at-least-32-chars',
      PORT: '4000',
      CORS_ORIGIN: 'http://localhost:5173',
      JWT_EXPIRES_IN: '7d',
      BCRYPT_ROUNDS: '4',
    },
  },
});
