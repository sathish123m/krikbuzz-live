import { sql } from 'drizzle-orm';
import { db } from '../../src/db/client.js';
import {
  balls,
  chatMessages,
  matches,
  overSettlements,
  predictions,
  users,
} from '../../src/db/schema.js';
import { assertTestEnvironment } from './test-env.js';

export async function resetDatabase(): Promise<void> {
  assertTestEnvironment();

  await db.execute(
    sql`TRUNCATE TABLE ${users}, ${matches}, ${balls}, ${predictions}, ${overSettlements}, ${chatMessages} RESTART IDENTITY CASCADE`,
  );
}
