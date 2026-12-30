export type MatchStatus = 'upcoming' | 'live' | 'completed';

export interface MatchSummary {
  id: string;
  title: string;
  venue: string;
  homeTeam: string;
  awayTeam: string;
  oversPerInnings: number;
  status: MatchStatus;
  currentInnings: number;
  source: 'club' | 'provider';
  competition: string;
  statusLabel: string;
  isDemo?: true;
}

export interface ScorecardBall {
  seq: number;
  innings: number;
  batter: string;
  bowler: string;
  runsOffBat: number;
  extraRuns: number;
  isLegal: boolean;
  isWicket: boolean;
  dismissedBatter: string | null;
  dismissalType: string | null;
}

export interface InningsScore {
  innings: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
}

export interface BattingLine {
  batter: string;
  runs: number;
  ballsFaced: number;
  fours: number;
  sixes: number;
  dismissed: boolean;
  dismissalType: string | null;
}

export interface BowlingLine {
  bowler: string;
  legalBalls: number;
  overs: string;
  runsConceded: number;
  wickets: number;
}

export interface InningsScorecard extends InningsScore {
  batting: BattingLine[];
  bowling: BowlingLine[];
}

export interface CycleScorecard {
  score: InningsScore;
  innings: InningsScorecard[];
}

export function formatOvers(legalBalls: number): string {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

export function calculateRunRate(runs: number, legalBalls: number): number {
  if (legalBalls === 0) {
    return 0;
  }

  const rate = runs / (legalBalls / 6);
  return Math.round(rate * 100) / 100;
}

function buildInningsScorecard(innings: number, balls: readonly ScorecardBall[]): InningsScorecard {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;

  const batterLines = new Map<string, BattingLine>();
  const bowlerLines = new Map<string, Omit<BowlingLine, 'overs'>>();

  for (const ball of balls) {
    // Runs, wickets and legal-ball counts span every delivery in the innings.
    runs += ball.runsOffBat + ball.extraRuns;
    wickets += ball.isWicket ? 1 : 0;
    legalBalls += ball.isLegal ? 1 : 0;

    // Batting lines appear in order of first appearance by seq.
    let batterLine = batterLines.get(ball.batter);
    if (!batterLine) {
      batterLine = {
        batter: ball.batter,
        runs: 0,
        ballsFaced: 0,
        fours: 0,
        sixes: 0,
        dismissed: false,
        dismissalType: null,
      };
      batterLines.set(ball.batter, batterLine);
    }

    // Illegal deliveries add runs but never advance balls faced; boundaries still
    // follow runsOffBat.
    batterLine.runs += ball.runsOffBat;
    batterLine.ballsFaced += ball.isLegal ? 1 : 0;
    batterLine.fours += ball.runsOffBat === 4 ? 1 : 0;
    batterLine.sixes += ball.runsOffBat === 6 ? 1 : 0;

    // Bowling lines appear in order of first appearance by seq.
    let bowlerLine = bowlerLines.get(ball.bowler);
    if (!bowlerLine) {
      bowlerLine = {
        bowler: ball.bowler,
        legalBalls: 0,
        runsConceded: 0,
        wickets: 0,
      };
      bowlerLines.set(ball.bowler, bowlerLine);
    }

    bowlerLine.legalBalls += ball.isLegal ? 1 : 0;
    // Byes and leg-byes are legal deliveries but are not charged to the bowler;
    // wides and no-balls are illegal deliveries and are charged.
    bowlerLine.runsConceded += ball.runsOffBat + (ball.isLegal ? 0 : ball.extraRuns);
    const dismissal = (ball.dismissalType ?? '').toLowerCase();
    const creditedToBowler =
      ball.isWicket &&
      ![
        'run out',
        'retired',
        'retired hurt',
        'obstructing the field',
        'handled the ball',
        'timed out',
        'absent',
      ].includes(dismissal);
    bowlerLine.wickets += creditedToBowler ? 1 : 0;
  }

  // A batter is dismissed only by a wicket ball naming them as dismissedBatter.
  for (const ball of balls) {
    if (!ball.isWicket || ball.dismissedBatter === null) {
      continue;
    }

    let batterLine = batterLines.get(ball.dismissedBatter);
    if (!batterLine) {
      batterLine = {
        batter: ball.dismissedBatter,
        runs: 0,
        ballsFaced: 0,
        fours: 0,
        sixes: 0,
        dismissed: false,
        dismissalType: null,
      };
      batterLines.set(ball.dismissedBatter, batterLine);
    }
    batterLine.dismissed = true;
    batterLine.dismissalType = ball.dismissalType;
  }

  return {
    innings,
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: calculateRunRate(runs, legalBalls),
    batting: [...batterLines.values()],
    bowling: [...bowlerLines.values()].map((line) => ({
      ...line,
      overs: formatOvers(line.legalBalls),
    })),
  };
}

/**
 * Builds factual aggregates for one cycle from balls already filtered to that cycle.
 * The input is expected in seq ascending order. No DB or mutation is performed.
 */
export function buildCycleScorecard(
  match: Pick<MatchSummary, 'currentInnings'>,
  orderedBalls: readonly ScorecardBall[],
): CycleScorecard {
  const balls = [...orderedBalls].sort((left, right) => left.seq - right.seq);
  const ballsByInnings = new Map<number, ScorecardBall[]>();

  for (const ball of balls) {
    const existing = ballsByInnings.get(ball.innings);
    if (existing) {
      existing.push(ball);
    } else {
      ballsByInnings.set(ball.innings, [ball]);
    }
  }

  const innings = [...ballsByInnings.entries()]
    .sort(([left], [right]) => left - right)
    .map(([inningsNumber, inningsBalls]) => buildInningsScorecard(inningsNumber, inningsBalls));

  const current = innings.find((item) => item.innings === match.currentInnings);
  const score: InningsScore = current
    ? {
        innings: current.innings,
        runs: current.runs,
        wickets: current.wickets,
        legalBalls: current.legalBalls,
        overs: current.overs,
        runRate: current.runRate,
      }
    : {
        innings: match.currentInnings,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        overs: formatOvers(0),
        runRate: 0,
      };

  return { score, innings };
}
