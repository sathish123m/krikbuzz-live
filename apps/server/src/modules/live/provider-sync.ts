import { and, eq, notInArray, sql } from 'drizzle-orm';
import { db, type Database } from '../../db/client.js';
import {
  balls,
  matches,
  type OfficialInnings,
  type OfficialScoreSnapshot,
} from '../../db/schema.js';
import type { RealtimeHub } from '../../realtime/hub.js';
import type { CommentaryService } from '../analysis/commentary.service.js';
import { ballSelection, toBallDto, type BallDto } from '../matches/matches.service.js';
import type { SettlementService } from '../predictions/settlement.service.js';

export interface ProviderFixtureInput {
  providerId: number;
  id: string;
  title: string;
  venue: string;
  homeTeam: string;
  awayTeam: string;
  homeProviderId: number;
  awayProviderId: number;
  competition: string;
  statusLabel: string;
  oversPerInnings: number;
  currentInnings: number;
  innings: OfficialInnings[];
  signature: string;
  deliveries?: ProviderBallInput[];
}

export interface ProviderBallInput {
  providerBallId: number;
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
  commentary: string | null;
}

export interface ProviderSyncStatus {
  lastSyncAt: string | null;
  lastBallSyncAt: string | null;
  lastError: string | null;
  lastFixtures: number;
  lastBallsInserted: number;
  totalBallsInserted: number;
}

export interface ProviderSync {
  sync(fixtures: ProviderFixtureInput[]): Promise<void>;
  status(): ProviderSyncStatus;
}

export interface OfficialScoreSyncOptions {
  database?: Database;
  settlementService?: SettlementService;
  realtimeHub?: RealtimeHub;
  commentaryService?: CommentaryService;
}

export function inferOversPerInnings(type: string | null | undefined): number {
  const normalised = (type ?? '').toUpperCase();
  if (normalised.includes('TEST')) return 90;
  if (normalised.includes('T10')) return 10;
  if (normalised.includes('T20') || normalised.includes('TWENTY')) return 20;
  if (
    normalised.includes('ODI') ||
    normalised.includes('ONE DAY') ||
    normalised.includes('LIST A') ||
    normalised.includes('50 OVER')
  ) {
    return 50;
  }
  if (normalised.includes('THE HUNDRED')) return 20;
  return 20;
}

function normaliseDeliveries(deliveries: ProviderBallInput[]): ProviderBallInput[] {
  const unique = new Map<number, ProviderBallInput>();

  for (const delivery of deliveries) {
    if (
      !Number.isInteger(delivery.providerBallId) ||
      delivery.providerBallId <= 0 ||
      delivery.providerBallId > 2_147_483_647 ||
      !Number.isInteger(delivery.innings) ||
      delivery.innings < 1 ||
      !Number.isInteger(delivery.over) ||
      delivery.over < 0 ||
      !Number.isInteger(delivery.ballInOver) ||
      delivery.ballInOver < 1 ||
      !Number.isInteger(delivery.runsOffBat) ||
      delivery.runsOffBat < 0 ||
      !Number.isInteger(delivery.extraRuns) ||
      delivery.extraRuns < 0
    ) {
      continue;
    }
    unique.set(delivery.providerBallId, delivery);
  }

  return [...unique.values()].sort(
    (left, right) =>
      left.innings - right.innings ||
      left.over - right.over ||
      left.ballInOver - right.ballInOver ||
      left.providerBallId - right.providerBallId,
  );
}

/**
 * Persists confirmed provider fixtures, official innings totals and any
 * supplied ball-by-ball deliveries. Official totals remain authoritative for
 * the scoreboard; deliveries add player scorecards, recent balls, over
 * settlement and realtime updates only when the provider genuinely supplies
 * them. Repeated polls deduplicate deliveries by provider ball id.
 */
