import { describe, expect, it, vi } from 'vitest';
import {
  loadCricbuzzLiveFixtures,
  normalizeCricbuzzOvers,
  parseCricbuzzLiveHtml,
} from '../src/modules/live/cricbuzz.js';

function match(matchId: number, state: string, status: string) {
  return {
    matchInfo: {
      matchId,
      seriesName: 'Series',
      matchFormat: 'T20',
      state,
      status,
      team1: { teamId: 1, teamName: 'India Women' },
      team2: { teamId: 2, teamName: 'South Africa Women' },
      venueInfo: { ground: 'Ground', city: 'City' },
    },
    matchScore: {
      team1Score: { inngs1: { inningsId: 1, runs: 134, wickets: 7, overs: 19.6 } },
      team2Score: { inngs1: { inningsId: 2, runs: 97, wickets: 1, overs: 12.2 } },
    },
  };
}

function scriptChunk(value: string): string {
  return `<script>self.__next_f.push([1,${JSON.stringify(value)}])</script>`;
}

describe('Cricbuzz live-score parser', () => {
  it('normalises cricket overs notation including ball six', () => {
    expect(normalizeCricbuzzOvers(0.1)).toBe(0.1);
    expect(normalizeCricbuzzOvers(12.2)).toBe(12.2);
    expect(normalizeCricbuzzOvers(19.6)).toBe(20);
    expect(normalizeCricbuzzOvers(19.5)).toBe(19.5);
  });

  it('joins Next.js chunks and keeps the live version of a duplicated match', () => {
    const live = match(169787, 'In Progress', 'South Africa Women need 38 runs in 46 balls');
    const completed = match(169790, 'Complete', 'South Africa Women won');
    const payload = JSON.stringify({
      matches: [
        { matchInfo: completed.matchInfo, matchScore: completed.matchScore },
        { matchInfo: live.matchInfo, matchScore: live.matchScore },
        { matchInfo: { ...live.matchInfo, state: 'Preview', status: 'Match starts at' } },
      ],
    });
    const split = Math.floor(payload.length / 2);
    const html = scriptChunk(payload.slice(0, split)) + scriptChunk(payload.slice(split));

    const fixtures = parseCricbuzzLiveHtml(html);
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0]?.fixture.id).toBe('cricbuzz-169787');
    expect(fixtures[0]?.providerFixture).toMatchObject({
      providerId: 169787,
      homeTeam: 'India Women',
      awayTeam: 'South Africa Women',
      currentInnings: 2,
      oversPerInnings: 20,
    });
  });

  it('rejects pages without the embedded match payload or match array', () => {
    expect(() => parseCricbuzzLiveHtml('<html><body>blocked</body></html>')).toThrow(
      'Cricbuzz payload missing',
    );
    const payload = JSON.stringify({ props: { pageProps: {} } });
    expect(() => parseCricbuzzLiveHtml(scriptChunk(payload))).toThrow('Cricbuzz matches missing');
  });

  it('returns a clear error when the public page is unavailable', async () => {
    const request = vi.fn(
      async () => new Response('forbidden', { status: 403 }),
    ) as unknown as typeof fetch;
    await expect(loadCricbuzzLiveFixtures(request)).rejects.toThrow(
      'Cricbuzz feed unavailable (403)',
    );
  });
});
