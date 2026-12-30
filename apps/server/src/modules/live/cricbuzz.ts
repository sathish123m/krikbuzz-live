import { z } from 'zod';
import { createCricbuzzDeliveryLoader } from './cricbuzz-deliveries.js';
import { inferOversPerInnings } from './provider-sync.js';
import type { LiveFixtureProvider, MappedProviderFixture } from './provider-types.js';

const CRICBUZZ_LIVE_URL = 'https://www.cricbuzz.com/cricket-match/live-scores';

const teamSchema = z.object({
  teamId: z.coerce.number().int().optional(),
  teamName: z.string().trim().min(1),
});

const venueSchema = z
  .object({
    ground: z.string().trim().min(1).nullish(),
    city: z.string().trim().min(1).nullish(),
  })
  .nullish();

const matchInfoSchema = z.object({
  matchId: z.coerce.number().int().positive(),
  seriesName: z.string().trim().nullish(),
  matchDesc: z.string().trim().nullish(),
  matchFormat: z.string().trim().nullish(),
  state: z.string().trim().nullish(),
  stateTitle: z.string().trim().nullish(),
  status: z.string().trim().nullish(),
  team1: teamSchema,
  team2: teamSchema,
  venueInfo: venueSchema,
});

const inningsSchema = z
  .object({
    inningsId: z.coerce.number().int().positive().nullish(),
    runs: z.coerce.number().int().nonnegative().nullish(),
    wickets: z.coerce.number().int().nonnegative().nullish(),
    overs: z.coerce.number().finite().nonnegative().nullish(),
  })
  .nullish();

const teamScoreSchema = z
  .object({
    inngs1: inningsSchema,
    inngs2: inningsSchema,
    inngs3: inningsSchema,
    inngs4: inningsSchema,
  })
  .partial()
  .nullish();

const matchScoreSchema = z
  .object({
    team1Score: teamScoreSchema,
    team2Score: teamScoreSchema,
  })
  .nullish();

const rawMatchSchema = z.object({
  matchInfo: matchInfoSchema,
  matchScore: matchScoreSchema,
});

type RawMatch = z.infer<typeof rawMatchSchema>;
type RawMatchInfo = RawMatch['matchInfo'];
type RawInnings = z.infer<typeof inningsSchema>;

const NON_LIVE_STATE =
  /^(Complete|Preview|Upcoming|Abandoned|Cancelled|Canceled|No Result|Postponed|Draw|Tie)$/i;
const NOT_STARTED_STATUS = /^Match starts at\b/i;
const INNINGS_KEYS = ['inngs1', 'inngs2', 'inngs3', 'inngs4'] as const;

function decodeNextPayload(html: string): string | null {
  const scriptPattern = /self\.__next_f\.push\(\[\s*1\s*,\s*("(?:\\.|[^"\\])*")\s*\]\)/g;
  let payload = '';
  let found = false;
  let match: RegExpExecArray | null;

  while ((match = scriptPattern.exec(html)) !== null) {
    const literal = match[1];
    if (!literal) continue;
    try {
      const chunk = JSON.parse(literal) as unknown;
      if (typeof chunk === 'string') {
        payload += chunk;
        found = true;
      }
    } catch {
      // Ignore malformed streaming chunks; the rest may still hold the payload.
    }
  }

  return found ? payload : null;
}

function scanJsonArray(text: string, openIndex: number): string | null {
  if (text[openIndex] !== '[') return null;
  let depth = 0;
  let inString = false;

  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index];

    if (inString) {
      if (char === '\\') {
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === '[' || char === '{') {
      depth += 1;
    } else if (char === ']' || char === '}') {
      depth -= 1;
      if (depth === 0) {
        return char === ']' ? text.slice(openIndex, index + 1) : null;
      }
      if (depth < 0) return null;
    }
  }

  return null;
}

function collectMatches(node: unknown, rawMatches: unknown[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectMatches(item, rawMatches);
    return;
  }
  if (typeof node !== 'object' || node === null) return;

  const record = node as Record<string, unknown>;
  if ('matchInfo' in record) {
    rawMatches.push(record);
    return;
  }

  for (const value of Object.values(record)) {
    collectMatches(value, rawMatches);
  }
}

export function normalizeCricbuzzOvers(overs: number): number {
  if (!Number.isFinite(overs) || overs <= 0) return 0;
  const completedOvers = Math.floor(overs + 1e-9);
  const balls = Math.max(0, Math.round((overs - completedOvers) * 10));
  // Cricbuzz uses cricket notation: 19.6 means 19 overs and 6 balls, i.e. 20.0.
  if (balls >= 6) return completedOvers + 1;
  return Number((completedOvers + balls / 10).toFixed(1));
}

function isLive(info: RawMatchInfo): boolean {
  const state = (info.state ?? info.stateTitle ?? '').trim();
  const status = (info.status ?? '').trim();
  if (NON_LIVE_STATE.test(state)) return false;
  if (NOT_STARTED_STATUS.test(status)) return false;
  return Boolean(state || status);
}

function statusLabel(info: RawMatchInfo): string {
  return (info.status || info.stateTitle || info.state || 'Live').trim();
}

