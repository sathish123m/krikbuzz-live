import { and, asc, desc, eq, lte } from 'drizzle-orm';
import { buildNumericTokens } from '../../ai/grounding.js';
import type { Database } from '../../db/client.js';
import { balls, matches, type OfficialScoreSnapshot } from '../../db/schema.js';
import { AnalysisServiceError } from './analysis.errors.js';
import { ballSelection, type BallDto, type BallRow } from '../matches/matches.service.js';
import { mergeOfficialScorecard, officialCurrentScore } from '../matches/official-score.js';
import {
  buildCycleScorecard,
  type InningsScore,
  type InningsScorecard,
  type MatchStatus,
} from '../matches/scorecard.js';

export interface MatchFacts {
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
  isDemo: boolean;
  officialScore: OfficialScoreSnapshot | null;
}

export interface BallFacts {
  cycle: number;
  innings: number;
  over: number;
  ballInOver: number;
  batter: string;
  bowler: string;
  runsOffBat: number;
  extraRuns: number;
  isLegal: boolean;
  isWicket: boolean;
  dismissedBatter: string | null;
  dismissalType: string | null;
}

export interface TargetFacts {
  target: number;
  runsScored: number;
  runsNeeded: number;
  ballsRemaining: number;
  reached: boolean;
}

export interface FactSheet {
  facts: string[];
  text: string;
  numericTokens: string[];
}

export interface BallFactSheet extends FactSheet {
  kind: 'ball';
  match: MatchFacts;
  cycle: number;
  ball: BallFacts;
  innings: InningsScorecard;
  battingTeam: string;
  bowlingTeam: string;
}

export interface MatchFactSheet extends FactSheet {
  kind: 'match';
  match: MatchFacts;
  cycle: number;
  score: InningsScore;
  scorecard: InningsScorecard[];
  recentBalls: BallFacts[];
  target: TargetFacts | null;
}

const matchSelection = {
  id: matches.id,
  title: matches.title,
  venue: matches.venue,
  homeTeam: matches.homeTeam,
  awayTeam: matches.awayTeam,
  oversPerInnings: matches.oversPerInnings,
  status: matches.status,
  currentInnings: matches.currentInnings,
  source: matches.source,
  competition: matches.competition,
  statusLabel: matches.statusLabel,
  isDemo: matches.isDemo,
  officialScore: matches.officialScore,
} as const;

function toMatchFacts(row: {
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
  isDemo: boolean;
  officialScore: OfficialScoreSnapshot | null;
}): MatchFacts {
  return {
    title: row.title,
    venue: row.venue,
    homeTeam: row.homeTeam,
    awayTeam: row.awayTeam,
    oversPerInnings: row.oversPerInnings,
    status: row.status,
    currentInnings: row.currentInnings,
    source: row.source,
    competition: row.competition,
    statusLabel: row.statusLabel,
    isDemo: row.isDemo,
    officialScore: row.officialScore,
  };
}

function toBallFacts(ball: BallDto | BallRow): BallFacts {
  return {
    cycle: ball.cycle,
    innings: ball.innings,
    over: ball.over,
    ballInOver: ball.ballInOver,
    batter: ball.batter,
    bowler: ball.bowler,
    runsOffBat: ball.runsOffBat,
    extraRuns: ball.extraRuns,
    isLegal: ball.isLegal,
    isWicket: ball.isWicket,
    dismissedBatter: ball.dismissedBatter,
    dismissalType: ball.dismissalType,
  };
}

export function battingTeamForInnings(
  innings: number,
  match: Pick<MatchFacts, 'homeTeam' | 'awayTeam'>,
): string {
  return innings === 1 ? match.homeTeam : match.awayTeam;
}

export function bowlingTeamForInnings(
  innings: number,
  match: Pick<MatchFacts, 'homeTeam' | 'awayTeam'>,
): string {
  return innings === 1 ? match.awayTeam : match.homeTeam;
}

function baseMatchFactLines(match: MatchFacts): string[] {
  const lines = [
    `Match: ${match.title} at ${match.venue}.`,
    `Teams: ${match.homeTeam} against ${match.awayTeam}.`,
    `Overs per innings: ${match.oversPerInnings}.`,
  ];
  if (match.isDemo) {
    lines.push('Data source: simulated demo match, not a real cricket fixture.');
  }
  if (match.source === 'provider') {
    lines.push('Data source: official live cricket score feed.');
    if (match.competition) lines.push(`Competition: ${match.competition}.`);
    if (match.statusLabel) lines.push(`Provider status: ${match.statusLabel}.`);
  }
  return lines;
}

