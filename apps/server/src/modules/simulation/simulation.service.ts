import { and, count as countRows, desc, eq } from 'drizzle-orm';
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

export type SimulationErrorCode = 'MATCH_NOT_FOUND' | 'MATCH_COMPLETED';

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
} as const;

export interface SimulateMatchResult {
  balls: BallDto[];
  match: MatchSummary;
  completed: boolean;
}

export interface SimulationService {
  simulateMatch(matchId: string, count: number): Promise<SimulateMatchResult>;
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

  return {
    async simulateMatch(matchId: string, count: number): Promise<SimulateMatchResult> {
      const match = await getMatchSummary(matchId);

      if (!match) {
        throw new SimulationServiceError(404, 'MATCH_NOT_FOUND', 'Match not found');
      }
      if (match.status === 'completed') {
        throw new SimulationServiceError(409, 'MATCH_COMPLETED', 'Match is already completed');
      }

      const [latestCycleRow] = await database
        .select({ cycle: balls.cycle })
        .from(balls)
        .where(eq(balls.matchId, matchId))
        .orderBy(desc(balls.cycle))
        .limit(1);
      const latestCycle = latestCycleRow?.cycle ?? 1;

      const [existingCountRow] = await database
        .select({ value: countRows() })
        .from(balls)
        .where(and(eq(balls.matchId, matchId), eq(balls.cycle, latestCycle)));
      const existingCount = existingCountRow?.value ?? 0;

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
        });

        await settlementService.settleCompletedOvers(matchId);
        realtimeHub.publishBall(matchId, ball);
        try {
          commentaryService.onBallCommitted(matchId, ball);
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
    },
  };
}
