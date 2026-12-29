import { and, desc, eq, lt } from 'drizzle-orm';
import { db, type Database } from '../../db/client.js';
import { balls, matches, overSettlements, predictions } from '../../db/schema.js';
import { createRealtimeHub, type RealtimeHub } from '../../realtime/hub.js';
import { createCommentaryService, type CommentaryService } from '../analysis/commentary.service.js';
import { createMatchesService, type MatchesService } from '../matches/matches.service.js';
import {
  createSettlementService,
  type SettlementService,
} from '../predictions/settlement.service.js';
import { createSimulationService, type SimulationService } from './simulation.service.js';

export const DEMO_MATCH_ID = 'demo-simulation';
export const DEMO_MATCH_TITLE = 'India vs Australia — Simulated Demo';
export const DEMO_MATCH_VENUE = 'Simulated match · no real venue';
export const DEMO_MATCH_COMPETITION = 'Demo simulation';
export const DEMO_MATCH_STATUS_LABEL = 'Simulated · autoplay';

const DEFAULT_INTERVAL_MS = 4000;
const DEFAULT_OVERS_PER_INNINGS = 10;
const DEFAULT_AI_COMMENTARY_INTERVAL_MS = 120_000;
const ERROR_LOG_INTERVAL_MS = 60_000;

export interface DemoMatchLoopOptions {
  database?: Database;
  simulationService?: SimulationService;
  commentaryService?: CommentaryService;
  matchesService?: MatchesService;
  realtimeHub?: RealtimeHub;
  settlementService?: SettlementService;
  intervalMs?: number;
  oversPerInnings?: number;
  aiCommentaryIntervalMs?: number;
  onError?: (error: unknown) => void;
}

export interface DemoMatchLoop {
  ensureMatch(): Promise<void>;
  advanceOnce(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

export function createDemoMatchLoop(options: DemoMatchLoopOptions = {}): DemoMatchLoop {
  const database = options.database ?? db;
  const realtimeHub = options.realtimeHub ?? createRealtimeHub();
  const commentaryService =
    options.commentaryService ?? createCommentaryService({ database, realtimeHub });
  const matchesService = options.matchesService ?? createMatchesService(database);
  const settlementService = options.settlementService ?? createSettlementService(database);
  const simulationService =
    options.simulationService ??
    createSimulationService({
      database,
      matchesService,
      realtimeHub,
      settlementService,
      commentaryService,
    });

  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const oversPerInnings = options.oversPerInnings ?? DEFAULT_OVERS_PER_INNINGS;
  const aiCommentaryIntervalMs =
    options.aiCommentaryIntervalMs ?? DEFAULT_AI_COMMENTARY_INTERVAL_MS;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  let stopped = false;
  let activeTick: Promise<void> | undefined;
  let lastAiCommentaryAt = 0;
  let lastErrorLoggedAt = 0;

  function reportError(error: unknown): void {
    if (options.onError) {
      options.onError(error);
      return;
    }
    const now = Date.now();
    if (now - lastErrorLoggedAt < ERROR_LOG_INTERVAL_MS) return;
    lastErrorLoggedAt = now;
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'demo_match_tick_failed',
        errorName: error instanceof Error ? error.name : typeof error,
      }),
    );
  }

  async function ensureMatch(): Promise<void> {
    const metadata = {
      title: DEMO_MATCH_TITLE,
      venue: DEMO_MATCH_VENUE,
      homeTeam: 'India',
      awayTeam: 'Australia',
      oversPerInnings,
      source: 'club' as const,
      competition: DEMO_MATCH_COMPETITION,
      statusLabel: DEMO_MATCH_STATUS_LABEL,
      isDemo: true,
    };

    await database
      .insert(matches)
      .values({
        id: DEMO_MATCH_ID,
        ...metadata,
        status: 'live',
        currentInnings: 1,
      })
      .onConflictDoUpdate({
        target: matches.id,
        set: metadata,
      });
  }

  async function rotateCycle(nextCycle: number): Promise<void> {
    // Keep the previous cycle for recent replay while bounding demo storage.
    const cutoff = nextCycle - 1;
    await database.transaction(async (tx) => {
      await tx
        .delete(predictions)
        .where(and(eq(predictions.matchId, DEMO_MATCH_ID), lt(predictions.cycle, cutoff)));
      await tx
        .delete(overSettlements)
        .where(and(eq(overSettlements.matchId, DEMO_MATCH_ID), lt(overSettlements.cycle, cutoff)));
      await tx.delete(balls).where(and(eq(balls.matchId, DEMO_MATCH_ID), lt(balls.cycle, cutoff)));
      await tx
        .update(matches)
        .set({ status: 'live', currentInnings: 1 })
        .where(eq(matches.id, DEMO_MATCH_ID));
    });
  }

  async function readStatus(): Promise<{ status: 'upcoming' | 'live' | 'completed' } | undefined> {
    const [match] = await database
      .select({ status: matches.status })
      .from(matches)
      .where(eq(matches.id, DEMO_MATCH_ID))
      .limit(1);
    return match;
  }

  async function advanceOnce(): Promise<void> {
    let match = await readStatus();
    if (!match) {
      await ensureMatch();
      match = await readStatus();
    }
    if (!match) return;

    let forcedCycle: number | undefined;
    if (match.status === 'completed') {
      const [latest] = await database
        .select({ cycle: balls.cycle })
        .from(balls)
        .where(eq(balls.matchId, DEMO_MATCH_ID))
        .orderBy(desc(balls.cycle))
        .limit(1);
      forcedCycle = (latest?.cycle ?? 0) + 1;
      await rotateCycle(forcedCycle);
    } else if (match.status === 'upcoming') {
      await database
        .update(matches)
        .set({ status: 'live', currentInnings: 1 })
        .where(eq(matches.id, DEMO_MATCH_ID));
    }

    const now = Date.now();
    let aiUsed = false;
    await simulationService.simulateMatch(DEMO_MATCH_ID, 1, {
      ...(forcedCycle !== undefined ? { cycle: forcedCycle } : {}),
      useAiForCommentary: () => {
        if (aiUsed || aiCommentaryIntervalMs <= 0) return false;
        if (now - lastAiCommentaryAt < aiCommentaryIntervalMs) return false;
        aiUsed = true;
        lastAiCommentaryAt = now;
        return true;
      },
    });
  }

  function schedule(delay: number): void {
    if (!started || stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      beginTick();
    }, delay);
  }

  function beginTick(): void {
    if (!started || stopped || activeTick) return;
    activeTick = (async () => {
      try {
        await advanceOnce();
      } catch (error) {
        reportError(error);
      } finally {
        activeTick = undefined;
        if (started && !stopped) schedule(intervalMs);
      }
    })();
  }

  return {
    ensureMatch,
    advanceOnce,
    start() {
      if (started) return;
      started = true;
      stopped = false;
      beginTick();
    },
    stop() {
      started = false;
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      return activeTick ?? Promise.resolve();
    },
  };
}
