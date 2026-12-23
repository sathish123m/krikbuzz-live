import type { AiProvider, AiProvenance } from '../../ai/ai.provider.js';

export interface DeterministicModerationResult {
  allowed: boolean;
  categories: string[];
}

export interface ModerationResult {
  allowed: boolean;
  categories: string[];
  provenance: AiProvenance;
}

export interface ModerationService {
  moderate(text: string): Promise<ModerationResult>;
}

const ABUSE_WORDS = [
  'fuck',
  'shit',
  'bitch',
  'bastard',
  'asshole',
  'idiot',
  'stupid',
  'hate',
  'kill',
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const ABUSE_PATTERN = new RegExp(`\\b(?:${ABUSE_WORDS.map(escapeRegExp).join('|')})\\b`, 'i');
const URL_PATTERN = /(?:https?:\/\/|www\.)/i;
const EMAIL_PATTERN = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const REPEATED_CHARACTER_PATTERN = /(.)\1{11,}/;

const MODERATION_SYSTEM_PROMPT =
  'You are a moderation classifier for cricket fan chat. Return ONLY JSON with the shape ' +
  '{"allowed": boolean, "categories": string[]}. Reject abuse, hate, harassment, sexual content, ' +
  'and spam. Do not include any other text.';

function fallbackProvenance(): AiProvenance {
  return { source: 'fallback', provider: 'deterministic', model: null };
}

function normaliseText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function checkMessageDeterministic(text: string): DeterministicModerationResult {
  const normalised = normaliseText(text);
  const categories: string[] = [];

  if (ABUSE_PATTERN.test(normalised)) {
    categories.push('abuse');
  }

  if (
    URL_PATTERN.test(normalised) ||
    EMAIL_PATTERN.test(normalised) ||
    REPEATED_CHARACTER_PATTERN.test(normalised)
  ) {
    categories.push('spam');
  }

  return { allowed: categories.length === 0, categories };
}

function parseAiModeration(text: string): { allowed: boolean; categories: string[] } | undefined {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return undefined;
  }

  if (!('allowed' in parsed) || typeof parsed.allowed !== 'boolean') {
    return undefined;
  }

  if (
    !('categories' in parsed) ||
    !Array.isArray(parsed.categories) ||
    !parsed.categories.every((category): category is string => typeof category === 'string')
  ) {
    return undefined;
  }

  return { allowed: parsed.allowed, categories: parsed.categories };
}

function sanitiseCategories(categories: string[]): string[] {
  return categories
    .map((category) => category.trim())
    .filter((category) => category.length > 0)
    .slice(0, 5)
    .map((category) => category.slice(0, 32));
}

export function createModerationService(aiProvider: AiProvider): ModerationService {
  return {
    async moderate(text: string): Promise<ModerationResult> {
      const deterministic = checkMessageDeterministic(text);

      if (!deterministic.allowed) {
        return {
          allowed: false,
          categories: deterministic.categories,
          provenance: fallbackProvenance(),
        };
      }

      if (!aiProvider.isConfigured()) {
        return {
          allowed: true,
          categories: [],
          provenance: fallbackProvenance(),
        };
      }

      let completion: Awaited<ReturnType<AiProvider['complete']>>;

      try {
        completion = await aiProvider.complete({
          system: MODERATION_SYSTEM_PROMPT,
          user: text,
        });
      } catch {
        return {
          allowed: true,
          categories: [],
          provenance: fallbackProvenance(),
        };
      }

      if (!completion.ok) {
        return {
          allowed: true,
          categories: [],
          provenance: fallbackProvenance(),
        };
      }

      const parsed = parseAiModeration(completion.text);
      if (!parsed) {
        return {
          allowed: true,
          categories: [],
          provenance: fallbackProvenance(),
        };
      }

      return {
        allowed: parsed.allowed,
        categories: sanitiseCategories(parsed.categories),
        provenance: completion.provenance,
      };
    },
  };
}
