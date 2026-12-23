import { and, asc, eq, sql } from 'drizzle-orm';
import { db, type Database } from '../../db/client.js';
import { balls, matches, overSettlements, predictions } from '../../db/schema.js';
import { bucketForRuns } from './predictions.scoring.js';

export interface SettlementResult {
  settled: number;
}

export interface SettlementService {
  settleCompletedOvers(matchId: string): Promise<SettlementResult>;
}

interface OverGroup {
  cycle: number;
  innings: number;
  over: number;
  runs: number;
  legalBalls: number;
}

function groupKey(cycle: number, innings: number, over: number): string {
  return `${cycle}:${innings}:${over}`;
}

export function createSettlementService(database: Database = db): SettlementService {
  return {
    async settleCompletedOvers(matchId: string): Promise<SettlementResult> {
      return database.transaction(async (tx) => {
        const [match] = await tx
          .select({ id: matches.id, status: matches.status })
          .from(matches)
          .where(eq(matches.id, matchId))
          .for('update');

        if (!match) {
          return { settled: 0 };
        }

        const ballRows = await tx
          .select({
            cycle: balls.cycle,
            innings: balls.innings,
            over: balls.over,
            runsOffBat: balls.runsOffBat,
            extraRuns: balls.extraRuns,
            isLegal: balls.isLegal,
          })
          .from(balls)
          .where(eq(balls.matchId, matchId))
          .orderBy(asc(balls.cycle), asc(balls.innings), asc(balls.over), asc(balls.seq));

        const groups = new Map<string, OverGroup>();
        const maxInningsByCycle = new Map<number, number>();
        const maxOverByCycleInnings = new Map<string, number>();

        for (const ball of ballRows) {
          const key = groupKey(ball.cycle, ball.innings, ball.over);
          const existing = groups.get(key);

          if (existing) {
            existing.runs += ball.runsOffBat + ball.extraRuns;
            if (ball.isLegal) {
              existing.legalBalls += 1;
            }
          } else {
            groups.set(key, {
              cycle: ball.cycle,
              innings: ball.innings,
              over: ball.over,
              runs: ball.runsOffBat + ball.extraRuns,
              legalBalls: ball.isLegal ? 1 : 0,
            });
          }

          const cycleMaxInnings = maxInningsByCycle.get(ball.cycle);
          if (cycleMaxInnings === undefined || ball.innings > cycleMaxInnings) {
            maxInningsByCycle.set(ball.cycle, ball.innings);
          }

          const cycleInningsKey = `${ball.cycle}:${ball.innings}`;
          const inningsMaxOver = maxOverByCycleInnings.get(cycleInningsKey);
          if (inningsMaxOver === undefined || ball.over > inningsMaxOver) {
            maxOverByCycleInnings.set(cycleInningsKey, ball.over);
          }
        }

        const sortedGroups = [...groups.values()].sort(
          (left, right) =>
            left.cycle - right.cycle || left.innings - right.innings || left.over - right.over,
        );

        let settled = 0;

        for (const group of sortedGroups) {
          const latestInnings = maxInningsByCycle.get(group.cycle) ?? group.innings;
          const latestOver =
            maxOverByCycleInnings.get(`${group.cycle}:${group.innings}`) ?? group.over;
          const complete =
            group.legalBalls >= 6 ||
            group.innings < latestInnings ||
            group.over < latestOver ||
            match.status === 'completed';

          if (!complete) {
            continue;
          }

          const actualBucket = bucketForRuns(group.runs);
          const [inserted] = await tx
            .insert(overSettlements)
            .values({
              matchId,
              cycle: group.cycle,
              innings: group.innings,
              over: group.over,
              runs: group.runs,
              bucket: actualBucket,
            })
            .onConflictDoNothing({
              target: [
                overSettlements.matchId,
                overSettlements.cycle,
                overSettlements.innings,
                overSettlements.over,
              ],
            })
            .returning({ id: overSettlements.id });

          if (!inserted) {
            continue;
          }

          await tx
            .update(predictions)
            .set({
              points: sql<number>`CASE WHEN ${predictions.bucket} = ${actualBucket}::prediction_bucket THEN 10 ELSE 0 END`,
            })
            .where(
              and(
                eq(predictions.matchId, matchId),
                eq(predictions.cycle, group.cycle),
                eq(predictions.innings, group.innings),
                eq(predictions.over, group.over),
              ),
            );

          settled += 1;
        }

        return { settled };
      });
    },
  };
}
