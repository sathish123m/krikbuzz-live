import { describe, expect, it, vi } from 'vitest';
import {
  createCricbuzzDeliveryLoader,
  parseCricbuzzCommentary,
} from '../src/modules/live/cricbuzz-deliveries.js';
import type { MappedProviderFixture } from '../src/modules/live/provider-types.js';

const BASE_TIME = Date.UTC(2026, 0, 2, 10, 0, 0);

function entry(overrides: Record<string, unknown>) {
  return {
    timestamp: BASE_TIME,
    ballNbr: 1,
    event: 'NONE',
    battTeamName: 'INDW',
    batsmanStriker: { batName: 'Shafali Verma' },
    bowlerStriker: { bowlName: 'Marizanne Kapp' },
    legalRuns: 0,
    totalRuns: 0,
    commText: 'Marizanne Kapp to Shafali Verma, no run',
    ...overrides,
  };
}

function payload(innings: number, commentaryList: unknown[]) {
  return { commentary: [{ inningsId: innings, commentaryList }] };
}

describe('Cricbuzz commentary delivery parser', () => {
  it('maps legal deliveries, extras, wickets and skips non-delivery notes', () => {
    const commentaryList = [
      entry({
        commText: 'Welcome back. The players are out there.',
        ballNbr: 0,
        timestamp: BASE_TIME - 1_000,
      }),
      entry({
        overNumber: 0.1,
        ballNbr: 1,
        timestamp: BASE_TIME + 1_000,
        legalRuns: 4,
        totalRuns: 4,
        event: 'FOUR',
        commText: 'Marizanne Kapp to Shafali Verma, B0$, driven through the covers',
        commentaryFormats: {
          bold: { formatId: ['B0$'], formatValue: ['FOUR'] },
        },
      }),
      entry({
        overNumber: 0.4,
        ballNbr: 4,
        timestamp: BASE_TIME + 4_000,
        legalRuns: 0,
        totalRuns: 1,
        commText: 'Marizanne Kapp to Shafali Verma, B0$, too short and down leg',
        commentaryFormats: {
          bold: { formatId: ['B0$'], formatValue: ['wide'] },
        },
      }),
      entry({
        overNumber: 0.4,
        ballNbr: 4,
        timestamp: BASE_TIME + 4_500,
        legalRuns: 1,
        totalRuns: 1,
        commText: 'Marizanne Kapp to Shafali Verma, 1 run, punched to cover',
      }),
      entry({
        overNumber: 1.1,
        ballNbr: 7,
        timestamp: BASE_TIME + 10_000,
        legalRuns: 4,
        totalRuns: 5,
        commText: 'Marizanne Kapp to Shafali Verma, B0$, overstepped and driven',
        commentaryFormats: {
          bold: { formatId: ['B0$'], formatValue: ['no ball'] },
        },
      }),
      entry({
        overNumber: 1.2,
        ballNbr: 8,
        timestamp: BASE_TIME + 12_000,
        legalRuns: 0,
        totalRuns: 2,
        commText: 'Marizanne Kapp to Shafali Verma, byes, 2 runs, beaten outside off',
      }),
      entry({
        overNumber: 1.3,
        ballNbr: 9,
        timestamp: BASE_TIME + 14_000,
        event: 'WICKET,UDRS',
        commText: 'Tumi Sekhukhune to Shafali Verma, B0$ Caught!! B1$',
        batsmanStriker: { batName: 'Shafali Verma' },
        bowlerStriker: { bowlName: 'Tumi Sekhukhune' },
        commentaryFormats: {
          bold: {
            formatId: ['B0$', 'B1$'],
            formatValue: ['out', 'Shafali Verma c Laura Wolvaardt b Tumi Sekhukhune 11(14)'],
          },
        },
      }),
      entry({
        overNumber: 1.4,
        ballNbr: 10,
        timestamp: BASE_TIME + 16_000,
        event: 'WICKET',
        batsmanStriker: { batName: 'Harmanpreet Kaur' },
        bowlerStriker: { bowlName: 'Tumi Sekhukhune' },
        commText: 'Tumi Sekhukhune to Harmanpreet Kaur, B0$ Run out!! B1$',
        commentaryFormats: {
          bold: {
            formatId: ['B0$', 'B1$'],
            formatValue: ['out', 'Jemimah Rodrigues run out (Yasmeen Khan) 1(2)'],
          },
        },
      }),
      entry({
        overNumber: 1.6,
        ballNbr: 12,
        timestamp: BASE_TIME + 20_000,
        legalRuns: 6,
        totalRuns: 6,
        event: 'over-break,SIX',
        commText: 'Marizanne Kapp to Jemimah Rodrigues, B0$, lofted over long-on',
        commentaryFormats: {
          bold: { formatId: ['B0$'], formatValue: ['SIX'] },
        },
      }),
    ];

    const balls = parseCricbuzzCommentary(payload(1, commentaryList));

    expect(balls).toHaveLength(8);
    expect(balls.map((ball) => [ball.over, ball.ballInOver])).toEqual([
      [0, 1],
      [0, 4],
      [0, 4],
      [1, 1],
      [1, 2],
      [1, 3],
      [1, 4],
      [1, 6],
    ]);
    expect(new Set(balls.map((ball) => ball.providerBallId)).size).toBe(8);
    expect(balls.map((ball) => ball.providerBallId)).toEqual(
      [...balls].map((ball) => ball.providerBallId).sort((left, right) => left - right),
    );

    expect(balls[0]).toMatchObject({
      innings: 1,
      runsOffBat: 4,
      extraRuns: 0,
      isLegal: true,
      isWicket: false,
      batter: 'Shafali Verma',
      bowler: 'Marizanne Kapp',
      commentary: 'Marizanne Kapp to Shafali Verma, FOUR, driven through the covers',
    });
    expect(balls[1]).toMatchObject({
      runsOffBat: 0,
      extraRuns: 1,
      isLegal: false,
      isWicket: false,
    });
    expect(balls[2]).toMatchObject({
      runsOffBat: 1,
      extraRuns: 0,
      isLegal: true,
    });
    expect(balls[3]).toMatchObject({
      over: 1,
      ballInOver: 1,
      runsOffBat: 4,
      extraRuns: 1,
      isLegal: false,
    });
    expect(balls[4]).toMatchObject({
      runsOffBat: 0,
      extraRuns: 2,
      isLegal: true,
    });
    expect(balls[5]).toMatchObject({
      isWicket: true,
      dismissedBatter: 'Shafali Verma',
      dismissalType: 'caught',
      runsOffBat: 0,
      isLegal: true,
    });
    expect(balls[6]).toMatchObject({
      isWicket: true,
      dismissedBatter: 'Jemimah Rodrigues',
      dismissalType: 'run out',
      batter: 'Harmanpreet Kaur',
    });
    expect(balls[7]).toMatchObject({
      runsOffBat: 6,
      extraRuns: 0,
      isLegal: true,
      isWicket: false,
    });
  });

  it('canonicalises abbreviated dismissal names and ignores run-out misses', () => {
    const commentaryList = [
      entry({
        overNumber: 0.1,
        timestamp: BASE_TIME + 1_000,
        legalRuns: 1,
        totalRuns: 1,
        batsmanStriker: { batName: 'Cameron Bancroft' },
        bowlerStriker: { bowlName: 'Tom Andrews' },
        commText: 'Tom Andrews to Cameron Bancroft, 1 run',
      }),
      entry({
        overNumber: 0.2,
        timestamp: BASE_TIME + 2_000,
        event: 'RUNOUT_MISS',
        legalRuns: 0,
        totalRuns: 1,
        batsmanStriker: { batName: 'Cameron Bancroft' },
        bowlerStriker: { bowlName: 'Tom Andrews' },
        commText: 'Tom Andrews to Cameron Bancroft, B0$, escaped run out',
        commentaryFormats: {
          bold: {
            formatId: ['B0$'],
            formatValue: ['wide', 'Cameron Bancroft escapes the run-out.'],
          },
        },
      }),
      entry({
        overNumber: 0.3,
        timestamp: BASE_TIME + 3_000,
        event: 'WICKET',
        batsmanStriker: { batName: 'Cameron Bancroft' },
        bowlerStriker: { bowlName: 'Tom Andrews' },
        commText: 'Tom Andrews to Cameron Bancroft, B0$ Caught!!',
        commentaryFormats: {
          bold: {
            formatId: ['B0$', 'B1$'],
            formatValue: ['out', 'Bancroft c Ashton Agar b Tom Andrews 3(6)'],
          },
        },
      }),
      entry({
        overNumber: 0.4,
        timestamp: BASE_TIME + 4_000,
        event: 'WICKET',
        batsmanStriker: { batName: 'Zak Crawley' },
        bowlerStriker: { bowlName: 'Tom Andrews' },
        commText: 'Tom Andrews to Zak Crawley, B0$ Run out!!',
        commentaryFormats: {
          bold: {
            formatId: ['B0$', 'B1$'],
            formatValue: ['out', 'Cameron Bancroft run out (Ashton Agar) 1(1)'],
          },
        },
      }),
    ];

    const balls = parseCricbuzzCommentary(payload(1, commentaryList));

    expect(balls).toHaveLength(4);
    expect(balls[1]).toMatchObject({ isWicket: false, isLegal: false, extraRuns: 1 });
    expect(balls[2]).toMatchObject({
      isWicket: true,
      dismissedBatter: 'Cameron Bancroft',
      dismissalType: 'caught',
    });
    expect(balls[3]).toMatchObject({
      isWicket: true,
      batter: 'Zak Crawley',
      dismissedBatter: 'Cameron Bancroft',
      dismissalType: 'run out',
    });
  });

  it('rejects malformed commentary payloads', () => {
    expect(() => parseCricbuzzCommentary({ commentary: 'nope' })).toThrow(
      'Cricbuzz commentary payload invalid',
    );
    expect(() => parseCricbuzzCommentary({})).toThrow('Cricbuzz commentary payload invalid');
  });
});

