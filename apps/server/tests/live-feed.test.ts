import { describe, expect, it, vi } from 'vitest';
import type { AiCompletionResult, AiProvider, AiProvenance } from '../src/ai/ai.provider.js';
import { createLiveFeed } from '../src/modules/live/live-feed.js';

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
      text: 'India are 42/1 after 6.2 overs.',
      provenance: aiProvenance,
    }),
    ...overrides,
  };
}

function fixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 101,
    live: true,
    status: '1st Innings',
    type: 'T20',
    localteam: { id: 1, name: 'India' },
    visitorteam: { id: 2, name: 'Australia' },
    league: { name: 'International' },
    venue: { name: 'MCG' },
    runs: [{ team_id: 1, inning: 1, score: 42, wickets: 1, overs: 6.2 }],
    ...overrides,
  };
}

function payload(data: unknown) {
  return { data };
}

function response(body: unknown, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 503,
    json: async () => body,
  } as Response;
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
  it('stays unconfigured without a token and never contacts the provider', async () => {
    const request = vi.fn();
    const feed = createLiveFeed(undefined, fakeProvider(), request as unknown as typeof fetch);

    expect(feed.snapshot()).toMatchObject({
      feed: 'unconfigured',
      checkedAt: null,
      fixtures: [],
      ai: { configured: true, model: 'test-model' },
    });
    feed.start();
    await feed.refresh();
    expect(request).not.toHaveBeenCalled();
    feed.stop();
  });

  it('maps live fixtures, keeps only playing matches and exposes provider facts', async () => {
    const request = mockFetch([
      response(
        payload([
          fixture(),
          fixture({ id: 102, live: false, status: '1st Innings' }),
          fixture({ id: 103, live: true, status: 'Finished' }),
          fixture({ id: 104, live: true, status: 'NS' }),
          fixture({ id: 105, live: true, status: 'Aban.' }),
          fixture({
            id: 106,
            league: null,
            venue: null,
            runs: null,
            type: 'Club',
            live: 1,
            status: 'Drinks',
          }),
          fixture({
            id: 107,
            runs: [
              { team_id: 2, inning: 2, score: 12, wickets: 0, overs: 2.1 },
              { team_id: 1, inning: 1, score: 180, wickets: 6, overs: '20' },
            ],
          }),
        ]),
      ),
    ]);
    const feed = createLiveFeed('test-token', fakeProvider(), request as unknown as typeof fetch);

    await feed.refresh();
    const snapshot = feed.snapshot();
    expect(snapshot.feed).toBe('current');
    expect(snapshot.checkedAt).toEqual(expect.any(String));
    expect(snapshot.fixtures.map((item) => item.id)).toEqual([
      'sportmonks-101',
      'sportmonks-106',
      'sportmonks-107',
    ]);
    expect(snapshot.fixtures[0]).toMatchObject({
      title: 'India vs Australia',
      competition: 'International',
      venue: 'MCG',
      status: '1st Innings',
      innings: [{ team: 'India', number: 1, runs: 42, wickets: 1, overs: 6.2 }],
    });
    expect(snapshot.fixtures[0]?.commentary).toHaveLength(1);
    expect(snapshot.fixtures[0]?.commentary[0]?.source).toBe('score feed');
    expect(snapshot.fixtures[0]?.commentary[0]?.text).toContain('42/1');
    expect(snapshot.fixtures[1]).toMatchObject({
      competition: 'Club',
      venue: '',
      innings: [],
      status: 'Drinks',
    });
    expect(snapshot.fixtures[2]?.innings.map((innings) => innings.number)).toEqual([1, 2]);
    expect(snapshot.fixtures[2]?.innings[0]?.overs).toBe(20);

    const calledUrl = new URL(String((request.mock.calls[0] as unknown[] | undefined)?.[0]));
    expect(calledUrl.origin).toBe('https://cricket.sportmonks.com');
    expect(calledUrl.pathname).toBe('/api/v2.0/livescores');
    expect(calledUrl.searchParams.get('api_token')).toBe('test-token');
    expect(calledUrl.searchParams.get('include')).toBe('localteam,visitorteam,runs,league,venue');
  });

  it('adds commentary only when a score changes and drops expired fixtures', async () => {
    const first = fixture();
    const request = mockFetch([
      response(payload([first])),
      response(payload([first])),
      response(
        payload([
          fixture({
            runs: [{ team_id: 1, inning: 1, score: 43, wickets: 1, overs: 6.3 }],
          }),
        ]),
      ),
      response(payload([])),
      response(payload([first])),
    ]);
    const feed = createLiveFeed(
      'test-token',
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
      response(payload([fixture()])),
      response(payload({ broken: true })),
      new Error('network down'),
      response(payload([fixture()]), false),
      response(
        payload([
          fixture({
            runs: [{ team_id: 1, inning: 1, score: 44, wickets: 1, overs: 6.4 }],
          }),
        ]),
      ),
    ]);
    const feed = createLiveFeed(
      'test-token',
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
      response(payload([fixture()])),
      response(
        payload([
          fixture({
            runs: [{ team_id: 1, inning: 1, score: 43, wickets: 1, overs: 6.3 }],
          }),
        ]),
      ),
      response(
        payload([
          fixture({
            runs: [{ team_id: 1, inning: 1, score: 44, wickets: 1, overs: 6.4 }],
          }),
        ]),
      ),
    ]);
    const complete = vi
      .fn<AiProvider['complete']>()
      .mockResolvedValueOnce({
        ok: true,
        text: 'India are 42/1 after 6.2 overs.',
        provenance: aiProvenance,
      })
      .mockResolvedValueOnce({
        ok: true,
        text: 'India are 99/9 after 44 overs.',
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
    const feed = createLiveFeed(
      'test-token',
      fakeProvider({ complete }),
      request as unknown as typeof fetch,
    );

    await feed.refresh();
    await vi.waitFor(() => expect(feed.snapshot().fixtures[0]?.commentary[0]?.source).toBe('ai'));
    expect(feed.snapshot().fixtures[0]?.commentary[0]?.text).toBe(
      'India are 42/1 after 6.2 overs.',
    );
    expect(feed.snapshot().ai.commentary).toMatchObject({
      lastOutcome: 'success',
      lastRejectionReason: null,
    });
    expect(feed.snapshot().ai).toMatchObject({
      configured: true,
      model: 'test-model',
    });
    expect(complete.mock.calls[0]?.[0].user).toContain('India vs Australia');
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
      response(payload([fixture()])),
      response(
        payload([
          fixture({
            runs: [{ team_id: 1, inning: 1, score: 43, wickets: 1, overs: 6.3 }],
          }),
        ]),
      ),
    ]);
    const feed = createLiveFeed(
      'test-token',
      fakeProvider({ complete }),
      request as unknown as typeof fetch,
    );

    await feed.refresh();
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));
    await feed.refresh();
    expect(complete).toHaveBeenCalledTimes(1);

    resolvers[0]?.({
      ok: true,
      text: 'India reach 42/1 after 6.2 overs.',
      provenance: aiProvenance,
    });
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    expect(feed.snapshot().fixtures[0]?.commentary[0]?.source).toBe('score feed');

    resolvers[1]?.({
      ok: true,
      text: 'India reach 43/1 after 6.3 overs.',
      provenance: aiProvenance,
    });
    await vi.waitFor(() => expect(feed.snapshot().fixtures[0]?.commentary[0]?.source).toBe('ai'));
    expect(feed.snapshot().fixtures[0]?.commentary[0]?.text).toBe(
      'India reach 43/1 after 6.3 overs.',
    );
    expect(feed.snapshot().fixtures[0]?.commentary[1]?.text).toContain('42/1');
  });

  it('polls repeatedly after start and stops scheduling after stop', async () => {
    const request = mockFetch([
      response(payload([fixture()])),
      response(payload([fixture()])),
      response(payload([fixture()])),
    ]);
    const feed = createLiveFeed(
      'test-token',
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
