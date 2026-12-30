import { z } from 'zod';
import type { ProviderBallInput } from './provider-sync.js';
import type { MappedProviderFixture } from './provider-types.js';

const CRICBUZZ_COMMENTARY_URL = 'https://www.cricbuzz.com/api/mcenter';
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CRICBUZZ_EPOCH_MS = Date.UTC(2026, 0, 1);
const FALLBACK_BALL_ID_BASE = 1_000_000_000;
const MAX_POSTGRES_INT = 2_147_483_647;
const MAX_COMMENTARY_LENGTH = 1000;

const formatGroupSchema = z.object({
  formatId: z.array(z.string()).nullish(),
  formatValue: z.array(z.string()).nullish(),
});

const strikerSchema = z
  .object({
    batName: z.string().nullish(),
    batShortName: z.string().nullish(),
    playerName: z.string().nullish(),
  })
  .nullish();

const bowlerSchema = z
  .object({
    bowlName: z.string().nullish(),
    bowlShortName: z.string().nullish(),
    playerName: z.string().nullish(),
  })
  .nullish();

const commentaryEntrySchema = z.object({
  commText: z.string().nullish(),
  timestamp: z.number().finite().nullish(),
  overNumber: z.number().finite().nullish(),
  inningsId: z.number().int().positive().nullish(),
  event: z.string().nullish(),
  legalRuns: z.number().int().nonnegative().nullish(),
  totalRuns: z.number().int().nonnegative().nullish(),
  batsmanStriker: strikerSchema,
  batsmanDetails: strikerSchema,
  bowlerStriker: bowlerSchema,
  bowlerDetails: bowlerSchema,
  commentaryFormats: z.record(z.string(), formatGroupSchema).nullish(),
});

const commentaryResponseSchema = z.object({
  commentary: z.array(
    z.object({
      inningsId: z.number().int().positive().nullish(),
      commentaryList: z.array(commentaryEntrySchema),
    }),
  ),
});

type CommentaryEntry = z.infer<typeof commentaryEntrySchema>;

interface CandidateDelivery {
  ball: Omit<ProviderBallInput, 'providerBallId'>;
  timestamp: number | null;
  order: number;
}

function firstNonEmpty(...values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function formatValues(entry: CommentaryEntry): string[] {
  const values: string[] = [];
  for (const group of Object.values(entry.commentaryFormats ?? {})) {
    for (const value of group.formatValue ?? []) {
      if (typeof value === 'string' && value.trim()) values.push(value.trim());
    }
  }
  return values;
}

function expandCommentaryText(entry: CommentaryEntry): string {
  const replacements = new Map<string, string>();
  for (const group of Object.values(entry.commentaryFormats ?? {})) {
    const ids = group.formatId ?? [];
    const values = group.formatValue ?? [];
    for (let index = 0; index < ids.length; index += 1) {
      const id = ids[index];
      if (id) replacements.set(id, values[index] ?? '');
    }
  }

  const text = (entry.commText ?? '').replace(/B\d+\$/g, (placeholder) => {
    return replacements.get(placeholder) ?? '';
  });
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_COMMENTARY_LENGTH);
}

function outcomeSegment(expanded: string): string {
  const firstComma = expanded.indexOf(',');
  return (firstComma === -1 ? '' : expanded.slice(firstComma + 1)).trim();
}

function looksLikeDismissalDetail(value: string): boolean {
  const text = value.trim();
  if (!text || text.length > 140 || /^(?:out|not out)$/i.test(text)) return false;
  if (!/\d+\(\d+\)/.test(text)) return false;
  return /\s(?:c\s*(?:and|&)\s*b\b|c\s+|b\s+|lbw\b|st\s+|run[\s-]?out\b|retired\b|hit wicket\b|obstructing\b|handled\b|timed out\b|absent\b)/i.test(
    text,
  );
}