function mappedFixture(
  providerId: number,
  inningsNumbers: number[],
  currentInnings = Math.max(...inningsNumbers),
): MappedProviderFixture {
  const innings = inningsNumbers.map((number) => ({
    team: `Team ${number}`,
    number,
    runs: 10,
    wickets: 1,
    overs: 1.1,
  }));
  const id = `cricbuzz-${providerId}`;
  return {
    fixture: {
      id,
      title: 'Team 1 vs Team 2',
      status: 'Live',
      competition: 'Series',
      venue: 'Ground',
      innings,
    },
    providerFixture: {
      providerId,
      id,
      title: 'Team 1 vs Team 2',
      venue: 'Ground',
      homeTeam: 'Team 1',
      awayTeam: 'Team 2',
      homeProviderId: 1,
      awayProviderId: 2,
      competition: 'Series',
      statusLabel: 'Live',
      oversPerInnings: 20,
      currentInnings,
      innings,
    },
  };
}

describe('Cricbuzz delivery loader', () => {
  it('isolates failed commentary requests and uses the commentary API with browser headers', async () => {
    const request = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/mcenter/101/full-commentary/1')) {
        return new Response(
          JSON.stringify(
            payload(1, [
              entry({
                overNumber: 0.1,
                timestamp: BASE_TIME + 1_000,
                legalRuns: 1,
                totalRuns: 1,
                commText: 'Marizanne Kapp to Shafali Verma, 1 run',
              }),
            ]),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/mcenter/102/full-commentary/1')) {
        return new Response('blocked', { status: 403 });
      }
      throw new Error('network down');
    });
    const loader = createCricbuzzDeliveryLoader({ concurrency: 2, timeoutMs: 1_000 });

    const result = await loader(request as unknown as typeof fetch, [
      mappedFixture(101, [1]),
      mappedFixture(102, [1]),
    ]);

    expect(result.get('cricbuzz-101')).toHaveLength(1);
    expect(result.get('cricbuzz-102')).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(2);
    const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://www.cricbuzz.com/api/mcenter/101/full-commentary/1');
    expect(init.redirect).toBe('error');
    expect((init.headers as Record<string, string>)['user-agent']).toContain('Mozilla/5.0');
    expect((init.headers as Record<string, string>).accept).toContain('application/json');
  });

  it('caches finalised earlier innings and still refreshes the current innings', async () => {
    const request = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const innings = url.endsWith('/full-commentary/1') ? 1 : 2;
      return new Response(
        JSON.stringify(
          payload(innings, [
            entry({
              overNumber: 0.1,
              timestamp: BASE_TIME + innings * 100_000,
              legalRuns: 1,
              totalRuns: 1,
              commText: `Marizanne Kapp to Shafali Verma, 1 run in innings ${innings}`,
            }),
          ]),
        ),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const loader = createCricbuzzDeliveryLoader({ concurrency: 2 });
    const fixture = mappedFixture(201, [1, 2]);

    const first = await loader(request as unknown as typeof fetch, [fixture]);
    expect(first.get('cricbuzz-201')?.map((ball) => ball.innings)).toEqual([1, 2]);
    expect(request).toHaveBeenCalledTimes(2);

    const second = await loader(request as unknown as typeof fetch, [fixture]);
    expect(second.get('cricbuzz-201')?.map((ball) => ball.innings)).toEqual([1, 2]);
    expect(request).toHaveBeenCalledTimes(3);
    expect(String(request.mock.calls[2]?.[0])).toBe(
      'https://www.cricbuzz.com/api/mcenter/201/full-commentary/2',
    );
  });
});
