import { expect, it, vi } from 'vitest';
import { batchPublicRead } from '../src/http/public-read.js';

it('groups identical waiting reads but never joins a query that started before a write', async () => {
  let revision = 1;
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  let resume!: () => void;
  const held = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const read = vi.fn(async (id: string) => {
    const snapshot = revision;
    started();
    await held;
    return { id, snapshot };
  });
  const batch = batchPublicRead(read);
  const first = batch('demo');
  expect(batch('demo')).toBe(first);
  const other = batch('other');
  await reading;
  revision++;
  const latest = batch('demo');
  expect(latest).not.toBe(first);
  resume();
  expect(await first).toEqual({ id: 'demo', snapshot: 1 });
  expect((await other).id).toBe('other');
  expect(await latest).toEqual({ id: 'demo', snapshot: 2 });
  expect(read).toHaveBeenCalledTimes(3);
});
