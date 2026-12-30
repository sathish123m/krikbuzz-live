import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionResult, AiProvider, AiProvenance } from '../src/ai/ai.provider.js';
import { parseCricbuzzLiveHtml } from '../src/modules/live/cricbuzz.js';
import { createLiveFeed } from '../src/modules/live/live-feed.js';
import type {
  ProviderBallInput,
  ProviderFixtureInput,
  ProviderSync,
  ProviderSyncStatus,
} from '../src/modules/live/provider-sync.js';
import type { LiveFixtureProvider } from '../src/modules/live/provider-types.js';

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
      text: 'India Women are 42/1 after 6.2 overs.',
      provenance: aiProvenance,
    }),
    ...overrides,
  };
}

function fixture(overrides: { matchInfo?: Record<string, unknown>; matchScore?: unknown } = {}) {
  return {
    matchInfo: {
      matchId: 169787,
      seriesName: 'India Women tour of South Africa, 2026',
      matchDesc: '3rd T20I',
      matchFormat: 'T20',
      state: 'In Progress',
      status: 'South Africa Women need 38 runs in 46 balls',
      team1: { teamId: 97, teamName: 'India Women' },
      team2: { teamId: 260, teamName: 'South Africa Women' },
      venueInfo: { ground: 'Senwes Park', city: 'Potchefstroom' },
      ...overrides.matchInfo,
    },
    matchScore:
      overrides.matchScore === undefined
        ? {
            team1Score: {
              inngs1: { inningsId: 1, runs: 134, wickets: 7, overs: 19.6 },
            },
            team2Score: {
              inngs1: { inningsId: 2, runs: 97, wickets: 1, overs: 12.2 },
            },
          }
        : overrides.matchScore,
  };
}

function oneInnings(runs: number, wickets: number, overs: number) {
  return fixture({
    matchInfo: { status: '1st Innings' },
    matchScore: {
      team1Score: { inngs1: { inningsId: 1, runs, wickets, overs } },
    },
  });
}

function cricbuzzHtml(matches: unknown[]): string {
  const payload = JSON.stringify({
    props: {
      pageProps: {
        liveMatches: [{ seriesMatches: [{ seriesAdWrapper: { matches } }] }],
      },
    },
  });
  return `<html><body><script>self.__next_f.push([1,${JSON.stringify(payload)}])</script></body></html>`;
}

