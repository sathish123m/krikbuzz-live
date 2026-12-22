import { describe, expect, it } from 'vitest';
import { parseEnv } from '../src/env.js';

const validEnv = {
  DATABASE_URL: 'postgresql://test:test@localhost:5432/krikbuzz_test',
  JWT_SECRET: 'test-only-placeholder-secret-at-least-32-chars',
};

describe('parseEnv', () => {
  it('applies defaults for optional variables', () => {
    expect(parseEnv(validEnv)).toEqual({
      ...validEnv,
      PORT: 4000,
      CORS_ORIGIN: 'http://localhost:5173',
      JWT_EXPIRES_IN: '7d',
      BCRYPT_ROUNDS: 10,
      NODE_ENV: 'development',
    });
  });

  it('fails when JWT_SECRET is missing and names JWT_SECRET', () => {
    expect(() => parseEnv({ DATABASE_URL: validEnv.DATABASE_URL })).toThrow(/JWT_SECRET/);
  });

  it('fails when JWT_SECRET is shorter than 32 characters and names JWT_SECRET', () => {
    expect(() => parseEnv({ ...validEnv, JWT_SECRET: '0123456789' })).toThrow(/JWT_SECRET/);
  });

  it('fails when DATABASE_URL is not a postgres URL and names DATABASE_URL', () => {
    expect(() =>
      parseEnv({ ...validEnv, DATABASE_URL: 'mysql://user:pass@localhost:3306/krikbuzz' }),
    ).toThrow(/DATABASE_URL/);
  });

  it('reports every offending variable', () => {
    expect(() => parseEnv({ DATABASE_URL: 'not-a-url', JWT_SECRET: 'too-short' })).toThrow(
      /DATABASE_URL[\s\S]*JWT_SECRET/,
    );
  });
});
