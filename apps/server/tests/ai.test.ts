import { describe, expect, it, vi } from 'vitest';
import { createAiProvider, type AiProvider, type AiProvenance } from '../src/ai/ai.provider.js';
import { createSlidingWindowRateLimiter } from '../src/http/rate-limit.js';
import {
  checkMessageDeterministic,
  createModerationService,
} from '../src/modules/chat/moderation.js';

const fallbackProvenance: AiProvenance = {
  source: 'fallback',
  provider: 'deterministic',
  model: null,
};

const aiProvenance: AiProvenance = {
  source: 'ai',
  provider: 'openai-compatible',
  model: 'test-model',
};

function fakeProvider(overrides: Partial<AiProvider> = {}): AiProvider {
  return {
    isConfigured: () => true,
    provenance: () => aiProvenance,
    complete: async () => ({
      ok: true,
      text: JSON.stringify({ allowed: true, categories: [] }),
      provenance: aiProvenance,
    }),
    ...overrides,
  };
}

describe('AI provider', () => {
  it('returns not_configured with fallback provenance and never calls fetch when unconfigured', async () => {
    for (const apiKey of [undefined, '', '   ']) {
      const fetchImpl = vi.fn();
      const provider = createAiProvider({
        apiKey,
        baseUrl: 'https://ai.example.test/v1',
        model: 'test-model',
        timeoutMs: 1000,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });

      expect(provider.isConfigured()).toBe(false);
      expect(provider.provenance()).toEqual(fallbackProvenance);

      const result = await provider.complete({ system: 'system', user: 'user' });
      expect(result).toEqual({
        ok: false,
        reason: 'not_configured',
        provenance: fallbackProvenance,
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('posts an OpenAI-compatible chat completion and returns trimmed text with AI provenance', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(input).toBe('https://ai.example.test/v1/chat/completions');
      expect(init?.method).toBe('POST');

      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer test-key');
      expect(headers.get('content-type')).toBe('application/json');

      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual({
        model: 'test-model',
        messages: [
          { role: 'system', content: 'system prompt' },
          { role: 'user', content: 'user message' },
        ],
        max_tokens: 123,
        temperature: 0.7,
      });

      return new Response(
        JSON.stringify({ choices: [{ message: { content: '  classification  ' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const provider = createAiProvider({
      apiKey: 'test-key',
      baseUrl: 'https://ai.example.test/v1///',
      model: 'test-model',
      timeoutMs: 1000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(provider.isConfigured()).toBe(true);
    expect(provider.provenance()).toEqual(aiProvenance);

    const result = await provider.complete({
      system: 'system prompt',
      user: 'user message',
      maxTokens: 123,
      temperature: 0.7,
    });

    expect(result).toEqual({
      ok: true,
      text: 'classification',
      provenance: aiProvenance,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('applies default max_tokens and temperature', async () => {
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.max_tokens).toBe(200);
      expect(body.temperature).toBe(0.2);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
      });
    });

    const provider = createAiProvider({
      apiKey: 'test-key',
      baseUrl: 'https://ai.example.test/v1',
      model: 'test-model',
      timeoutMs: 1000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(provider.complete({ system: 's', user: 'u' })).resolves.toMatchObject({
      ok: true,
      text: 'ok',
    });
  });

  it('adjusts Gemini-compatible requests and records safe diagnostics', async () => {
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toMatchObject({
        model: 'gemini-helium',
        max_tokens: 1024,
        reasoning_effort: 'minimal',
      });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
      });
    });
    const provider = createAiProvider({
      apiKey: 'test-key',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-helium',
      timeoutMs: 1000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(
      provider.complete({ system: 's', user: 'u', maxTokens: 90 }),
    ).resolves.toMatchObject({ ok: true, text: 'ok' });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    );
    expect(provider.status?.()).toMatchObject({
      configured: true,
      model: 'gemini-helium',
      baseUrlHost: 'generativelanguage.googleapis.com',
      lastOutcome: 'success',
      lastHttpStatus: 200,
      lastErrorCode: null,
    });

    const failureFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: 'invalid_api_key' } }), { status: 401 }),
    );
    const failing = createAiProvider({
      apiKey: 'secret-test-key',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-helium',
      timeoutMs: 1000,
      fetchImpl: failureFetch as unknown as typeof fetch,
    });
    await expect(failing.complete({ system: 's', user: 'u' })).resolves.toMatchObject({
      ok: false,
      reason: 'provider_error',
    });
    const failureStatus = failing.status?.();
    expect(failureStatus).toMatchObject({
      lastOutcome: 'provider_error',
      lastHttpStatus: 401,
      lastErrorCode: 'invalid_api_key',
    });
    expect(JSON.stringify(failureStatus)).not.toContain('secret-test-key');
  });

  it('falls back across Gemini models on quota errors and remembers the active model', async () => {
    const models: string[] = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      models.push(body.model);
      if (body.model === 'gemini-helium') {
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'retry-after': '60' },
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
      });
    });
    const provider = createAiProvider({
      apiKey: 'test-key',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-helium',
      timeoutMs: 1000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const first = await provider.complete({ system: 's', user: 'u' });
    expect(first).toMatchObject({
      ok: true,
      provenance: { source: 'ai', model: 'gemini-3.1-flash-lite' },
    });
    expect(models).toEqual(['gemini-helium', 'gemini-3.1-flash-lite']);
    expect(provider.status?.()).toMatchObject({
      model: 'gemini-3.1-flash-lite',
      lastOutcome: 'success',
      lastHttpStatus: 200,
      lastErrorCode: null,
    });

    await provider.complete({ system: 's', user: 'u' });
    expect(models).toEqual(['gemini-helium', 'gemini-3.1-flash-lite', 'gemini-3.1-flash-lite']);
  });

  it('extracts safe error tokens from non-JSON quota responses and cools down limited models', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('RESOURCE_EXHAUSTED quota exceeded', { status: 429 }),
    );
    const provider = createAiProvider({
      apiKey: 'secret-test-key',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-helium',
      fallbackModels: ['gemini-3.1-flash-lite'],
      timeoutMs: 1000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(provider.complete({ system: 's', user: 'u' })).resolves.toMatchObject({
      ok: false,
      reason: 'provider_error',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const status = provider.status?.();
    expect(status).toMatchObject({
      lastOutcome: 'provider_error',
      lastHttpStatus: 429,
      lastErrorCode: 'RESOURCE_EXHAUSTED',
    });
    expect(JSON.stringify(status)).not.toContain('secret-test-key');

    await provider.complete({ system: 's', user: 'u' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('cools down a timed-out Gemini model and uses a fallback model on the next request', async () => {
    const models: string[] = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      models.push(body.model);
      if (body.model === 'gemini-helium') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
      });
    });
    const provider = createAiProvider({
      apiKey: 'test-key',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-helium',
      timeoutMs: 20,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(provider.complete({ system: 's', user: 'u' })).resolves.toMatchObject({
      ok: false,
      reason: 'timeout',
    });
    await expect(provider.complete({ system: 's', user: 'u' })).resolves.toMatchObject({
      ok: true,
      provenance: { model: 'gemini-3.1-flash-lite' },
    });
    expect(models).toEqual(['gemini-helium', 'gemini-3.1-flash-lite']);
  });

  it('does not fall back on authentication failures', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: 'invalid_api_key' } }), { status: 401 }),
    );
    const provider = createAiProvider({
      apiKey: 'test-key',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-helium',
      fallbackModels: ['gemini-3.1-flash-lite'],
      timeoutMs: 1000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(provider.complete({ system: 's', user: 'u' })).resolves.toMatchObject({
      ok: false,
      reason: 'provider_error',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(provider.status?.()).toMatchObject({
      lastHttpStatus: 401,
      lastErrorCode: 'invalid_api_key',
    });
  });

  it('maps non-2xx, invalid JSON, invalid content shapes, and fetch rejection to provider_error', async () => {
    const responses: Array<() => Promise<Response>> = [
      async () => new Response('nope', { status: 500 }),
      async () => new Response('not-json', { status: 200 }),
      async () => new Response(JSON.stringify({ choices: [] }), { status: 200 }),
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: '   ' } }] }), {
          status: 200,
        }),
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: 123 } }] }), {
          status: 200,
        }),
      async () => {
        throw new Error('network failure');
      },
    ];

    for (const response of responses) {
      const fetchImpl = vi.fn(response);
      const provider = createAiProvider({
        apiKey: 'test-key',
        baseUrl: 'https://ai.example.test/v1',
        model: 'test-model',
        timeoutMs: 1000,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });

      const result = await provider.complete({ system: 's', user: 'u' });
      expect(result).toEqual({
        ok: false,
        reason: 'provider_error',
        provenance: fallbackProvenance,
      });
    }
  });

  it('maps abort and timeout to timeout without throwing', async () => {
    const fetchImpl = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error('missing signal'));
            return;
          }

          const rejectAbort = (): void => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          };

          if (signal.aborted) {
            rejectAbort();
          } else {
            signal.addEventListener('abort', rejectAbort, { once: true });
          }
        }),
    );

    const provider = createAiProvider({
      apiKey: 'test-key',
      baseUrl: 'https://ai.example.test/v1',
      model: 'test-model',
      timeoutMs: 20,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const result = await provider.complete({ system: 's', user: 'u' });
    expect(result).toEqual({
      ok: false,
      reason: 'timeout',
      provenance: fallbackProvenance,
    });

    const hangingFetch = vi.fn(() => new Promise<Response>(() => undefined));
    const hangingProvider = createAiProvider({
      apiKey: 'test-key',
      baseUrl: 'https://ai.example.test/v1',
      model: 'test-model',
      timeoutMs: 20,
      fetchImpl: hangingFetch as unknown as typeof fetch,
    });

    await expect(hangingProvider.complete({ system: 's', user: 'u' })).resolves.toEqual({
      ok: false,
      reason: 'timeout',
      provenance: fallbackProvenance,
    });
  });
});