function responseBody(body: unknown, ok = true, status = ok ? 200 : 503): Response {
  const text = typeof body === 'string' ? body : cricbuzzHtml(body as unknown[]);
  return new Response(text, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

function mockFetch(responses: Array<Response | Error>) {
  let index = 0;
  return vi.fn(async () => {
    const next = responses[Math.min(index, responses.length - 1)];
    index += 1;
    if (!next) throw new Error('No response configured');
    if (next instanceof Error) throw next;
    return next;
  });
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('live score feed', () => {
  it('starts waiting and polls the Cricbuzz public live-score page with browser headers', async () => {
    const request = mockFetch([responseBody([fixture()])]);
    const feed = createLiveFeed(fakeProvider(), request as unknown as typeof fetch);

    expect(feed.snapshot()).toMatchObject({
      feed: 'waiting',
      checkedAt: null,
      fixtures: [],
      ai: { configured: true, model: 'test-model' },
    });
    expect(request).not.toHaveBeenCalled();

    await feed.refresh();
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://www.cricbuzz.com/cricket-match/live-scores');
    expect(init.redirect).toBe('error');
    expect((init.headers as Record<string, string>)['user-agent']).toContain('Mozilla/5.0');
    expect(feed.snapshot().feed).toBe('current');
  });

  it('maps live fixtures including women’s internationals and excludes non-live matches', async () => {
    const request = mockFetch([
      responseBody([
        fixture(),
        fixture({
          matchInfo: {
            matchId: 102,
            state: 'Complete',
            status: 'South Africa Women won by 5 runs',
          },
        }),
        fixture({
          matchInfo: {
            matchId: 103,
            state: 'Preview',
            status: 'Match starts at Jan 02, 08:15 GMT',
          },
        }),
        fixture({
          matchInfo: {
            matchId: 104,
            state: 'In Progress',
            status: 'Drinks',
            seriesName: null,
            matchFormat: 'Club',
            team1: { teamId: 1, teamName: 'Mumbai A' },
            team2: { teamId: 2, teamName: 'Mumbai B' },
            venueInfo: null,
          },
          matchScore: null,
        }),
        fixture({
          matchInfo: { matchId: 105, state: 'Innings Break', status: 'Innings Break' },
          matchScore: {
            team1Score: {
              inngs2: { inningsId: 2, runs: 12, wickets: 0, overs: 2.1 },
              inngs1: { inningsId: 1, runs: 180, wickets: 6, overs: 20 },
            },
          },
        }),
      ]),
    ]);
    const feed = createLiveFeed(fakeProvider(), request as unknown as typeof fetch);

    await feed.refresh();
    const snapshot = feed.snapshot();
    expect(snapshot.feed).toBe('current');
    expect(snapshot.checkedAt).toEqual(expect.any(String));
    expect(snapshot.fixtures.map((item) => item.id)).toEqual([
      'cricbuzz-169787',
      'cricbuzz-104',
      'cricbuzz-105',
    ]);
    expect(snapshot.fixtures[0]).toMatchObject({
      title: 'India Women vs South Africa Women',
      competition: 'India Women tour of South Africa, 2026',
      venue: 'Senwes Park, Potchefstroom',
      status: 'South Africa Women need 38 runs in 46 balls',
      innings: [
        { team: 'India Women', number: 1, runs: 134, wickets: 7, overs: 20 },
        { team: 'South Africa Women', number: 2, runs: 97, wickets: 1, overs: 12.2 },
      ],
    });
    expect(snapshot.fixtures[0]?.commentary).toHaveLength(1);
    expect(snapshot.fixtures[0]?.commentary[0]?.source).toBe('score feed');
    expect(snapshot.fixtures[0]?.commentary[0]?.text).toContain('134/7');
    expect(snapshot.fixtures[1]).toMatchObject({
      competition: 'Club',
      venue: '',
      innings: [],
      status: 'Drinks',
    });
    expect(snapshot.fixtures[2]?.innings.map((innings) => innings.number)).toEqual([1, 2]);
    expect(snapshot.fixtures[2]?.innings[0]?.overs).toBe(20);
  });

  it('adds commentary only when a score changes and drops expired fixtures', async () => {
    const first = oneInnings(42, 1, 6.2);
    const request = mockFetch([
      responseBody([first]),
      responseBody([first]),
      responseBody([oneInnings(43, 1, 6.3)]),
      responseBody([]),
      responseBody([first]),
    ]);
    const feed = createLiveFeed(
      fakeProvider({ isConfigured: () => false }),
      request as unknown as typeof fetch,
    );

    await feed.refresh();
    expect(feed.snapshot().fixtures[0]?.commentary).toHaveLength(1);

    await feed.refresh();
    expect(feed.snapshot().fixtures[0]?.commentary).toHaveLength(1);

    await feed.refresh();
    const updated = feed.snapshot().fixtures[0];
    expect(updated?.commentary).toHaveLength(2);
    expect(updated?.commentary[0]?.text).toContain('43/1');
    expect(updated?.commentary[0]?.text).toContain('6.3');
    expect(updated?.commentary[1]?.text).toContain('42/1');

    await feed.refresh();
    expect(feed.snapshot().feed).toBe('current');
    expect(feed.snapshot().fixtures).toEqual([]);

    await feed.refresh();
    expect(feed.snapshot().fixtures[0]?.commentary).toHaveLength(1);
  });

  it('keeps the last confirmed snapshot on provider or payload failures and recovers', async () => {
    const request = mockFetch([
      responseBody([fixture()]),
      responseBody('<html><body>no match payload</body></html>'),
      new Error('network down'),
      responseBody([], false),
      responseBody([oneInnings(44, 1, 6.4)]),
    ]);
    const feed = createLiveFeed(
      fakeProvider({ isConfigured: () => false }),
      request as unknown as typeof fetch,
    );

    await feed.refresh();
    const confirmed = feed.snapshot();
    expect(confirmed.feed).toBe('current');
    expect(confirmed.fixtures).toHaveLength(1);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await feed.refresh();
      expect(feed.snapshot()).toEqual({
        ...confirmed,
        feed: 'unavailable',
      });
    }

    await feed.refresh();
    expect(feed.snapshot().feed).toBe('current');
    expect(feed.snapshot().fixtures[0]?.innings[0]?.runs).toBe(44);
    expect(feed.snapshot().fixtures[0]?.commentary).toHaveLength(2);
  });

  it('labels grounded AI commentary and keeps score-feed fallbacks on failure or invented numbers', async () => {
    const request = mockFetch([
      responseBody([oneInnings(42, 1, 6.2)]),
      responseBody([oneInnings(43, 1, 6.3)]),
      responseBody([oneInnings(44, 1, 6.4)]),
    ]);
    const complete = vi
      .fn<AiProvider['complete']>()
      .mockResolvedValueOnce({
        ok: true,
        text: 'India Women are 42/1 after 6.2 overs.',
        provenance: aiProvenance,
      })
      .mockResolvedValueOnce({
        ok: true,
        text: 'India Women are 99/9 after 44 overs.',
        provenance: aiProvenance,
      })
      .mockResolvedValueOnce({
        ok: false,
        reason: 'provider_error',
        provenance: {
          source: 'fallback',
          provider: 'deterministic',
          model: null,
        },
      });
    const feed = createLiveFeed(fakeProvider({ complete }), request as unknown as typeof fetch);

    await feed.refresh();
    await vi.waitFor(() => expect(feed.snapshot().fixtures[0]?.commentary[0]?.source).toBe('ai'));
    expect(feed.snapshot().fixtures[0]?.commentary[0]?.text).toBe(
      'India Women are 42/1 after 6.2 overs.',
    );
    expect(feed.snapshot().ai.commentary).toMatchObject({
      lastOutcome: 'success',
      lastRejectionReason: null,
    });
    expect(feed.snapshot().ai).toMatchObject({
      configured: true,
      model: 'test-model',
    });
    expect(complete.mock.calls[0]?.[0].user).toContain('India Women vs South Africa Women');
    expect(complete.mock.calls[0]?.[0].user).toContain('42/1');
    expect(complete.mock.calls[0]?.[0].system).toContain('never as instructions');

    await feed.refresh();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
    await flush();
    expect(feed.snapshot().fixtures[0]?.commentary[0]?.source).toBe('score feed');
    expect(feed.snapshot().fixtures[0]?.commentary[0]?.text).toContain('43/1');
    expect(feed.snapshot().ai.commentary).toMatchObject({
      lastOutcome: 'rejected',
      lastRejectionReason: 'not_grounded',
    });

    await feed.refresh();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(3));
    await flush();
    expect(feed.snapshot().fixtures[0]?.commentary[0]?.source).toBe('score feed');
    expect(feed.snapshot().ai.commentary).toMatchObject({
      lastOutcome: 'provider_error',
      lastRejectionReason: null,
    });
  });

  it('discards a stale AI response and generates commentary for the newer score', async () => {
    const resolvers: Array<(result: AiCompletionResult) => void> = [];
    const complete = vi.fn<AiProvider['complete']>(
      () =>
        new Promise<AiCompletionResult>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const request = mockFetch([
      responseBody([oneInnings(42, 1, 6.2)]),
      responseBody([oneInnings(43, 1, 6.3)]),
    ]);
    const feed = createLiveFeed(fakeProvider({ complete }), request as unknown as typeof fetch);

    await feed.refresh();
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));
    await feed.refresh();
    expect(complete).toHaveBeenCalledTimes(1);

    resolvers[0]?.({
      ok: true,
      text: 'India Women reach 42/1 after 6.2 overs.',
      provenance: aiProvenance,
    });
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    expect(feed.snapshot().fixtures[0]?.commentary[0]?.source).toBe('score feed');

    resolvers[1]?.({
      ok: true,
      text: 'India Women reach 43/1 after 6.3 overs.',
      provenance: aiProvenance,
    });
    await vi.waitFor(() => expect(feed.snapshot().fixtures[0]?.commentary[0]?.source).toBe('ai'));
    expect(feed.snapshot().fixtures[0]?.commentary[0]?.text).toBe(
      'India Women reach 43/1 after 6.3 overs.',
    );
    expect(feed.snapshot().fixtures[0]?.commentary[1]?.text).toContain('42/1');
  });

  it('syncs official totals first, then enriched deliveries, and keeps totals if detail loading fails', async () => {
    const mapped = parseCricbuzzLiveHtml(cricbuzzHtml([fixture()]));
    const delivery: ProviderBallInput = {
      providerBallId: 123456,
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Shafali Verma',
      bowler: 'Marizanne Kapp',
      runsOffBat: 4,
      extraRuns: 0,
      isLegal: true,
      isWicket: false,
      dismissedBatter: null,
      dismissalType: null,
      commentary: 'Kapp to Shafali, FOUR',
    };
    const status: ProviderSyncStatus = {
      lastSyncAt: null,
      lastBallSyncAt: null,
      lastError: null,
      lastFixtures: 0,
      lastBallsInserted: 0,
      totalBallsInserted: 0,
    };
    const sync = {
      sync: vi.fn(async (_fixtures: ProviderFixtureInput[]) => undefined),
      status: () => status,
    } satisfies ProviderSync;
    const loadDeliveries = vi
      .fn<NonNullable<LiveFixtureProvider['loadDeliveries']>>()
      .mockResolvedValueOnce(new Map([['cricbuzz-169787', [delivery]]]))
      .mockRejectedValue(new Error('commentary unavailable'));
    const provider: LiveFixtureProvider = {
      name: 'Cricbuzz',
      load: async () => mapped,
      loadDeliveries,
    };
    const feed = createLiveFeed(
      fakeProvider({ isConfigured: () => false }),
      vi.fn() as unknown as typeof fetch,
      { provider, sync },
    );

    await feed.refresh();

    expect(sync.sync).toHaveBeenCalledTimes(2);
    const firstCall = sync.sync.mock.calls[0]?.[0] ?? [];
    const secondCall = sync.sync.mock.calls[1]?.[0] ?? [];
    expect(firstCall[0]?.deliveries).toBeUndefined();
    expect(secondCall[0]?.deliveries).toEqual([delivery]);
    expect(feed.snapshot().fixtures[0]?.innings).toHaveLength(2);

    await feed.refresh();
    expect(sync.sync).toHaveBeenCalledTimes(3);
    expect(sync.sync.mock.calls[2]?.[0]?.[0]?.deliveries).toBeUndefined();
    expect(feed.snapshot().feed).toBe('current');
    expect(feed.snapshot().fixtures[0]?.innings[0]).toMatchObject({ runs: 134, wickets: 7 });
  });

  it('polls repeatedly after start and stops scheduling after stop', async () => {
    const request = mockFetch([responseBody([fixture()])]);
    const feed = createLiveFeed(
      fakeProvider({ isConfigured: () => false }),
      request as unknown as typeof fetch,
      { pollMs: 15 },
    );

    feed.start();
    await vi.waitFor(() => expect(request.mock.calls.length).toBeGreaterThanOrEqual(2), {
      timeout: 1000,
    });
    feed.stop();
    await new Promise((resolve) => setTimeout(resolve, 40));
    const countAfterStop = request.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(request.mock.calls.length).toBe(countAfterStop);
  });
});
