import { createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, type Database } from '../db/client.js';
import { rateLimitAttempts } from '../db/schema.js';
import { env } from '../env.js';
import type { SlidingWindowRateLimiter, SlidingWindowRateLimiterOptions } from './rate-limit.js';

export function createPostgresRateLimiter(
  scope: string,
  { max, windowMs }: Pick<SlidingWindowRateLimiterOptions, 'max' | 'windowMs'>,
  database: Database = db,
): SlidingWindowRateLimiter {
  let nextCleanup = 0;
  return {
    async consume(key) {
      const bucket = createHmac('sha256', env.JWT_SECRET).update(`${scope}\0${key}`).digest('hex');
      return database.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${bucket}, 0))`);
        // Read the database clock after acquiring the lock, including time spent waiting.
        const result = await tx.execute<{ active: number; retry: number }>(sql`
          select count(*)::int as active,
            ceil(extract(epoch from min(expires_at) - statement_timestamp()))::int as retry
          from ${rateLimitAttempts}
          where bucket = ${bucket} and expires_at > statement_timestamp()`);
        const { active, retry } = result.rows[0]!;
        if (active >= max) return { allowed: false, retryAfterSeconds: Math.max(1, retry) };
        await tx.execute(sql`insert into ${rateLimitAttempts} (bucket,expires_at)
          values (${bucket},statement_timestamp() + ${windowMs} * interval '1 millisecond')`);
        if (Date.now() >= nextCleanup) {
          nextCleanup = Date.now() + 60_000;
          await tx.execute(
            sql`delete from ${rateLimitAttempts} where expires_at <= statement_timestamp()`,
          );
        }
        return { allowed: true, retryAfterSeconds: 0 };
      });
    },
  };
}