function parseDismissal(
  detail: string | undefined,
  strikerName: string,
  expanded: string,
): { dismissedBatter: string; dismissalType: string } {
  if (detail) {
    const stripped = detail
      .replace(/\s+\d+\(\d+\).*$/, '')
      .replace(/\s*\[[^\]]*\]\s*$/, '')
      .trim();
    const marker =
      /\s(c\s*(?:and|&)\s*b\b|c\s+|b\s+|lbw\b|st\s+|run[\s-]?out\b|hit wicket\b|retired hurt\b|retired\b|obstructing\b|handled\b|timed out\b|absent\b)/i.exec(
        stripped,
      );
    if (marker) {
      const name = stripped.slice(0, marker.index).trim() || strikerName;
      const rest = stripped.slice(marker.index).trim().toLowerCase();
      let type = 'out';
      if (/^c\s*(?:and|&)\s*b\b/.test(rest)) type = 'caught and bowled';
      else if (/^c\s+/.test(rest)) type = 'caught';
      else if (/^st\s+/.test(rest)) type = 'stumped';
      else if (/^lbw\b/.test(rest)) type = 'lbw';
      else if (/^b\s+/.test(rest)) type = 'bowled';
      else if (/^run[\s-]?out\b/.test(rest)) type = 'run out';
      else if (/^hit wicket\b/.test(rest)) type = 'hit wicket';
      else if (/^retired hurt\b/.test(rest)) type = 'retired hurt';
      else if (/^retired\b/.test(rest)) type = 'retired';
      else if (/^obstructing\b/.test(rest)) type = 'obstructing the field';
      else if (/^handled\b/.test(rest)) type = 'handled the ball';
      else if (/^timed out\b/.test(rest)) type = 'timed out';
      else if (/^absent\b/.test(rest)) type = 'absent';

      return {
        dismissedBatter: name.slice(0, 80),
        dismissalType: type.slice(0, 32),
      };
    }
  }

  const lower = expanded.toLowerCase();
  let type = 'out';
  if (/\bcaught and bowled\b|\bc\s*&\s*b\b/.test(lower)) type = 'caught and bowled';
  else if (/\bcaught\b/.test(lower)) type = 'caught';
  else if (/\bbowled\b/.test(lower)) type = 'bowled';
  else if (/\blbw\b/.test(lower)) type = 'lbw';
  else if (/\bstumped\b/.test(lower)) type = 'stumped';
  else if (/\brun[\s-]?out\b/.test(lower)) type = 'run out';
  else if (/\bhit wicket\b/.test(lower)) type = 'hit wicket';

  return {
    dismissedBatter: strikerName.slice(0, 80),
    dismissalType: type,
  };
}

function providerBallIdFromTimestamp(timestamp: number | null): number | null {
  if (timestamp === null || !Number.isFinite(timestamp)) return null;
  const offset = Math.floor((timestamp - CRICBUZZ_EPOCH_MS) / 100);
  if (offset > 0 && offset <= MAX_POSTGRES_INT) return offset;
  return null;
}

function mapEntry(
  entry: CommentaryEntry,
  innings: number,
  order: number,
): CandidateDelivery | null {
  const overNumber = entry.overNumber;
  if (overNumber === null || overNumber === undefined || !Number.isFinite(overNumber)) {
    return null;
  }
  if (overNumber <= 0) return null;

  const over = Math.floor(overNumber + 1e-9);
  const rawBall = Math.round((overNumber - over) * 10);
  const ballInOver = Math.min(9, Math.max(1, rawBall));

  const expanded = expandCommentaryText(entry);
  const values = formatValues(entry);
  const outcome = outcomeSegment(expanded);
  const isWide =
    values.some((value) => /^(?:\d+\s+)?wides?$/i.test(value)) ||
    /^(?:\d+\s+)?wides?\b/i.test(outcome);
  const isNoBall =
    values.some((value) => /^no\s*balls?$/i.test(value)) || /^no\s*balls?\b/i.test(outcome);
  const totalRuns = Math.max(0, entry.totalRuns ?? 0);
  const runsOffBat = isWide
    ? 0
    : Math.min(
        totalRuns,
        Math.max(0, entry.legalRuns ?? (isNoBall ? Math.max(0, totalRuns - 1) : totalRuns)),
      );
  const extraRuns = isWide ? totalRuns : totalRuns - runsOffBat;
  const isLegal = !isWide && !isNoBall;

  const eventTokens = (entry.event ?? '')
    .split(',')
    .map((token) => token.trim().toUpperCase())
    .filter(Boolean);
  const hasOutFormat = values.some((value) => value.trim().toLowerCase() === 'out');
  const isWicket =
    eventTokens.some((token) => token.includes('WICKET') || token === 'RUNOUT') || hasOutFormat;
  const strikerName =
    firstNonEmpty(
      entry.batsmanStriker?.batName,
      entry.batsmanStriker?.batShortName,
      entry.batsmanStriker?.playerName,
      entry.batsmanDetails?.batName,
      entry.batsmanDetails?.batShortName,
      entry.batsmanDetails?.playerName,
    ) ?? 'Batter';
  const bowlerName =
    firstNonEmpty(
      entry.bowlerStriker?.bowlName,
      entry.bowlerStriker?.bowlShortName,
      entry.bowlerStriker?.playerName,
      entry.bowlerDetails?.bowlName,
      entry.bowlerDetails?.bowlShortName,
      entry.bowlerDetails?.playerName,
    ) ?? 'Bowler';
  const dismissal = isWicket
    ? parseDismissal(
        values.find((value) => looksLikeDismissalDetail(value)),
        strikerName,
        expanded,
      )
    : null;

  return {
    ball: {
      innings,
      over,
      ballInOver,
      batter: strikerName.slice(0, 80),
      bowler: bowlerName.slice(0, 80),
      runsOffBat,
      extraRuns,
      isLegal,
      isWicket,
      dismissedBatter: dismissal?.dismissedBatter ?? null,
      dismissalType: dismissal?.dismissalType ?? null,
      commentary: expanded || null,
    },
    timestamp:
      entry.timestamp !== null && entry.timestamp !== undefined && Number.isFinite(entry.timestamp)
        ? entry.timestamp
        : null,
    order,
  };
}

