import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash } from 'bcryptjs';
import { env } from '../env.js';
import { closeDatabase, db, type Database } from './client.js';
import { matches, users } from './schema.js';

const demoMatch = {
  id: 'demo',
  title: 'India vs Australia (Demo)',
  venue: 'Wankhede Stadium, Mumbai',
  homeTeam: 'India',
  awayTeam: 'Australia',
  oversPerInnings: 10,
} as const;

// Demo-only credentials. These accounts are for local development and demos.
export const DEMO_ADMIN_ACCOUNT = {
  email: 'admin@demo.krikbuzz',
  password: 'AdminPass123!',
  name: 'Demo Admin',
  role: 'admin',
} as const;

export const DEMO_FAN_ACCOUNT = {
  email: 'fan@demo.krikbuzz',
  password: 'FanPass123!',
  name: 'Demo Fan',
  role: 'fan',
} as const;

export const DEMO_ACCOUNTS = [DEMO_ADMIN_ACCOUNT, DEMO_FAN_ACCOUNT] as const;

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

export async function seedDemoUsers(database: Database): Promise<void> {
  for (const account of DEMO_ACCOUNTS) {
    const passwordHash = await hash(account.password, env.BCRYPT_ROUNDS);

    await database
      .insert(users)
      .values({
        email: account.email,
        name: account.name,
        role: account.role,
        passwordHash,
      })
      .onConflictDoUpdate({
        target: users.email,
        set: {
          name: account.name,
          role: account.role,
          passwordHash,
        },
      });
  }
}

const isDirectRun =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isDirectRun) {
  try {
    await seedDemoMatch(db);
    await seedDemoUsers(db);
    console.log('[seed] demo match ready');
    console.log('[seed] demo users ready');
  } catch (error) {
    console.error(`[seed] failed: ${error instanceof Error ? error.name : 'unknown'}`);
    process.exitCode = 1;
  } finally {
    await closeDatabase();
  }
}