function extractInnings(raw: RawMatch): MappedProviderFixture['fixture']['innings'] {
  const teamEntries = [
    { team: raw.matchInfo.team1.teamName, score: raw.matchScore?.team1Score },
    { team: raw.matchInfo.team2.teamName, score: raw.matchScore?.team2Score },
  ];
  const innings: MappedProviderFixture['fixture']['innings'] = [];
  const seenNumbers = new Set<number>();
  let fallbackNumber = 0;

  for (const entry of teamEntries) {
    if (!entry.score) continue;
    for (const key of INNINGS_KEYS) {
      const rawInnings: RawInnings = entry.score[key];
      if (!rawInnings) continue;
      if (
        rawInnings.runs === null ||
        rawInnings.runs === undefined ||
        rawInnings.wickets === null ||
        rawInnings.wickets === undefined ||
        rawInnings.overs === null ||
        rawInnings.overs === undefined
      ) {
        continue;
      }
      fallbackNumber += 1;
      const number = rawInnings.inningsId ?? fallbackNumber;
      if (seenNumbers.has(number)) continue;
      seenNumbers.add(number);
      innings.push({
        team: entry.team,
        number,
        runs: rawInnings.runs,
        wickets: rawInnings.wickets,
        overs: normalizeCricbuzzOvers(rawInnings.overs),
      });
    }
  }

  return innings.sort((left, right) => left.number - right.number);
}

function toMappedFixture(raw: RawMatch): MappedProviderFixture {
  const { matchInfo } = raw;
  const innings = extractInnings(raw);
  const title = `${matchInfo.team1.teamName} vs ${matchInfo.team2.teamName}`;
  const competition = matchInfo.seriesName || matchInfo.matchFormat || 'Cricket';
  const venue = [matchInfo.venueInfo?.ground, matchInfo.venueInfo?.city]
    .filter((part): part is string => Boolean(part))
    .join(', ');
  const status = statusLabel(matchInfo);
  const oversPerInnings = inferOversPerInnings(
    `${matchInfo.matchFormat ?? ''} ${matchInfo.matchDesc ?? ''}`,
  );
  const currentInnings = innings.length ? Math.max(...innings.map((item) => item.number)) : 1;
  const id = `cricbuzz-${matchInfo.matchId}`;

  return {
    fixture: {
      id,
      title,
      competition,
      venue,
      status,
      innings,
    },
    providerFixture: {
      providerId: matchInfo.matchId,
      id,
      title,
      venue,
      homeTeam: matchInfo.team1.teamName,
      awayTeam: matchInfo.team2.teamName,
      homeProviderId: matchInfo.team1.teamId ?? 0,
      awayProviderId: matchInfo.team2.teamId ?? 0,
      competition,
      statusLabel: status,
      oversPerInnings,
      currentInnings,
      innings,
    },
  };
}

export function parseCricbuzzLiveHtml(html: string): MappedProviderFixture[] {
  const payload = decodeNextPayload(html);
  if (!payload) throw new Error('Cricbuzz payload missing');

  const rawMatches: unknown[] = [];
  const arrayPattern = /"matches"\s*:\s*\[/g;
  let arrayMatch: RegExpExecArray | null;
  let parsedArray = false;

  while ((arrayMatch = arrayPattern.exec(payload)) !== null) {
    const openIndex = payload.indexOf('[', arrayMatch.index);
    if (openIndex === -1) continue;
    const json = scanJsonArray(payload, openIndex);
    if (!json) continue;
    try {
      collectMatches(JSON.parse(json) as unknown, rawMatches);
      parsedArray = true;
    } catch {
      // Ignore an unrelated or truncated embedded array and keep scanning.
    }
  }

  if (!parsedArray) throw new Error('Cricbuzz matches missing');

  const byMatchId = new Map<number, RawMatch>();
  for (const candidate of rawMatches) {
    const parsed = rawMatchSchema.safeParse(candidate);
    if (!parsed.success) continue;
    const match = parsed.data;
    const existing = byMatchId.get(match.matchInfo.matchId);
    if (!existing || (!isLive(existing.matchInfo) && isLive(match.matchInfo))) {
      byMatchId.set(match.matchInfo.matchId, match);
    }
  }

  return [...byMatchId.values()].filter((match) => isLive(match.matchInfo)).map(toMappedFixture);
}

export async function loadCricbuzzLiveFixtures(
  request: typeof fetch = fetch,
): Promise<MappedProviderFixture[]> {
  const response = await request(CRICBUZZ_LIVE_URL, {
    signal: AbortSignal.timeout(12_000),
    redirect: 'error',
    headers: {
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'en-US,en;q=0.9',
      'user-agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    },
  });
  if (!response.ok) throw new Error(`Cricbuzz feed unavailable (${response.status})`);
  return parseCricbuzzLiveHtml(await response.text());
}

/** Landing-page-only Cricbuzz provider; does not fetch per-match detail. */
export const cricbuzzProvider: LiveFixtureProvider = {
  name: 'Cricbuzz',
  load: (request) => loadCricbuzzLiveFixtures(request),
};

/** Cricbuzz provider that also loads per-innings delivery commentary. */
export function createCricbuzzProvider(options?: {
  concurrency?: number;
  timeoutMs?: number;
}): LiveFixtureProvider {
  return {
    ...cricbuzzProvider,
    loadDeliveries: createCricbuzzDeliveryLoader(options),
  };
}