describe('deterministic moderation', () => {
  it('allows ordinary cricket chat', () => {
    expect(checkMessageDeterministic('What a six!')).toEqual({
      allowed: true,
      categories: [],
    });
    expect(checkMessageDeterministic('Great catch, this match is superb')).toEqual({
      allowed: true,
      categories: [],
    });
  });

  it('blocks abuse words on whole-word boundaries', () => {
    for (const text of [
      'Fuck this',
      'you idiot!',
      'That is STUPID',
      'kill the game',
      'I hate that',
    ]) {
      expect(checkMessageDeterministic(text)).toMatchObject({
        allowed: false,
        categories: ['abuse'],
      });
    }

    expect(checkMessageDeterministic('A classic innings')).toEqual({
      allowed: true,
      categories: [],
    });
  });

  it('blocks links, emails, and repeated character spam', () => {
    for (const text of [
      'visit https://example.com',
      'go to www.example.com',
      'mail me at fan@example.com',
      'aaaaaaaaaaaa',
    ]) {
      expect(checkMessageDeterministic(text)).toEqual({
        allowed: false,
        categories: ['spam'],
      });
    }

    expect(checkMessageDeterministic('aaaaaaaaaaa')).toEqual({
      allowed: true,
      categories: [],
    });
  });

  it('reports both categories when a message has abuse and spam', () => {
    expect(checkMessageDeterministic('fuck https://example.com')).toEqual({
      allowed: false,
      categories: ['abuse', 'spam'],
    });
  });
});