export function createOfficialScoreSync(options: OfficialScoreSyncOptions = {}): ProviderSync {
  const database = options.database ?? db;
  const status: ProviderSyncStatus = {
    lastSyncAt: null,
    lastBallSyncAt: null,
    lastError: null,
    lastFixtures: 0,
    lastBallsInserted: 0,
    totalBallsInserted: 0,
  };

  async function insertDeliveries(
    fixture: ProviderFixtureInput,
    deliveries: ProviderBallInput[],
  ): Promise<BallDto[]> {
    const normalised = normaliseDeliveries(deliveries);
    if (normalised.length === 0) return [];

    return database.transaction(async (tx) => {
      const [locked] = await tx
        .select({ id: matches.id })
        .from(matches)
        .where(eq(matches.id, fixture.id))
        .for('update');
      if (!locked) return [];

      const existing = await tx
        .select({ providerBallId: balls.providerBallId })
        .from(balls)
        .where(eq(balls.matchId, fixture.id));
      const existingIds = new Set(
        existing
          .map((row) => row.providerBallId)
          .filter((value): value is number => value !== null),
      );

      const [maxSeqRow] = await tx
        .select({ maxSeq: sql<number>`COALESCE(MAX(${balls.seq}), 0)::int` })
        .from(balls)
        .where(eq(balls.matchId, fixture.id));
      let nextSeq = maxSeqRow?.maxSeq ?? 0;

      const pending = normalised.filter((ball) => !existingIds.has(ball.providerBallId));
      if (pending.length === 0) return [];

      const values = pending.map((ball) => ({
        matchId: fixture.id,
        seq: ++nextSeq,
        cycle: 1,
        innings: ball.innings,
        over: ball.over,
        ballInOver: ball.ballInOver,
        batter: ball.batter.slice(0, 80),
        bowler: ball.bowler.slice(0, 80),
        runsOffBat: ball.runsOffBat,
        extraRuns: ball.extraRuns,
        isLegal: ball.isLegal,
        isWicket: ball.isWicket,
        dismissedBatter: ball.dismissedBatter?.slice(0, 80) ?? null,
        dismissalType: ball.dismissalType?.slice(0, 32) ?? null,
        commentary: ball.commentary?.slice(0, 1000) ?? null,
        providerBallId: ball.providerBallId,
      }));

      const inserted = [];
      // Keep each multi-row insert well under PostgreSQL's parameter limit
      // for long innings or multi-innings matches while staying in one transaction.
      for (let index = 0; index < values.length; index += 400) {
        const chunk = await tx
          .insert(balls)
          .values(values.slice(index, index + 400))
          .onConflictDoNothing({
            target: [balls.matchId, balls.providerBallId],
          })
          .returning(ballSelection);
        inserted.push(...chunk);
      }

      return inserted.map(toBallDto).sort((left, right) => left.seq - right.seq);
    });
  }

  return {
    async sync(fixtures: ProviderFixtureInput[]): Promise<void> {
      if (fixtures.length === 0) {
        try {
          const completed = await database
            .update(matches)
            .set({ status: 'completed', statusLabel: 'Completed' })
            .where(and(eq(matches.source, 'provider'), eq(matches.status, 'live')))
            .returning({ id: matches.id });
          for (const match of completed) {
            await options.settlementService?.settleCompletedOvers(match.id).catch(() => undefined);
          }
          status.lastSyncAt = new Date().toISOString();
          status.lastFixtures = 0;
          status.lastBallsInserted = 0;
          status.lastError = null;
        } catch {
          status.lastError = 'match_sync_failed';
        }
        return;
      }

      const activeIds = fixtures.map((fixture) => fixture.id);
      const capturedAt = new Date().toISOString();
      let matchesPersisted = 0;
      let newlyCompletedIds: string[] = [];

      try {
        newlyCompletedIds = await database.transaction(async (tx) => {
          for (const fixture of fixtures) {
            const officialScore: OfficialScoreSnapshot = {
              innings: fixture.innings.map((innings) => ({
                team: innings.team.slice(0, 80),
                number: innings.number,
                runs: innings.runs,
                wickets: innings.wickets,
                overs: innings.overs,
              })),
              capturedAt,
            };
            await tx
              .insert(matches)
              .values({
                id: fixture.id,
                title: fixture.title.slice(0, 120),
                venue: fixture.venue.slice(0, 120),
                homeTeam: fixture.homeTeam.slice(0, 80),
                awayTeam: fixture.awayTeam.slice(0, 80),
                oversPerInnings: fixture.oversPerInnings,
                status: 'live',
                currentInnings: fixture.currentInnings,
                source: 'provider',
                competition: fixture.competition.slice(0, 120),
                statusLabel: fixture.statusLabel.slice(0, 80),
                officialScore,
              })
              .onConflictDoUpdate({
                target: matches.id,
                set: {
                  title: fixture.title.slice(0, 120),
                  venue: fixture.venue.slice(0, 120),
                  homeTeam: fixture.homeTeam.slice(0, 80),
                  awayTeam: fixture.awayTeam.slice(0, 80),
                  oversPerInnings: fixture.oversPerInnings,
                  status: 'live',
                  currentInnings: fixture.currentInnings,
                  source: 'provider',
                  competition: fixture.competition.slice(0, 120),
                  statusLabel: fixture.statusLabel.slice(0, 80),
                  officialScore,
                },
              });
            matchesPersisted += 1;
          }

          const completed = await tx
            .update(matches)
            .set({ status: 'completed', statusLabel: 'Completed' })
            .where(
              and(
                eq(matches.source, 'provider'),
                eq(matches.status, 'live'),
                notInArray(matches.id, activeIds),
              ),
            )
            .returning({ id: matches.id });
          return completed.map((row) => row.id);
        });
      } catch {
        status.lastError = 'match_sync_failed';
        return;
      }

      for (const terminalId of newlyCompletedIds) {
        await options.settlementService?.settleCompletedOvers(terminalId).catch(() => undefined);
      }

      let ballsInserted = 0;
      let deliveryError: string | null = null;
      let sawDeliveries = false;

      for (const fixture of fixtures) {
        if (!fixture.deliveries) continue;
        sawDeliveries = true;

        try {
          const inserted = await insertDeliveries(fixture, fixture.deliveries);
          if (inserted.length === 0) continue;

          ballsInserted += inserted.length;
          for (const ball of inserted) {
            options.realtimeHub?.publishBall(fixture.id, ball);
          }

          const latestSeq = inserted[inserted.length - 1]?.seq;
          for (const ball of inserted) {
            try {
              options.commentaryService?.onBallCommitted(fixture.id, ball, {
                useAi: ball.seq === latestSeq,
                useSuppliedCommentary: true,
              });
            } catch {
              // Commentary must never break provider sync.
            }
          }

          await options.settlementService?.settleCompletedOvers(fixture.id).catch(() => undefined);
        } catch {
          deliveryError = 'ball_sync_failed';
        }
      }

      const syncedAt = new Date().toISOString();
      if (sawDeliveries) status.lastBallSyncAt = syncedAt;
      status.lastSyncAt = syncedAt;
      status.lastFixtures = matchesPersisted;
      status.lastBallsInserted = ballsInserted;
      status.totalBallsInserted += ballsInserted;
      status.lastError = deliveryError;
    },

    status: () => ({ ...status }),
  };
}
