import type { IngestBallInput } from '../matches/matches.schema.js';

export interface SimulationMatchInput {
  id: string;
  homeTeam: string;
  awayTeam: string;
  oversPerInnings: number;
  cycle?: number;
}

export type SimulationBallInput = IngestBallInput;

interface TeamRoster {
  team: string;
  batters: string[];
  bowlers: string[];
}

const ROSTERS: Record<string, { batters: string[]; bowlers: string[] }> = {
  India: {
    batters: [
      'Rohit Sharma',
      'Shubman Gill',
      'Virat Kohli',
      'Shreyas Iyer',
      'KL Rahul',
      'Hardik Pandya',
      'Ravindra Jadeja',
      'Axar Patel',
      'Kuldeep Yadav',
      'Mohammed Siraj',
      'Jasprit Bumrah',
    ],
    bowlers: [
      'Jasprit Bumrah',
      'Mohammed Siraj',
      'Kuldeep Yadav',
      'Ravindra Jadeja',
      'Hardik Pandya',
    ],
  },
  Australia: {
    batters: [
      'Travis Head',
      'David Warner',
      'Mitchell Marsh',
      'Steve Smith',
      'Marnus Labuschagne',
      'Glenn Maxwell',
      'Marcus Stoinis',
      'Matthew Wade',
      'Pat Cummins',
      'Mitchell Starc',
      'Adam Zampa',
    ],
    bowlers: ['Mitchell Starc', 'Pat Cummins', 'Josh Hazlewood', 'Adam Zampa', 'Glenn Maxwell'],
  },
};

const DISMISSAL_TYPES = ['bowled', 'caught', 'lbw', 'stumped', 'run out'] as const;
const RUN_OUTCOMES = [0, 1, 1, 2, 0, 4, 1, 0, 6, 2, 0, 1, 3, 0, 4, 1, 0, 2, 6, 1] as const;

function rosterFor(team: string): TeamRoster {
  const known = ROSTERS[team];
  if (known) {
    return { team, ...known };
  }

  const label = team.trim().slice(0, 60) || 'Team';
  return {
    team,
    batters: Array.from({ length: 11 }, (_, index) => `${label} Batter ${index + 1}`),
    bowlers: Array.from({ length: 5 }, (_, index) => `${label} Bowler ${index + 1}`),
  };
}

function hashString(value: string): number {
  let hash = 2166136261;

  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }

  return hash >>> 0;
}

function createPrng(seed: number): () => number {
  let state = seed >>> 0;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateMatchScript(match: SimulationMatchInput): SimulationBallInput[] {
  const cycle = match.cycle ?? 1;
  const oversPerInnings = match.oversPerInnings;
  const maxLegalBalls = oversPerInnings * 6;
  const rng = createPrng(hashString(`krikbuzz-match-simulation-v1:${match.id}:${cycle}`));
  const home = rosterFor(match.homeTeam);
  const away = rosterFor(match.awayTeam);
  const script: SimulationBallInput[] = [];

  function generateInnings(
    innings: 1 | 2,
    batting: TeamRoster,
    bowling: TeamRoster,
    target?: number,
  ): { runs: number } {
    let runs = 0;
    let wickets = 0;
    let legalBalls = 0;
    let batterIndex = 0;
    let lastIllegalOver = -1;

    while (legalBalls < maxLegalBalls && wickets < 10) {
      const over = Math.floor(legalBalls / 6);
      const ballInOver = (legalBalls % 6) + 1;
      const batter =
        batting.batters[Math.min(batterIndex, batting.batters.length - 1)] ??
        `${batting.team} Batter ${batterIndex + 1}`;
      const bowlerIndex = over % bowling.bowlers.length;
      const bowler = bowling.bowlers[bowlerIndex] ?? `${bowling.team} Bowler ${bowlerIndex + 1}`;

      // At most one illegal delivery per over keeps scripts deterministic and compact.
      if (over !== lastIllegalOver && rng() < 0.08) {
        lastIllegalOver = over;
        const extraRuns = rng() < 0.5 ? 1 : 2;
        runs += extraRuns;

        script.push({
          cycle,
          innings,
          over,
          ballInOver,
          batter,
          bowler,
          runsOffBat: 0,
          extraRuns,
          isLegal: false,
          isWicket: false,
          commentary: `${bowler} bowls a ${extraRuns === 1 ? 'wide' : 'no-ball'} to ${batter}`,
        });

        if (target !== undefined && runs >= target) {
          break;
        }
        // Illegal deliveries repeat the same over/ballInOver and do not advance legal balls.
        continue;
      }

      const isWicket = rng() < 0.07;

      if (isWicket) {
        const dismissalIndex = Math.floor(rng() * DISMISSAL_TYPES.length);
        const dismissalType = DISMISSAL_TYPES[dismissalIndex] ?? 'bowled';
        wickets += 1;

        script.push({
          cycle,
          innings,
          over,
          ballInOver,
          batter,
          bowler,
          runsOffBat: 0,
          extraRuns: 0,
          isLegal: true,
          isWicket: true,
          dismissedBatter: batter,
          dismissalType,
          commentary: `${batter} dismissed ${dismissalType} by ${bowler}`,
        });

        legalBalls += 1;
        batterIndex = Math.min(batterIndex + 1, batting.batters.length - 1);

        if (target !== undefined && runs >= target) {
          break;
        }
        continue;
      }

      const outcomeIndex = Math.floor(rng() * RUN_OUTCOMES.length);
      const runsOffBat = RUN_OUTCOMES[outcomeIndex] ?? 0;
      runs += runsOffBat;

      script.push({
        cycle,
        innings,
        over,
        ballInOver,
        batter,
        bowler,
        runsOffBat,
        extraRuns: 0,
        isLegal: true,
        isWicket: false,
        commentary: `${bowler} to ${batter}, ${runsOffBat} run${runsOffBat === 1 ? '' : 's'}`,
      });

      legalBalls += 1;

      if (target !== undefined && runs >= target) {
        break;
      }
    }

    return { runs };
  }

  const firstInnings = generateInnings(1, home, away);
  generateInnings(2, away, home, firstInnings.runs + 1);

  return script;
}
