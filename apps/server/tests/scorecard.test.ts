import { describe, expect, it } from 'vitest';
import { buildCycleScorecard, type ScorecardBall } from '../src/modules/matches/scorecard.js';

function ball(seq: number, overrides: Omit<Partial<ScorecardBall>, 'seq'> = {}): ScorecardBall {
  return {
    seq,
    innings: 1,
    batter: 'Batter A',
    bowler: 'Bowler X',
    runsOffBat: 0,
    extraRuns: 0,
    isLegal: true,
    isWicket: false,
    dismissedBatter: null,
    dismissalType: null,
    ...overrides,
  };
}

describe('scorecard domain', () => {
  it('returns zeros and no innings for empty balls', () => {
    const result = buildCycleScorecard({ currentInnings: 2 }, []);

    expect(result).toEqual({
      score: {
        innings: 2,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        overs: '0.0',
        runRate: 0,
      },
      innings: [],
    });
  });

  it('aggregates runs, wickets, legal balls, overs and rounded run rate', () => {
    const balls = [
      ball(1, { runsOffBat: 1 }),
      ball(2, { runsOffBat: 4 }),
      ball(3, { extraRuns: 1, isLegal: false }),
      ball(4, { runsOffBat: 6 }),
      ball(5, { batter: 'Batter B' }),
      ball(6, { batter: 'Batter B', runsOffBat: 1 }),
      ball(7, { batter: 'Batter B', runsOffBat: 1 }),
    ];

    const result = buildCycleScorecard({ currentInnings: 1 }, balls);

    expect(result.score).toEqual({
      innings: 1,
      runs: 14,
      wickets: 0,
      legalBalls: 6,
      overs: '1.0',
      runRate: 14,
    });

    const fiveRunsSevenLegal = buildCycleScorecard({ currentInnings: 1 }, [
      ball(1, { runsOffBat: 4 }),
      ball(2, { runsOffBat: 1 }),
      ball(3, { extraRuns: 0 }),
      ball(4),
      ball(5),
      ball(6),
      ball(7),
    ]);

    expect(fiveRunsSevenLegal.score).toMatchObject({
      runs: 5,
      legalBalls: 7,
      overs: '1.1',
      runRate: 4.29,
    });
  });

  it('adds illegal-delivery runs without advancing legal balls or balls faced', () => {
    const result = buildCycleScorecard({ currentInnings: 1 }, [
      ball(1, { batter: 'Batter A', bowler: 'Bowler X', runsOffBat: 4 }),
      ball(2, {
        batter: 'Batter B',
        bowler: 'Bowler Y',
        extraRuns: 2,
        isLegal: false,
      }),
    ]);

    expect(result.score).toMatchObject({
      runs: 6,
      legalBalls: 1,
      overs: '0.1',
      runRate: 36,
    });
    expect(result.innings[0]?.batting).toEqual([
      {
        batter: 'Batter A',
        runs: 4,
        ballsFaced: 1,
        fours: 1,
        sixes: 0,
        dismissed: false,
        dismissalType: null,
      },
      {
        batter: 'Batter B',
        runs: 0,
        ballsFaced: 0,
        fours: 0,
        sixes: 0,
        dismissed: false,
        dismissalType: null,
      },
    ]);
    expect(result.innings[0]?.bowling).toEqual([
      {
        bowler: 'Bowler X',
        legalBalls: 1,
        overs: '0.1',
        runsConceded: 4,
        wickets: 0,
      },
      {
        bowler: 'Bowler Y',
        legalBalls: 0,
        overs: '0.0',
        runsConceded: 2,
        wickets: 0,
      },
    ]);
  });

  it('counts boundaries only for exact fours and sixes', () => {
    const result = buildCycleScorecard({ currentInnings: 1 }, [
      ball(1, { runsOffBat: 4 }),
      ball(2, { runsOffBat: 6 }),
      ball(3, { runsOffBat: 5 }),
      ball(4, { runsOffBat: 0 }),
    ]);

    expect(result.innings[0]?.batting[0]).toEqual({
      batter: 'Batter A',
      runs: 15,
      ballsFaced: 4,
      fours: 1,
      sixes: 1,
      dismissed: false,
      dismissalType: null,
    });
  });

  it('records wicket dismissals and credits wickets to bowlers', () => {
    const result = buildCycleScorecard({ currentInnings: 1 }, [
      ball(1, {
        batter: 'Batter A',
        bowler: 'Bowler X',
        isWicket: true,
        dismissedBatter: 'Batter A',
        dismissalType: 'caught',
      }),
      ball(2, {
        batter: 'Batter B',
        bowler: 'Bowler Y',
        isWicket: true,
        dismissedBatter: 'Batter B',
        dismissalType: 'bowled',
      }),
      ball(3, { batter: 'Batter C', bowler: 'Bowler Y', runsOffBat: 1 }),
    ]);

    expect(result.score).toMatchObject({ runs: 1, wickets: 2, legalBalls: 3 });
    expect(result.innings[0]?.batting).toEqual([
      {
        batter: 'Batter A',
        runs: 0,
        ballsFaced: 1,
        fours: 0,
        sixes: 0,
        dismissed: true,
        dismissalType: 'caught',
      },
      {
        batter: 'Batter B',
        runs: 0,
        ballsFaced: 1,
        fours: 0,
        sixes: 0,
        dismissed: true,
        dismissalType: 'bowled',
      },
      {
        batter: 'Batter C',
        runs: 1,
        ballsFaced: 1,
        fours: 0,
        sixes: 0,
        dismissed: false,
        dismissalType: null,
      },
    ]);
    expect(result.innings[0]?.bowling).toEqual([
      {
        bowler: 'Bowler X',
        legalBalls: 1,
        overs: '0.1',
        runsConceded: 0,
        wickets: 1,
      },
      {
        bowler: 'Bowler Y',
        legalBalls: 2,
        overs: '0.2',
        runsConceded: 1,
        wickets: 1,
      },
    ]);
  });

  it('keeps batting and bowling lines in first-appearance order by seq', () => {
    const result = buildCycleScorecard({ currentInnings: 1 }, [
      ball(3, { batter: 'Batter B', bowler: 'Bowler X', runsOffBat: 1 }),
      ball(1, { batter: 'Batter A', bowler: 'Bowler Y', runsOffBat: 1 }),
      ball(2, { batter: 'Batter B', bowler: 'Bowler Y', runsOffBat: 2 }),
    ]);

    expect(result.innings[0]?.batting.map((line) => line.batter)).toEqual(['Batter A', 'Batter B']);
    expect(result.innings[0]?.bowling.map((line) => line.bowler)).toEqual(['Bowler Y', 'Bowler X']);
  });

  it('groups innings ascending and takes the score for match.currentInnings', () => {
    const result = buildCycleScorecard({ currentInnings: 2 }, [
      ball(1, { innings: 2, runsOffBat: 4 }),
      ball(2, { innings: 1, runsOffBat: 1 }),
      ball(3, { innings: 2, runsOffBat: 2 }),
    ]);

    expect(result.innings.map((item) => item.innings)).toEqual([1, 2]);
    expect(result.innings[0]).toMatchObject({ innings: 1, runs: 1, legalBalls: 1 });
    expect(result.innings[1]).toMatchObject({ innings: 2, runs: 6, legalBalls: 2 });
    expect(result.score).toEqual({
      innings: 2,
      runs: 6,
      wickets: 0,
      legalBalls: 2,
      overs: '0.2',
      runRate: 18,
    });
  });
});