function inningsFactLines(innings: InningsScorecard, match: MatchFacts): string[] {
  const battingTeam = battingTeamForInnings(innings.innings, match);
  const bowlingTeam = bowlingTeamForInnings(innings.innings, match);
  const completedOvers = Math.floor(innings.legalBalls / 6);
  const ballsIntoOver = innings.legalBalls % 6;
  const lines = [
    `Innings ${innings.innings}: ${battingTeam} batting against ${bowlingTeam}.`,
    `Innings ${innings.innings} score: ${innings.runs}/${innings.wickets} in ${innings.overs} overs (${completedOvers} completed overs and ${ballsIntoOver} balls into the current over), legal balls ${innings.legalBalls}, run rate ${innings.runRate}.`,
  ];

  for (const line of innings.batting) {
    lines.push(
      `Batting: ${line.batter} scored ${line.runs} runs from ${line.ballsFaced} balls with ${line.fours} fours and ${line.sixes} sixes, dismissed ${line.dismissed ? 'yes' : 'no'}${line.dismissalType ? ` (${line.dismissalType})` : ''}.`,
    );
  }

  for (const line of innings.bowling) {
    lines.push(
      `Bowling: ${line.bowler} bowled ${line.overs} overs from ${line.legalBalls} legal balls, conceded ${line.runsConceded} runs, took ${line.wickets} wickets.`,
    );
  }

  return lines;
}

function deliveryFactLines(ball: BallFacts): string[] {
  const lines = [
    `Delivery: over index ${ball.over}, ball ${ball.ballInOver}, formatted over ${ball.over}.${ball.ballInOver}, batter ${ball.batter}, bowler ${ball.bowler}.`,
    `Outcome: runs off bat ${ball.runsOffBat}, extra runs ${ball.extraRuns}, total runs ${ball.runsOffBat + ball.extraRuns}, legal ${ball.isLegal ? 'yes' : 'no'}, wicket ${ball.isWicket ? 'yes' : 'no'}.`,
  ];

  if (ball.isWicket) {
    lines.push(
      `Dismissal: ${ball.dismissedBatter ?? ball.batter} dismissed ${ball.dismissalType ?? 'by the bowler'}.`,
    );
  }

  return lines;
}

function recentBallFactLines(ball: BallFacts, match: MatchFacts): string[] {
  const battingTeam = battingTeamForInnings(ball.innings, match);
  const bowlingTeam = bowlingTeamForInnings(ball.innings, match);
  const dismissal = ball.isWicket
    ? `, dismissed ${ball.dismissedBatter ?? ball.batter} ${ball.dismissalType ?? 'wicket'}`
    : '';

  return [
    `Recent delivery: innings ${ball.innings}, ${battingTeam} batting against ${bowlingTeam}, over index ${ball.over}, ball ${ball.ballInOver}, formatted over ${ball.over}.${ball.ballInOver}, batter ${ball.batter}, bowler ${ball.bowler}, runs off bat ${ball.runsOffBat}, extra runs ${ball.extraRuns}, total runs ${ball.runsOffBat + ball.extraRuns}, legal ${ball.isLegal ? 'yes' : 'no'}, wicket ${ball.isWicket ? 'yes' : 'no'}${dismissal}.`,
  ];
}

function targetFactLines(target: TargetFacts): string[] {
  const lines = [
    `Target: ${target.target}. Runs scored in chase: ${target.runsScored}. Runs needed: ${target.runsNeeded}. Balls remaining: ${target.ballsRemaining}.`,
  ];

  if (target.reached) {
    lines.push('The target has been reached.');
  }

  return lines;
}

function withFactMetadata<T extends object>(facts: string[], details: T): FactSheet & T {
  return {
    ...details,
    facts,
    text: facts.join('\n'),
    numericTokens: buildNumericTokens(facts),
  };
}

async function getMatchOrThrow(database: Database, matchId: string): Promise<MatchFacts> {
  const [match] = await database
    .select(matchSelection)
    .from(matches)
    .where(eq(matches.id, matchId))
    .limit(1);

  if (!match) {
    throw new AnalysisServiceError(404, 'MATCH_NOT_FOUND', 'Match not found');
  }

  return toMatchFacts(match);
}

async function selectCycleBalls(
  database: Database,
  matchId: string,
  cycle: number,
): Promise<BallRow[]> {
  return database
    .select(ballSelection)
    .from(balls)
    .where(and(eq(balls.matchId, matchId), eq(balls.cycle, cycle)))
    .orderBy(asc(balls.seq));
}

