import { and, eq, notInArray } from 'drizzle-orm';
import { db, type Database } from '../../db/client.js';
import { matches, type OfficialInnings, type OfficialScoreSnapshot } from '../../db/schema.js';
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

/**
 * Persists confirmed provider fixtures and official innings totals. The public
 * Cricbuzz live-score page supplies scoreboard totals but not ball-by-ball
 * detail, so no deliveries are fabricated or written by this sync path.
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

      status.lastSyncAt = new Date().toISOString();
      status.lastFixtures = matchesPersisted;
      status.lastBallsInserted = 0;
      status.lastError = null;
    },

    status: () => ({ ...status }),
  };
}
