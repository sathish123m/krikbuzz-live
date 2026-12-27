# Local evidence

> Historical record: this page documents the earlier deterministic fixture workflow used for load and concurrency evidence. The current setup uses real accounts and live data, the `demo` fixture is test-only hidden outside tests, and `pnpm db:seed` / simulation endpoints are disabled outside `NODE_ENV=test`. The commands below are kept as an archival record of that run.

- [load-reconnect.json](load-reconnect.json) is the aggregate output of [`scripts/load-reconnect.mjs`](../../scripts/load-reconnect.mjs), not a hand-edited benchmark. It checks delivery order and convergence, not maximum throughput or production uptime.
- [verification.md](verification.md) records the local checks, environment, measurements and post-run cleanup.

## Reproduce

1. Follow the [local setup](../../README.md#run-locally). Use a fresh **local development database** containing only the two seeded accounts and the `demo` match, at live innings 1. Do not use a deployment database. No other process should publish balls during the run.
2. `pnpm build`, then run `AI_API_KEY='' PORT=4000 node apps/server/dist/index.js` in one terminal.
3. In a second terminal use `pnpm load:test` for a read-only handshake/reconnect check (`SIMULATE=0`). For the mutation/replay evidence, use the following from the workspace root. It loads the local demo fixture defined in [`seed.ts`](../../apps/server/src/db/seed.ts) from the built module and passes credentials **only in the child environment**:

   ```sh
   node --input-type=module <<'JS'
   import { spawnSync } from 'node:child_process';
   import { DEMO_ADMIN_ACCOUNT as account } from './apps/server/dist/db/seed.js';
   const run = spawnSync('pnpm', ['load:test', '--', '--out', 'docs/evidence/load-reconnect.json'], {
     stdio: 'inherit',
     env: { ...process.env, BASE_URL: 'http://127.0.0.1:4000', CLIENTS: '50', SIMULATE: '36',
       ADMIN_EMAIL: account.email, ADMIN_PASSWORD: account.password },
   });
   process.exitCode = run.status ?? 1;
   JS
   ```

4. Check exit status **and** `passed`. Stop the server. To rewind a disposable local demo, first verify the database host, name and seeded identities. In that database only, run:

   ```sql
   BEGIN;
   TRUNCATE balls, chat_messages, predictions, over_settlements RESTART IDENTITY CASCADE;
   UPDATE matches SET status = 'live', current_innings = 1 WHERE id = 'demo';
   COMMIT;
   ```

   Verify all four counts are zero, exactly two seeded users remain, and there is only one match (`demo`, live, innings 1). The harness does not create users or reset anything itself.

## Reading the result

The probe first observes `ready.lastSeq` after replay. Every measured client starts at that baseline. Once all are ready, one simulation request advances the script. The clients close and a new cohort reconnects at the **old** cursor. Each must receive exactly the contiguous new sequence range **before** its replay `ready`. A ping/pong after publication lets queued frames drain before closing. The harness also pages through REST balls and independently counts score, wickets and legal deliveries for the current cycle/innings.

`expectedFrames`, `minReceived` and `maxReceived` are **per replay client**; gap, duplicate and error counts are aggregated. `latencyMs` measures initial cohort connect-to-ready, excluding the probe and reconnects; percentiles use nearest rank. These are loopback numbers for this run only.

Options: `BASE_URL` defaults to local port 4000; non-loopback targets require explicit `ALLOW_REMOTE=1`. Only the canonical loopback URL is included in output (other origins are withheld). `CLIENTS` accepts 1–200, default 50. `SIMULATE` accepts 0–300, default 0; `simulatedCount` is actual committed balls, possibly fewer if the script finishes. A positive count requires `ADMIN_EMAIL` and `ADMIN_PASSWORD`. `--out <path>` optionally writes the same JSON printed to stdout; its parent directory must exist. Failed assertions or bounded waits produce a failing exit status.
