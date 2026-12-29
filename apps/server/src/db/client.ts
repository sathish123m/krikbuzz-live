import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { env } from '../env.js';
import * as schema from './schema.js';

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  connectionTimeoutMillis: 3000,
});

export const db: NodePgDatabase<typeof schema> = drizzle(pool, { schema });
export type Database = NodePgDatabase<typeof schema>;

pool.on('error', (error) => {
  console.error(
    JSON.stringify({
      level: 'error',
      event: 'database_pool_error',
      errorName: error.name,
    }),
  );
});

export async function checkDatabase(): Promise<boolean> {
  try {
    // An unmigrated deployment must not report ready and then fail protected writes.
    await pool.query('SELECT bucket, expires_at FROM rate_limit_attempts LIMIT 0');
    await pool.query(
      'SELECT source, competition, status_label, is_demo, official_score FROM matches LIMIT 0',
    );
    await pool.query('SELECT provider_ball_id FROM balls LIMIT 0');
    return true;
  } catch {
    return false;
  }
}

export async function closeDatabase(): Promise<void> {
  await pool.end();
}