function assignProviderBallIds(candidates: CandidateDelivery[]): ProviderBallInput[] {
  const ordered = [...candidates].sort((left, right) => {
    if (left.ball.innings !== right.ball.innings) {
      return left.ball.innings - right.ball.innings;
    }
    const leftTime = left.timestamp ?? left.order;
    const rightTime = right.timestamp ?? right.order;
    if (leftTime !== rightTime) return leftTime - rightTime;
    return left.order - right.order;
  });

  let lastId = 0;
  return ordered.map((candidate, index) => {
    let id = providerBallIdFromTimestamp(candidate.timestamp);
    if (id === null) {
      id = FALLBACK_BALL_ID_BASE + candidate.ball.innings * 1_000_000 + (index % 1_000_000);
    }
    if (id <= lastId) id = Math.min(MAX_POSTGRES_INT, lastId + 1);
    lastId = id;
    return { providerBallId: id, ...candidate.ball };
  });
}

function normaliseCombinedDeliveries(deliveries: ProviderBallInput[]): ProviderBallInput[] {
  const ordered = [...deliveries].sort(
    (left, right) =>
      left.innings - right.innings ||
      left.over - right.over ||
      left.ballInOver - right.ballInOver ||
      left.providerBallId - right.providerBallId,
  );
  const usedIds = new Set<number>();
  const result: ProviderBallInput[] = [];

  for (const delivery of ordered) {
    if (usedIds.has(delivery.providerBallId)) continue;
    usedIds.add(delivery.providerBallId);
    result.push(delivery);
  }

  return result;
}

function normalisePersonName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

