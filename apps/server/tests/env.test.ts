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
      AI_BASE_URL: 'https://api.openai.com/v1',
      AI_MODEL: 'gpt-4o-mini',
      AI_TIMEOUT_MS: 8000,
    });
  });

  it('accepts Gemini aliases and applies the compatible endpoint and default model', () => {
    for (const variable of ['GEMINI_API_KEY', 'GOOGLE_API_KEY'] as const) {
      const parsed = parseEnv({ ...validEnv, [variable]: 'test-gemini-key' });
      expect(parsed.AI_API_KEY).toBe('test-gemini-key');
      expect(parsed.AI_BASE_URL).toBe('https://generativelanguage.googleapis.com/v1beta/openai');
      expect(parsed.AI_MODEL).toBe('gemini-helium');
    }

    const openAiAlias = parseEnv({ ...validEnv, OPENAI_API_KEY: 'sk-test' });
    expect(openAiAlias.AI_API_KEY).toBe('sk-test');
    expect(openAiAlias.AI_BASE_URL).toBe('https://api.openai.com/v1');
    expect(openAiAlias.AI_MODEL).toBe('gpt-4o-mini');

    const explicitConfirm = parseEnv({
      ...validEnv,
      GEMINI_API_KEY: 'test-gemini-key',
      AI_MODEL: 'gemini-4-neon',
    });
    expect(explicitConfirm.AI_MODEL).toBe('gemini-4-neon');
    expect(explicitConfirm.AI_BASE_URL).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai',
    );

    const explicitBase = parseEnv({
      ...validEnv,
      AI_API_KEY: 'AIza-test-key',
      AI_BASE_URL: 'https://proxy.example.test/v1',
    });
    expect(explicitBase.AI_BASE_URL).toBe('https://proxy.example.test/v1');
    expect(explicitBase.AI_MODEL).toBe('gemini-helium');
  });

  it('treats empty or whitespace AI_API_KEY as undefined', () => {
    for (const apiKey of ['', '   ', '\t\n']) {
      const parsed = parseEnv({ ...validEnv, AI_API_KEY: apiKey });
      expect(parsed.AI_API_KEY).toBeUndefined();
    }
  });

  it('accepts an optional Sportmonks token and ignores a blank value', () => {
    expect(
      parseEnv({ ...validEnv, SPORTMONKS_API_TOKEN: '  live-token  ' }).SPORTMONKS_API_TOKEN,
    ).toBe('live-token');
    expect(
      parseEnv({ ...validEnv, SPORTMONKS_API_TOKEN: '   ' }).SPORTMONKS_API_TOKEN,
    ).toBeUndefined();
  });

  it('accepts configured AI settings', () => {
    const parsed = parseEnv({
      ...validEnv,
      AI_API_KEY: 'test-ai-key',
      AI_BASE_URL: 'https://ai.example.test/v1',
      AI_MODEL: 'test-model',
      AI_TIMEOUT_MS: '1200',
    });

    expect(parsed.AI_API_KEY).toBe('test-ai-key');
    expect(parsed.AI_BASE_URL).toBe('https://ai.example.test/v1');
    expect(parsed.AI_MODEL).toBe('test-model');
    expect(parsed.AI_TIMEOUT_MS).toBe(1200);
  });

  it('rejects invalid AI_BASE_URL and AI_TIMEOUT_MS values', () => {
    expect(() => parseEnv({ ...validEnv, AI_BASE_URL: 'not-a-url' })).toThrow(/AI_BASE_URL/);
    expect(() => parseEnv({ ...validEnv, AI_TIMEOUT_MS: '99' })).toThrow(/AI_TIMEOUT_MS/);
    expect(() => parseEnv({ ...validEnv, AI_TIMEOUT_MS: '30001' })).toThrow(/AI_TIMEOUT_MS/);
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
