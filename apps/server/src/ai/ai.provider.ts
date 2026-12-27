export type AiProvenance =
  | { source: 'ai'; provider: 'openai-compatible'; model: string }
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
  fetchImpl?: typeof fetch;
}

function fallbackProvenance(): AiProvenance {
  return { source: 'fallback', provider: 'deterministic', model: null };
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

function safeErrorCode(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null || !('error' in payload)) {
    return null;
  }

  const error = (payload as { error?: unknown }).error;
  if (typeof error === 'string') {
    return /^[A-Za-z0-9._-]{1,64}$/.test(error) ? error : null;
  }
  if (typeof error !== 'object' || error === null) {
    return null;
  }

  for (const key of ['code', 'status', 'type'] as const) {
    if (key in error) {
      const value = (error as Record<string, unknown>)[key];
      if (typeof value === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(value)) {
        return value;
      }
      if (typeof value === 'number' && Number.isFinite(value)) {
        return String(value);
      }
    }
  }
  return null;
}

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
  const geminiEffort = isGemini
    ? /helium/i.test(options.model)
      ? 'minimal'
      : /gemini-2\.5/i.test(options.model)
        ? 'none'
        : /gemini-[34]/i.test(options.model)
          ? 'low'
          : undefined
    : undefined;

  const status: AiStatus = {
    configured,
    provider: 'openai-compatible',
    model: options.model,
    baseUrlHost,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastOutcome: null,
    lastHttpStatus: null,
    lastErrorCode: null,
  };

  function aiProvenance(): AiProvenance {
    return { source: 'ai', provider: 'openai-compatible', model: options.model };
  }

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

  return {
    isConfigured(): boolean {
      return configured;
    },

    provenance(): AiProvenance {
      return configured ? aiProvenance() : fallbackProvenance();
    },

    status(): AiStatus {
      return { ...status };
    },

    async complete(request: AiCompletionRequest): Promise<AiCompletionResult> {
      if (!configured || apiKey === undefined) {
        recordFailure('not_configured');
        return {
          ok: false,
          reason: 'not_configured',
          provenance: fallbackProvenance(),
        };
      }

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

      const timeoutResult = (): AiCompletionResult => {
        recordFailure('timeout');
        return {
          ok: false,
          reason: 'timeout',
          provenance: fallbackProvenance(),
        };
      };

      const providerErrorResult = (
        httpStatus: number | null = null,
        errorCode: string | null = null,
      ): AiCompletionResult => {
        recordFailure('provider_error', httpStatus, errorCode);
        return {
          ok: false,
          reason: 'provider_error',
          provenance: fallbackProvenance(),
        };
      };

      try {
        const response = await Promise.race([
          fetchImpl(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              model: options.model,
              messages: [
                { role: 'system', content: request.system },
                { role: 'user', content: request.user },
              ],
              max_tokens: isGemini
                ? Math.max(request.maxTokens ?? 200, 1024)
                : (request.maxTokens ?? 200),
              temperature: request.temperature ?? 0.2,
              ...(geminiEffort ? { reasoning_effort: geminiEffort } : {}),
            }),
            signal: controller.signal,
          }),
          timeoutPromise,
        ]);

        if (timedOut || controller.signal.aborted) {
          return timeoutResult();
        }

        if (!response.ok) {
          let errorCode: string | null = null;
          try {
            const failurePayload: unknown = await Promise.race([response.json(), timeoutPromise]);
            errorCode = safeErrorCode(failurePayload);
          } catch {
            errorCode = null;
          }
          if (timedOut || controller.signal.aborted) {
            return timeoutResult();
          }
          return providerErrorResult(response.status, errorCode);
        }

        const payload: unknown = await Promise.race([response.json(), timeoutPromise]);

        if (timedOut || controller.signal.aborted) {
          return timeoutResult();
        }

        const text = extractCompletionText(payload);
        if (text === undefined) {
          return providerErrorResult(response.status, 'invalid_response');
        }

        status.lastAttemptAt = new Date().toISOString();
        status.lastSuccessAt = status.lastAttemptAt;
        status.lastOutcome = 'success';
        status.lastHttpStatus = response.status;
        status.lastErrorCode = null;

        return {
          ok: true,
          text,
          provenance: aiProvenance(),
        };
      } catch (error) {
        if (timedOut || controller.signal.aborted || isAbortError(error)) {
          return timeoutResult();
        }
        return providerErrorResult();
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    },
  };
}
