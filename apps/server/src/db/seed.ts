import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDatabase, db, type Database } from './client.js';
import { matches } from './schema.js';

const demoMatch = {
  id: 'demo',
  title: 'India vs Australia (Demo)',
  venue: 'Wankhede Stadium, Mumbai',
  homeTeam: 'India',
  awayTeam: 'Australia',
  oversPerInnings: 10,
} as const;

export async function seedDemoMatch(database: Database): Promise<void> {
  await database
    .insert(matches)
    .values({
      ...demoMatch,
      status: 'live',
      currentInnings: 1,
    })
    .onConflictDoUpdate({
      target: matches.id,
      set: {
        title: demoMatch.title,
        venue: demoMatch.venue,
        homeTeam: demoMatch.homeTeam,
        awayTeam: demoMatch.awayTeam,
        oversPerInnings: demoMatch.oversPerInnings,
      },
    });
}

const isDirectRun =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isDirectRun) {
  try {
    await seedDemoMatch(db);
    console.log('[seed] demo match ready');
  } catch (error) {
    console.error(`[seed] failed: ${error instanceof Error ? error.name : 'unknown'}`);
    process.exitCode = 1;
  } finally {
    await closeDatabase();
  }
}
