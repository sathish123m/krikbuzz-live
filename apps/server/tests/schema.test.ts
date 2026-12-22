import { count, eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDatabase, db } from '../src/db/client.js';
import { balls, chatMessages, matches, predictions, users } from '../src/db/schema.js';
import { seedDemoMatch } from '../src/db/seed.js';
import { resetDatabase } from './helpers/db.js';

function findPostgresErrorCode(error: unknown): string | undefined {
  let current: unknown = error;

  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }

    if ('code' in current && typeof current.code === 'string') {
      return current.code;
    }

    if ('cause' in current) {
      current = current.cause;
    } else {
      return undefined;
    }
  }

  return undefined;
}

async function expectPostgresErrorCode(
  operation: Promise<unknown>,
  expectedCode: string,
): Promise<void> {
  let caught: unknown;

  try {
    await operation;
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeDefined();
  expect(findPostgresErrorCode(caught)).toBe(expectedCode);
}

async function createUser(email = 'fan@example.com') {
  const [user] = await db
    .insert(users)
    .values({
      email,
      passwordHash: 'test-password-hash',
      name: 'Test Fan',
    })
    .returning();

  if (!user) {
    throw new Error('Failed to insert user');
  }

  return user;
}

async function createMatch(id = 'match-1') {
  const [match] = await db
    .insert(matches)
    .values({
      id,
      title: 'Test Match',
      venue: 'Test Ground',
      homeTeam: 'Home',
      awayTeam: 'Away',
    })
    .returning();

  if (!match) {
    throw new Error('Failed to insert match');
  }

  return match;
}

async function createBall(matchId: string, values: Partial<typeof balls.$inferInsert> = {}) {
  const [ball] = await db
    .insert(balls)
    .values({
      matchId,
      seq: 1,
      innings: 1,
      over: 0,
      ballInOver: 1,
      batter: 'Batter',
      bowler: 'Bowler',
      ...values,
    })
    .returning();

  if (!ball) {
    throw new Error('Failed to insert ball');
  }

  return ball;
}

async function createPrediction(
  userId: string,
  matchId: string,
  values: Partial<typeof predictions.$inferInsert> = {},
) {
  const [prediction] = await db
    .insert(predictions)
    .values({
      userId,
      matchId,
      innings: 1,
      over: 0,
      bucket: '0-5',
      ...values,
    })
    .returning();

  if (!prediction) {
    throw new Error('Failed to insert prediction');
  }

  return prediction;
}

async function createChatMessage(
  userId: string,
  matchId: string,
  values: Partial<typeof chatMessages.$inferInsert> = {},
) {
  const [message] = await db
    .insert(chatMessages)
    .values({
      userId,
      matchId,
      text: 'Hello',
      ...values,
    })
    .returning();

  if (!message) {
    throw new Error('Failed to insert chat message');
  }

  return message;
}

type CountableTable =
  typeof users | typeof matches | typeof balls | typeof predictions | typeof chatMessages;

async function countRows(table: CountableTable): Promise<number> {
  const rows = await db.select({ value: count() }).from(table);
  return rows[0]?.value ?? 0;
}

describe('database schema', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it('rejects a duplicate (match_id, seq) ball', async () => {
    const match = await createMatch();

    await createBall(match.id, { seq: 1, ballInOver: 1 });
    await expectPostgresErrorCode(createBall(match.id, { seq: 1, ballInOver: 2 }), '23505');
  });

  it('rejects duplicate predictions per cycle and allows the same over in another cycle', async () => {
    const user = await createUser();
    const match = await createMatch();

    await createPrediction(user.id, match.id, { cycle: 1, over: 3, bucket: '0-5' });
    await expectPostgresErrorCode(
      createPrediction(user.id, match.id, { cycle: 1, over: 3, bucket: '6-10' }),
      '23505',
    );

    await createPrediction(user.id, match.id, { cycle: 2, over: 3, bucket: '6-10' });
    expect(await countRows(predictions)).toBe(2);
  });

  it('cascades match deletion to balls, predictions and chat messages', async () => {
    const user = await createUser();
    const match = await createMatch('cascade-match');

    await createBall(match.id);
    await createPrediction(user.id, match.id);
    await createChatMessage(user.id, match.id);

    await db.delete(matches).where(eq(matches.id, match.id));

    expect(await countRows(matches)).toBe(0);
    expect(await countRows(balls)).toBe(0);
    expect(await countRows(predictions)).toBe(0);
    expect(await countRows(chatMessages)).toBe(0);
    expect(await countRows(users)).toBe(1);
  });

  it('cascades user deletion to predictions and chat messages', async () => {
    const user = await createUser('delete-me@example.com');
    const match = await createMatch('cascade-user-match');

    await createPrediction(user.id, match.id);
    await createChatMessage(user.id, match.id);

    await db.delete(users).where(eq(users.id, user.id));

    expect(await countRows(users)).toBe(0);
    expect(await countRows(predictions)).toBe(0);
    expect(await countRows(chatMessages)).toBe(0);
    expect(await countRows(matches)).toBe(1);
  });

  it('rejects invalid enum values for role and prediction bucket', async () => {
    await expectPostgresErrorCode(
      db.execute(
        sql`INSERT INTO users (email, password_hash, name, role) VALUES (${'bad-role@example.com'}, ${'hash'}, ${'Bad Role'}, ${'superadmin'})`,
      ),
      '22P02',
    );

    const user = await createUser();
    const match = await createMatch();

    await expectPostgresErrorCode(
      db.execute(
        sql`INSERT INTO predictions (user_id, match_id, cycle, innings, over, bucket) VALUES (${user.id}, ${match.id}, 1, 1, 0, ${'6-10x'})`,
      ),
      '22P02',
    );
  });

  it('seeds the demo match idempotently without resetting status or current innings', async () => {
    await seedDemoMatch(db);

    expect(await countRows(matches)).toBe(1);
    const [seeded] = await db.select().from(matches).where(eq(matches.id, 'demo'));
    expect(seeded).toMatchObject({
      id: 'demo',
      title: 'India vs Australia (Demo)',
      venue: 'Wankhede Stadium, Mumbai',
      homeTeam: 'India',
      awayTeam: 'Australia',
      oversPerInnings: 10,
      status: 'live',
      currentInnings: 1,
    });

    await db
      .update(matches)
      .set({
        title: 'Changed title',
        venue: 'Changed venue',
        homeTeam: 'Changed home',
        awayTeam: 'Changed away',
        oversPerInnings: 5,
        status: 'completed',
        currentInnings: 2,
      })
      .where(eq(matches.id, 'demo'));

    await seedDemoMatch(db);

    expect(await countRows(matches)).toBe(1);
    const [reseeded] = await db.select().from(matches).where(eq(matches.id, 'demo'));
    expect(reseeded).toMatchObject({
      id: 'demo',
      title: 'India vs Australia (Demo)',
      venue: 'Wankhede Stadium, Mumbai',
      homeTeam: 'India',
      awayTeam: 'Australia',
      oversPerInnings: 10,
      status: 'completed',
      currentInnings: 2,
    });
  });

  it('rejects negative runs_off_bat and non-positive seq', async () => {
    const match = await createMatch();

    for (const seq of [0, -1]) {
      await expectPostgresErrorCode(createBall(match.id, { seq }), '23514');
    }

    await expectPostgresErrorCode(createBall(match.id, { seq: 1, runsOffBat: -1 }), '23514');
  });
});
