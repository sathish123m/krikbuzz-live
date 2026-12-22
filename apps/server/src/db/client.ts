import { Pool } from 'pg';
import { env } from '../env.js';

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  connectionTimeoutMillis: 3000,
});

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
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

export async function closeDatabase(): Promise<void> {
  await pool.end();
}