function emptyInnings(innings: number): InningsScorecard {
  return {
    innings,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    overs: '0.0',
    runRate: 0,
    batting: [],
    bowling: [],
  };
}

export async function buildBallFactSheet(
  database: Database,
  matchId: string,
  ball: BallDto,
): Promise<BallFactSheet> {
  const match = await getMatchOrThrow(database, matchId);

  const rows = await database
    .select(ballSelection)
    .from(balls)
    .where(
      and(
        eq(balls.matchId, matchId),
        eq(balls.cycle, ball.cycle),
        lte(balls.seq, ball.seq),
        eq(balls.innings, ball.innings),
      ),
    )
    .orderBy(asc(balls.seq));

  const scorecard = buildCycleScorecard(match, rows);
  const innings =
    scorecard.innings.find((entry) => entry.innings === ball.innings) ?? emptyInnings(ball.innings);
  const ballFacts = toBallFacts(ball);
  const battingTeam = battingTeamForInnings(ball.innings, match);
  const bowlingTeam = bowlingTeamForInnings(ball.innings, match);
  const facts = [
    ...baseMatchFactLines(match),
    `Ball cycle: ${ball.cycle}.`,
    ...inningsFactLines(innings, match),
    ...deliveryFactLines(ballFacts),
  ];

  return withFactMetadata(facts, {
    kind: 'ball' as const,
    match,
    cycle: ball.cycle,
    ball: ballFacts,
    innings,
    battingTeam,
    bowlingTeam,
  });
}

export async function buildMatchFactSheet(
  database: Database,
  matchId: string,
): Promise<MatchFactSheet> {
  const match = await getMatchOrThrow(database, matchId);

  const [latestCycleRow] = await database
    .select({ cycle: balls.cycle })
    .from(balls)
    .where(eq(balls.matchId, matchId))
    .orderBy(desc(balls.cycle))
    .limit(1);
  const cycle = latestCycleRow?.cycle ?? 1;

  const rows = await selectCycleBalls(database, matchId, cycle);
  const computed = buildCycleScorecard(match, rows);
  const isProvider = match.source === 'provider';
  const official = isProvider
    ? officialCurrentScore(match.officialScore, match.currentInnings)
    : null;
  const score = official ?? computed.score;
  const innings =
    isProvider && match.officialScore
      ? mergeOfficialScorecard(match.officialScore, computed.innings)
      : computed.innings;
  const recentBalls = rows.slice(-10).map(toBallFacts);
  const hasBallDetail = innings.some(
    (entry) => entry.batting.length > 0 || entry.bowling.length > 0,
  );

  const facts = [
    ...baseMatchFactLines(match),
    `Status: ${match.status}.`,
    `Match current innings: ${match.currentInnings}.`,
    `Latest cycle: ${cycle}.`,
    `${official ? 'Official current score' : 'Current score'}: ${score.runs}/${score.wickets} in ${score.overs} overs (${Math.floor(score.legalBalls / 6)} completed overs and ${score.legalBalls % 6} balls into the current over), legal balls ${score.legalBalls}, run rate ${score.runRate}, innings ${score.innings}.`,
  ];

  for (const inning of innings) {
    facts.push(...inningsFactLines(inning, match));
  }
  if (isProvider && !hasBallDetail) {
    facts.push(
      'Ball-by-ball batting and bowling figures are not available from the provider feed for this match.',
    );
  }

  if (recentBalls.length > 0) {
    facts.push('Recent deliveries:');
    for (const recentBall of recentBalls) {
      facts.push(...recentBallFactLines(recentBall, match));
    }
  }

  const firstInnings = innings.find((entry) => entry.innings === 1);
  const secondInnings = innings.find((entry) => entry.innings === 2);
  let target: TargetFacts | null = null;

  if (firstInnings && (match.currentInnings >= 2 || secondInnings !== undefined)) {
    const targetRuns = firstInnings.runs + 1;
    const runsScored = secondInnings?.runs ?? 0;
    const runsNeeded = Math.max(0, targetRuns - runsScored);
    const ballsRemaining = Math.max(
      0,
      match.oversPerInnings * 6 - (secondInnings?.legalBalls ?? 0),
    );

    target = {
      target: targetRuns,
      runsScored,
      runsNeeded,
      ballsRemaining,
      reached: runsNeeded === 0,
    };
    facts.push(...targetFactLines(target));
  } else {
    facts.push('Target is not set yet.');
  }

  return withFactMetadata(facts, {
    kind: 'match' as const,
    match,
    cycle,
    score,
    scorecard: innings,
    recentBalls,
    target,
  });
}
