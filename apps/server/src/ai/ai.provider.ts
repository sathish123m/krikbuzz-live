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

export function createAiProvider(options: CreateAiProviderOptions): AiProvider {
  const apiKey = options.apiKey?.trim();
  const configured = typeof apiKey === 'string' && apiKey.length > 0;
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;

  function aiProvenance(): AiProvenance {
    return { source: 'ai', provider: 'openai-compatible', model: options.model };
  }

  return {
    isConfigured(): boolean {
      return configured;
    },

    provenance(): AiProvenance {
      return configured ? aiProvenance() : fallbackProvenance();
    },

    async complete(request: AiCompletionRequest): Promise<AiCompletionResult> {
      if (!configured || apiKey === undefined) {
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

      const timeoutResult = (): AiCompletionResult => ({
        ok: false,
        reason: 'timeout',
        provenance: fallbackProvenance(),
      });

      const providerErrorResult = (): AiCompletionResult => ({
        ok: false,
        reason: 'provider_error',
        provenance: fallbackProvenance(),
      });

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
              max_tokens: request.maxTokens ?? 200,
              temperature: request.temperature ?? 0.2,
            }),
            signal: controller.signal,
          }),
          timeoutPromise,
        ]);

        if (timedOut || controller.signal.aborted) {
          return timeoutResult();
        }

        if (!response.ok) {
          return providerErrorResult();
        }

        const payload: unknown = await Promise.race([response.json(), timeoutPromise]);

        if (timedOut || controller.signal.aborted) {
          return timeoutResult();
        }

        const text = extractCompletionText(payload);
        if (text === undefined) {
          return providerErrorResult();
        }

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