describe('AI moderation service', () => {
  it('rejects deterministically blocked text without calling the provider', async () => {
    const complete = vi.fn<AiProvider['complete']>();
    const service = createModerationService(fakeProvider({ complete }));

    const result = await service.moderate('fuck this');
    expect(result).toEqual({
      allowed: false,
      categories: ['abuse'],
      provenance: fallbackProvenance,
    });
    expect(complete).not.toHaveBeenCalled();
  });

  it('allows benign text with fallback provenance when AI is not configured', async () => {
    const complete = vi.fn<AiProvider['complete']>();
    const service = createModerationService(
      fakeProvider({
        isConfigured: () => false,
        provenance: () => fallbackProvenance,
        complete,
      }),
    );

    await expect(service.moderate('What a six!')).resolves.toEqual({
      allowed: true,
      categories: [],
      provenance: fallbackProvenance,
    });
    expect(complete).not.toHaveBeenCalled();
  });

  it('falls back to allowed when the provider fails or returns unparseable JSON', async () => {
    const completions: AiProvider['complete'][] = [
      async () => ({
        ok: false,
        reason: 'provider_error',
        provenance: fallbackProvenance,
      }),
      async () => ({ ok: true, text: 'not json', provenance: aiProvenance }),
      async () => ({
        ok: true,
        text: JSON.stringify({ allowed: 'yes', categories: [] }),
        provenance: aiProvenance,
      }),
      async () => ({
        ok: true,
        text: JSON.stringify({ allowed: true, categories: 'spam' }),
        provenance: aiProvenance,
      }),
    ];

    for (const complete of completions) {
      const service = createModerationService(fakeProvider({ complete }));
      await expect(service.moderate('What a six!')).resolves.toEqual({
        allowed: true,
        categories: [],
        provenance: fallbackProvenance,
      });
    }
  });

  it('uses AI decisions and sanitised categories with AI provenance', async () => {
    const rejectComplete = vi.fn<AiProvider['complete']>(async () => ({
      ok: true,
      text: JSON.stringify({
        allowed: false,
        categories: [
          ' abuse ',
          '',
          'spam',
          'harassment',
          'sexual',
          'hate',
          'extra',
          'a'.repeat(40),
        ],
      }),
      provenance: aiProvenance,
    }));
    const rejectService = createModerationService(fakeProvider({ complete: rejectComplete }));

    await expect(rejectService.moderate('benign text')).resolves.toEqual({
      allowed: false,
      categories: ['abuse', 'spam', 'harassment', 'sexual', 'hate'],
      provenance: aiProvenance,
    });
    expect(rejectComplete).toHaveBeenCalledTimes(1);
    expect(rejectComplete.mock.calls[0]?.[0]).toMatchObject({ user: 'benign text' });
    expect(rejectComplete.mock.calls[0]?.[0].system).toContain('JSON');

    const allowService = createModerationService(
      fakeProvider({
        complete: async () => ({
          ok: true,
          text: JSON.stringify({ allowed: true, categories: ['spam'] }),
          provenance: aiProvenance,
        }),
      }),
    );

    await expect(allowService.moderate('What a six!')).resolves.toEqual({
      allowed: true,
      categories: ['spam'],
      provenance: aiProvenance,
    });
  });
});

describe('sliding-window rate limiter', () => {
  it('limits per key, reports retryAfterSeconds, does not record rejected attempts, and expires sliding entries', () => {
    let now = 0;
    const limiter = createSlidingWindowRateLimiter({
      max: 2,
      windowMs: 10_000,
      now: () => now,
    });

    expect(limiter.consume('user-a')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    now = 6000;
    expect(limiter.consume('user-a')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    now = 7000;

    expect(limiter.consume('user-a')).toEqual({ allowed: false, retryAfterSeconds: 3 });
    expect(limiter.consume('user-a')).toEqual({ allowed: false, retryAfterSeconds: 3 });
    expect(limiter.consume('user-b')).toEqual({ allowed: true, retryAfterSeconds: 0 });

    now = 10_000;
    expect(limiter.consume('user-a')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.consume('user-a')).toEqual({ allowed: false, retryAfterSeconds: 6 });

    now = 15_999;
    expect(limiter.consume('user-a')).toEqual({ allowed: false, retryAfterSeconds: 1 });

    now = 16_000;
    expect(limiter.consume('user-a')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.consume('user-b')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.consume('user-b')).toEqual({ allowed: false, retryAfterSeconds: 1 });
  });
});