function personSurname(name: string): string {
  const parts = normalisePersonName(name).replace(/[.'’]/g, '').split(' ');
  return parts[parts.length - 1] ?? '';
}

/**
 * Cricbuzz dismissal summaries sometimes abbreviate a batter to a surname
 * ("Bancroft c ...") while striker fields use the full name. Resolve those
 * to the batter lines already present in the innings so scorecards do not
 * split one player into two entries.
 */
function canonicaliseDismissedBatters(candidates: CandidateDelivery[]): void {
  const known = new Map<string, string>();
  for (const candidate of candidates) {
    const key = normalisePersonName(candidate.ball.batter);
    if (key && !known.has(key)) known.set(key, candidate.ball.batter);
  }
  const knownNames = [...known.values()];

  for (const candidate of candidates) {
    const raw = candidate.ball.dismissedBatter;
    if (!candidate.ball.isWicket || !raw) continue;

    const key = normalisePersonName(raw);
    let resolved = known.get(key);
    if (!resolved) {
      const surname = personSurname(raw);
      const matches = knownNames.filter((name) => personSurname(name) === surname);
      if (matches.length === 1) {
        resolved = matches[0];
      } else if (matches.length > 1) {
        resolved =
          matches.find(
            (name) => normalisePersonName(name) === normalisePersonName(candidate.ball.batter),
          ) ?? raw;
      }
    }
    candidate.ball.dismissedBatter = (resolved ?? raw).slice(0, 80);
  }
}

export function parseCricbuzzCommentary(
  payload: unknown,
  fallbackInnings = 1,
): ProviderBallInput[] {
  const parsed = commentaryResponseSchema.safeParse(payload);
  if (!parsed.success) throw new Error('Cricbuzz commentary payload invalid');

  const candidates: CandidateDelivery[] = [];
  let order = 0;

  for (const block of parsed.data.commentary) {
    const blockInnings = block.inningsId ?? fallbackInnings;
    for (const entry of block.commentaryList) {
      order += 1;
      const innings = entry.inningsId ?? blockInnings;
      const mapped = mapEntry(entry, innings, order);
      if (mapped) candidates.push(mapped);
    }
  }

  canonicaliseDismissedBatters(candidates);
  return assignProviderBallIds(candidates);
}

export interface CricbuzzDeliveryLoaderOptions {
  concurrency?: number;
  timeoutMs?: number;
}

export function createCricbuzzDeliveryLoader(options: CricbuzzDeliveryLoaderOptions = {}) {
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 4));
  const timeoutMs = options.timeoutMs ?? 8_000;
  const cachedDeliveries = new Map<string, ProviderBallInput[]>();
  const finalisedInnings = new Set<string>();
  const previousLatestInnings = new Map<number, number>();

  return async function loadDeliveries(
    request: typeof fetch,
    fixtures: readonly MappedProviderFixture[],
  ): Promise<Map<string, ProviderBallInput[]>> {
    const result = new Map<string, ProviderBallInput[]>();
    const tasks: Array<{
      fixture: MappedProviderFixture;
      innings: number;
      cacheKey: string;
      finaliseAfterFetch: boolean;
    }> = [];
    const activeProviderIds = new Set(
      fixtures.map((fixture) => fixture.providerFixture.providerId),
    );

    for (const key of cachedDeliveries.keys()) {
      const providerId = Number(key.split(':')[0]);
      if (!activeProviderIds.has(providerId)) {
        cachedDeliveries.delete(key);
        finalisedInnings.delete(key);
      }
    }
    for (const providerId of previousLatestInnings.keys()) {
      if (!activeProviderIds.has(providerId)) previousLatestInnings.delete(providerId);
    }

    for (const item of fixtures) {
      const providerId = item.providerFixture.providerId;
      const inningsNumbers = [
        ...new Set(
          item.fixture.innings
            .map((innings) => innings.number)
            .filter((number) => Number.isInteger(number) && number >= 1),
        ),
      ].sort((left, right) => left - right);
      if (inningsNumbers.length === 0) {
        inningsNumbers.push(Math.max(1, item.providerFixture.currentInnings));
      }
      const latestInnings = Math.max(...inningsNumbers);
      const previousLatest = previousLatestInnings.get(providerId);

      for (const innings of inningsNumbers.slice(0, 4)) {
        const cacheKey = `${providerId}:${innings}`;
        const cached = cachedDeliveries.get(cacheKey);

        if (innings < latestInnings && finalisedInnings.has(cacheKey) && cached) {
          result.set(item.fixture.id, [...(result.get(item.fixture.id) ?? []), ...cached]);
          continue;
        }

        const transition =
          innings < latestInnings &&
          previousLatest !== undefined &&
          previousLatest === innings &&
          cached !== undefined;
        const fetchRequired =
          innings === latestInnings ||
          !cached ||
          transition ||
          (innings < latestInnings && !finalisedInnings.has(cacheKey));

        if (!fetchRequired && cached) {
          result.set(item.fixture.id, [...(result.get(item.fixture.id) ?? []), ...cached]);
          continue;
        }

        tasks.push({
          fixture: item,
          innings,
          cacheKey,
          finaliseAfterFetch: innings < latestInnings,
        });
        if (cached) {
          result.set(item.fixture.id, [...(result.get(item.fixture.id) ?? []), ...cached]);
        }
      }

      previousLatestInnings.set(providerId, latestInnings);
    }

    let nextTask = 0;
    async function worker(): Promise<void> {
      while (nextTask < tasks.length) {
        const task = tasks[nextTask];
        nextTask += 1;
        if (!task) return;
        const { fixture, innings, cacheKey, finaliseAfterFetch } = task;
        const providerId = fixture.providerFixture.providerId;

        try {
          const response = await request(
            `${CRICBUZZ_COMMENTARY_URL}/${providerId}/full-commentary/${innings}`,
            {
              signal: AbortSignal.timeout(timeoutMs),
              redirect: 'error',
              headers: {
                accept: 'application/json, text/plain, */*',
                'accept-language': 'en-US,en;q=0.9',
                referer: 'https://www.cricbuzz.com/',
                'user-agent': BROWSER_USER_AGENT,
              },
            },
          );
          if (!response.ok) throw new Error(`Cricbuzz commentary unavailable (${response.status})`);
          const parsed = parseCricbuzzCommentary(await response.json(), innings);
          cachedDeliveries.set(cacheKey, parsed);

          const existing = result.get(fixture.fixture.id) ?? [];
          const withoutInnings = existing.filter((delivery) => delivery.innings !== innings);
          result.set(fixture.fixture.id, [...withoutInnings, ...parsed]);
          if (finaliseAfterFetch) finalisedInnings.add(cacheKey);
        } catch {
          // A failed innings/request must not hide official totals or other matches.
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()));

    for (const [fixtureId, deliveries] of result) {
      result.set(fixtureId, normaliseCombinedDeliveries(deliveries));
    }

    return result;
  };
}

export const loadCricbuzzDeliveries = createCricbuzzDeliveryLoader();
