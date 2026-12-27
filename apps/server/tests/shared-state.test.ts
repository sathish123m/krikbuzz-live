import { sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { afterAll, expect, it, vi } from 'vitest';
import { closeDatabase, db } from '../src/db/client.js';
import { rateLimitAttempts } from '../src/db/schema.js';
import { env } from '../src/env.js';
import { createPostgresRateLimiter } from '../src/http/postgres-rate-limit.js';
import { createPostgresHub } from '../src/realtime/postgres-hub.js';
import { assertTestEnvironment } from './helpers/test-env.js';

afterAll(closeDatabase);

it('signals loss of the replica listener once so sockets can reconnect', async () => {
  const url = new URL(assertTestEnvironment());
  const name = `kb-listener-${randomUUID()}`;
  url.searchParams.set('application_name', name);
  const disconnected = vi.fn();
  const hub = await createPostgresHub(url.toString(), env.JWT_SECRET, disconnected);
  try {
    await db.execute(
      sql`select pg_terminate_backend(pid) from pg_stat_activity where datname=current_database() and application_name=${name}`,
    );
    await vi.waitFor(() => expect(disconnected).toHaveBeenCalledTimes(1));
  } finally {
    await hub.close();
  }
});

it('enforces one sliding window under concurrent consumption and after recreation', async () => {
  assertTestEnvironment();
  await db.delete(rateLimitAttempts);
  const create = () => createPostgresRateLimiter('test', { max: 3, windowMs: 60000 });
  const results = await Promise.all(Array.from({ length: 12 }, () => create().consume('fan')));
  expect(results.filter((result) => result.allowed)).toHaveLength(3);
  expect((await create().consume('fan')).retryAfterSeconds).toBeGreaterThan(0);
  await db.execute(sql`update ${rateLimitAttempts} set expires_at=now()-interval '1 second'`);
  expect((await create().consume('fan')).allowed).toBe(true);
});

it('delivers a published event once on the originating and sibling listeners', async () => {
  const url = assertTestEnvironment();
  const disconnect = vi.fn();
  const first = await createPostgresHub(url, env.JWT_SECRET, disconnect);
  try {
    const second = await createPostgresHub(url, env.JWT_SECRET, disconnect);
    try {
      const local = vi.fn(),
        remote = vi.fn();
      first.subscribe('demo', vi.fn(), local).activate(0);
      second.subscribe('demo', vi.fn(), remote).activate(0);
      const message = {
        id: 'one',
        matchId: 'demo',
        userId: 'fan',
        name: 'Fan',
        text: 'Good over',
        createdAt: new Date().toISOString(),
      };
      first.publishChat('demo', message);
      await vi.waitFor(() => expect(remote).toHaveBeenCalledWith(message));
      expect(local).toHaveBeenCalledTimes(1);
      expect(remote).toHaveBeenCalledTimes(1);
      expect(disconnect).not.toHaveBeenCalled();
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
  }
});
