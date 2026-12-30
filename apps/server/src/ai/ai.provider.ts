export type AiProvenance =
  | { source: 'ai'; provider: 'openai-compatible'; model: string }
  | { source: 'provider'; provider: 'cricbuzz'; model: null }
  | { source: 'fallback'; provider: 'deterministic'; model: null };

export type AiCompletionResult =
  | { ok: true; text: string; provenance: AiProvenance }
  | {
      ok: false;
      reason: 'not_configured' | 'timeout' | 'provider_error';
      provenance: AiProvenance;
    };

export interface AiStatus {
  configured: boolean;
  provider: 'openai-compatible';
  model: string | null;
  baseUrlHost: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastOutcome: 'success' | 'timeout' | 'provider_error' | 'not_configured' | null;
  lastHttpStatus: number | null;
  lastErrorCode: string | null;
}

export interface AiCompletionRequest {
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
}

export interface AiProvider {
  complete(request: AiCompletionRequest): Promise<AiCompletionResult>;
  provenance(): AiProvenance;
  isConfigured(): boolean;
  status?(): AiStatus;
}

export interface CreateAiProviderOptions {
  apiKey?: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  fallbackModels?: string[];
  fetchImpl?: typeof fetch;
}

const GEMINI_FALLBACK_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.8-flash'];
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const TIMEOUT_COOLDOWN_MS = 15_000;
const MODEL_MISSING_COOLDOWN_MS = 5 * 60_000;
const MAX_COOLDOWN_MS = 5 * 60_000;
const SAFE_ERROR_TOKEN = /^[A-Za-z0-9._-]{1,64}$/;
const ERROR_TOKEN_PATTERN =
  /\b(?:RESOURCE_EXHAUSTED|rate_limit_exceeded|quota_exceeded|too_many_requests|invalid_api_key|API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED|NOT_FOUND|UNAVAILABLE|INTERNAL)\b/i;

function fallbackProvenance(): AiProvenance {
  return { source: 'fallback', provider: 'deterministic', model: null };
}

function aiProvenance(model: string): AiProvenance {
  return { source: 'ai', provider: 'openai-compatible', model };
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) {
    return false;
  }
  return error.name === 'AbortError' || error.name === 'TimeoutError';
}

function extractCompletionText(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null || !('choices' in payload)) {
    return undefined;
  }

  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return undefined;
  }

  const first = choices[0];
  if (typeof first !== 'object' || first === null || !('message' in first)) {
    return undefined;
  }

  const message = (first as { message?: unknown }).message;
  if (typeof message !== 'object' || message === null || !('content' in message)) {
    return undefined;
  }

  const content = (message as { content?: unknown }).content;
  if (typeof content !== 'string') {
    return undefined;
  }

  const trimmed = content.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function safeCodeToken(value: unknown): string | null {
  return typeof value === 'string' && SAFE_ERROR_TOKEN.test(value) ? value : null;
}

function errorCodeFromRecord(record: Record<string, unknown>): string | null {
  for (const key of ['code', 'type', 'status'] as const) {
    const token = safeCodeToken(record[key]);
    if (token) return token;
  }
  for (const key of ['code', 'status'] as const) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
  }
  return null;
}

function safeErrorCode(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) {
    return null;
  }

  if ('error' in payload) {
    const error = (payload as { error?: unknown }).error;
    if (typeof error === 'string') {
      return safeCodeToken(error);
    }
    if (typeof error === 'object' && error !== null) {
      const code = errorCodeFromRecord(error as Record<string, unknown>);
      if (code) return code;
    }
  }

  return errorCodeFromRecord(payload as Record<string, unknown>);
}

function safeErrorCodeFromBody(bodyText: string, httpStatus: number): string {
  if (bodyText.trim().length > 0) {
    try {
      const payload: unknown = JSON.parse(bodyText);
      const code = safeErrorCode(payload);
      if (code) return code;
    } catch {
      // Fall through to a bounded text scan.
    }
    const match = ERROR_TOKEN_PATTERN.exec(bodyText.slice(0, 4096));
    if (match) return match[0];
  }
  return `HTTP_${httpStatus}`;
}

