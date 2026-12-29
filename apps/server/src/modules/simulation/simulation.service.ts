import { count as countRows, desc, eq, sql } from 'drizzle-orm';
import { db, type Database } from '../../db/client.js';
import { balls, matches } from '../../db/schema.js';
import { createRealtimeHub, type RealtimeHub } from '../../realtime/hub.js';
import { createCommentaryService, type CommentaryService } from '../analysis/commentary.service.js';
import {
  createMatchesService,
  type BallDto,
  type MatchesService,
} from '../matches/matches.service.js';
import type { MatchSummary } from '../matches/scorecard.js';
import {
  createSettlementService,
  type SettlementService,
} from '../predictions/settlement.service.js';
import { generateMatchScript } from './script.js';

export type SimulationErrorCode = 'MATCH_NOT_FOUND' | 'MATCH_COMPLETED' | 'SIMULATION_IN_PROGRESS';

export class SimulationServiceError extends Error {
  readonly status: number;
  readonly code: SimulationErrorCode;

  constructor(status: number, code: SimulationErrorCode, message: string) {
    super(message);
    this.name = 'SimulationServiceError';
    this.status = status;
    this.code = code;
  }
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
} as const;

export interface SimulateMatchResult {
  balls: BallDto[];
  match: MatchSummary;
  completed: boolean;
}

export interface SimulateMatchOptions {
  cycle?: number;
  useAiForCommentary?: (ball: BallDto) => boolean;
}

export interface SimulationService {
  simulateMatch(
    matchId: string,
    count: number,
    options?: SimulateMatchOptions,
  ): Promise<SimulateMatchResult>;
}

export interface SimulationServiceDependencies {
  commentaryService?: CommentaryService;
  database?: Database;
  matchesService?: MatchesService;
  realtimeHub?: RealtimeHub;
  settlementService?: SettlementService;
}

export function createSimulationService(
  dependencies: SimulationServiceDependencies = {},
): SimulationService {
  const database = dependencies.database ?? db;
  const matchesService = dependencies.matchesService ?? createMatchesService(database);
  const realtimeHub = dependencies.realtimeHub ?? createRealtimeHub();
  const commentaryService =
    dependencies.commentaryService ?? createCommentaryService({ database, realtimeHub });
  const settlementService = dependencies.settlementService ?? createSettlementService(database);

  async function getMatchSummary(matchId: string): Promise<MatchSummary | undefined> {
    const [match] = await database
      .select(matchSelection)
      .from(matches)
      .where(eq(matches.id, matchId))
      .limit(1);
    return match;
  }

  async function advance(
    matchId: string,
    count: number,
    options: SimulateMatchOptions = {},
  ): Promise<SimulateMatchResult> {
    const match = await getMatchSummary(matchId);

    if (!match) {
      throw new SimulationServiceError(404, 'MATCH_NOT_FOUND', 'Match not found');
    }
    if (match.status === 'completed') {
      throw new SimulationServiceError(409, 'MATCH_COMPLETED', 'Match is already completed');
    }

    // Read the script position and ledger revision from the same DB snapshot.
    const [position] = await database
      .select({
        cycle: balls.cycle,
        count: countRows(),
        lastSeq: sql<number>`max(max(${balls.seq})) over ()`,
      })
      .from(balls)
      .where(eq(balls.matchId, matchId))
      .groupBy(balls.cycle)
      .orderBy(desc(balls.cycle))
      .limit(1);
    const latestCycle = options.cycle ?? position?.cycle ?? 1;
    const existingCount =
      position?.cycle === latestCycle && options.cycle === undefined ? position.count : 0;

    const script = generateMatchScript({ ...match, cycle: latestCycle });
    const selected = script.slice(existingCount, existingCount + count);
    const ingested: BallDto[] = [];

    for (let index = 0; index < selected.length; index += 1) {
      const scriptBall = selected[index];
      if (!scriptBall) {
        continue;
      }

      const scriptIndex = existingCount + index;
      const isFinalBall = scriptIndex === script.length - 1;
      const ball = await matchesService.ingestBall(matchId, scriptBall, {
        markCompleted: isFinalBall,
        expectedSeq: (position?.lastSeq ?? 0) + index + 1,
      });

      await settlementService.settleCompletedOvers(matchId);
      realtimeHub.publishBall(matchId, ball);
      try {
        commentaryService.onBallCommitted(matchId, ball, {
          useAi: options.useAiForCommentary?.(ball) ?? true,
        });
      } catch {
        // Commentary must never break simulation or ball publishing.
      }
      ingested.push(ball);
    }

    const refreshedMatch = await getMatchSummary(matchId);
    if (!refreshedMatch) {
      throw new SimulationServiceError(404, 'MATCH_NOT_FOUND', 'Match not found');
    }

    return {
      balls: ingested,
      match: refreshedMatch,
      completed: refreshedMatch.status === 'completed',
    };
  }
  const running = new Set<string>();
  return {
    async simulateMatch(matchId, count, options = {}) {
      if (running.has(matchId)) {
        throw new SimulationServiceError(
          409,
          'SIMULATION_IN_PROGRESS',
          'Simulation already in progress',
        );
      }
      running.add(matchId);
      try {
        return await advance(matchId, count, options);
      } finally {
        running.delete(matchId);
      }
    },
  };
}
