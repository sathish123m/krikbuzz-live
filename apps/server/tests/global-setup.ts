import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { assertTestEnvironment, loadTestEnv } from './helpers/test-env.js';

export default async function globalSetup(): Promise<void> {
  loadTestEnv();
  const databaseUrl = assertTestEnvironment();
  const pool = new Pool({ connectionString: databaseUrl });

  try {
    await migrate(drizzle(pool), {
      migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
    });
  } finally {
    await pool.end();
  }
}