function parseRetryAfterMs(response: Response): number | undefined {
  let header: string | null = null;
  try {
    header = response.headers?.get('retry-after') ?? null;
  } catch {
    header = null;
  }
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_COOLDOWN_MS, Math.max(5_000, Math.round(seconds * 1000)));
  }
  const retryAt = Date.parse(header);
  if (Number.isFinite(retryAt)) {
    const delta = retryAt - Date.now();
    if (delta > 0) return Math.min(MAX_COOLDOWN_MS, Math.max(5_000, delta));
  }
  return undefined;
}

async function readResponseText(response: Response): Promise<string> {
  if (typeof response.text === 'function') {
    return response.text();
  }
  return JSON.stringify(await response.json());
}

type AttemptResult =
  | { ok: true; text: string; httpStatus: number }
  | {
      ok: false;
      reason: 'timeout' | 'provider_error';
      httpStatus: number | null;
      errorCode: string | null;
      retryAfterMs?: number;
    };

export function createAiProvider(options: CreateAiProviderOptions): AiProvider {
  const apiKey = options.apiKey?.trim();
  const configured = typeof apiKey === 'string' && apiKey.length > 0;
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  let baseUrlHost: string | null = null;
  try {
    baseUrlHost = new URL(options.baseUrl).host;
  } catch {
    baseUrlHost = null;
  }
  const isGemini = baseUrlHost === 'generativelanguage.googleapis.com';
  const configuredModel = options.model;
  const fallbackModels = options.fallbackModels ?? (isGemini ? GEMINI_FALLBACK_MODELS : []);
  const modelCandidates = [
    ...new Set([configuredModel, ...fallbackModels].filter((model) => model.length > 0)),
  ];
  const cooldowns = new Map<string, number>();
  let preferredModel = configuredModel;

  function geminiEffortFor(model: string): string | undefined {
    if (!isGemini) return undefined;
    if (/helium/i.test(model)) return 'minimal';
    if (/gemini-2\.5/i.test(model)) return 'none';
    if (/gemini-[34]/i.test(model)) return 'low';
    return undefined;
  }

  const status: AiStatus = {
    configured,
    provider: 'openai-compatible',
    model: configuredModel,
    baseUrlHost,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastOutcome: null,
    lastHttpStatus: null,
    lastErrorCode: null,
  };

  function recordFailure(
    outcome: 'timeout' | 'provider_error' | 'not_configured',
    httpStatus: number | null = null,
    errorCode: string | null = null,
  ): void {
    status.lastAttemptAt = new Date().toISOString();
    status.lastOutcome = outcome;
    status.lastHttpStatus = httpStatus;
    status.lastErrorCode = errorCode;
  }

  async function attemptModel(model: string, request: AiCompletionRequest): Promise<AttemptResult> {
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error('AI request timed out'));
      }, options.timeoutMs);
    });

    const timeoutFailure = (): AttemptResult => ({
      ok: false,
      reason: 'timeout',
      httpStatus: null,
      errorCode: null,
    });

    try {
      const effort = geminiEffortFor(model);
      const response = await Promise.race([
        fetchImpl(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey ?? ''}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: request.system },
              { role: 'user', content: request.user },
            ],
            max_tokens: isGemini
              ? Math.max(request.maxTokens ?? 200, 1024)
              : (request.maxTokens ?? 200),
            temperature: request.temperature ?? 0.2,
            ...(effort ? { reasoning_effort: effort } : {}),
          }),
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);

      if (timedOut || controller.signal.aborted) {
        return timeoutFailure();
      }

      if (!response.ok) {
        let errorCode: string | null = null;
        try {
          const bodyText = await Promise.race([readResponseText(response), timeoutPromise]);
          if (timedOut || controller.signal.aborted) return timeoutFailure();
          errorCode = safeErrorCodeFromBody(bodyText, response.status);
        } catch {
          if (timedOut || controller.signal.aborted) return timeoutFailure();
          errorCode = `HTTP_${response.status}`;
        }
        return {
          ok: false,
          reason: 'provider_error',
          httpStatus: response.status,
          errorCode,
          ...(response.status === 429 ? { retryAfterMs: parseRetryAfterMs(response) } : {}),
        };
      }

      let bodyText: string;
      try {
        bodyText = await Promise.race([readResponseText(response), timeoutPromise]);
      } catch (error) {
        if (timedOut || controller.signal.aborted || isAbortError(error)) {
          return timeoutFailure();
        }
        return {
          ok: false,
          reason: 'provider_error',
          httpStatus: response.status,
          errorCode: 'invalid_response',
        };
      }
      if (timedOut || controller.signal.aborted) {
        return timeoutFailure();
      }

      let payload: unknown;
      try {
        payload = JSON.parse(bodyText);
      } catch {
        return {
          ok: false,
          reason: 'provider_error',
          httpStatus: response.status,
          errorCode: 'invalid_response',
        };
      }

      const text = extractCompletionText(payload);
      if (text === undefined) {
        return {
          ok: false,
          reason: 'provider_error',
          httpStatus: response.status,
          errorCode: 'invalid_response',
        };
      }

      return { ok: true, text, httpStatus: response.status };
    } catch (error) {
      if (timedOut || controller.signal.aborted || isAbortError(error)) {
        return timeoutFailure();
      }
      return { ok: false, reason: 'provider_error', httpStatus: null, errorCode: null };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  async function completeOnce(completionRequest: AiCompletionRequest): Promise<AiCompletionResult> {
    if (!configured || apiKey === undefined) {
      recordFailure('not_configured');
      return {
        ok: false,
        reason: 'not_configured',
        provenance: fallbackProvenance(),
      };
    }

    const now = Date.now();
    const orderedModels = [
      ...new Set([preferredModel, configuredModel, ...modelCandidates]),
    ].filter((model) => model.length > 0);
    const availableModels = orderedModels.filter((model) => (cooldowns.get(model) ?? 0) <= now);

    if (availableModels.length === 0) {
      recordFailure(
        'provider_error',
        status.lastHttpStatus,
        status.lastErrorCode ?? 'rate_limited',
      );
      return {
        ok: false,
        reason: 'provider_error',
        provenance: fallbackProvenance(),
      };
    }

    let lastFailure: Extract<AttemptResult, { ok: false }> | undefined;

    for (const model of availableModels) {
      const result = await attemptModel(model, completionRequest);
      status.model = model;
      if (result.ok) {
        preferredModel = model;
        cooldowns.delete(model);
        status.lastAttemptAt = new Date().toISOString();
        status.lastSuccessAt = status.lastAttemptAt;
        status.lastOutcome = 'success';
        status.lastHttpStatus = result.httpStatus;
        status.lastErrorCode = null;
        return {
          ok: true,
          text: result.text,
          provenance: aiProvenance(model),
        };
      }

      lastFailure = result;
      status.lastAttemptAt = new Date().toISOString();
      status.lastOutcome = result.reason;
      status.lastHttpStatus = result.httpStatus;
      status.lastErrorCode = result.errorCode;

      if (result.reason === 'timeout') {
        cooldowns.set(model, Date.now() + TIMEOUT_COOLDOWN_MS);
      } else if (result.reason === 'provider_error' && result.httpStatus === 429) {
        cooldowns.set(model, Date.now() + (result.retryAfterMs ?? RATE_LIMIT_COOLDOWN_MS));
      } else if (result.reason === 'provider_error' && result.httpStatus === 404) {
        cooldowns.set(model, Date.now() + MODEL_MISSING_COOLDOWN_MS);
      }

      const canFallback =
        result.reason === 'provider_error' &&
        (result.httpStatus === 429 || result.httpStatus === 404 || result.httpStatus === 503);
      if (!canFallback) {
        break;
      }
    }

    return {
      ok: false,
      reason: lastFailure?.reason ?? 'provider_error',
      provenance: fallbackProvenance(),
    };
  }

  let queue: Promise<void> = Promise.resolve();

  return {
    isConfigured(): boolean {
      return configured;
    },

    provenance(): AiProvenance {
      return configured ? aiProvenance(preferredModel) : fallbackProvenance();
    },

    status(): AiStatus {
      return { ...status };
    },

    complete(completionRequest: AiCompletionRequest): Promise<AiCompletionResult> {
      const run = queue.then(
        () => completeOnce(completionRequest),
        () => completeOnce(completionRequest),
      );
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}
