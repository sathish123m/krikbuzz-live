# Krikbuzz Live

A mobile-first cricket match centre for a seeded India–Australia match. Follow each delivery, predict the next over, or ask about the chase. The scoreboard comes from persisted balls, not from a language model.

**[Live demo](https://krikbuzz-live-mzq4.onrender.com/)** · **[Public repository](https://github.com/sathish123m/krikbuzz-live)** · **[Local verification evidence](docs/evidence/)**

## What you can do

- **Watch:** live runs/wickets, overs, run rate, chase equation, recent balls, and batting and bowling scorecards for each innings.
- **Read and ask:** grounded ball-by-ball commentary and authenticated Ask the Match, with AI or match-facts provenance.
- **Join the Fan Zone:** read live chat; sign in to post moderated, rate-limited messages, predict an over's run bucket, and follow the leaderboard. Each over settles exactly once.
- **Operate the demo:** admins can advance a deterministic simulation or record a validated manual delivery.
- **Reconnect:** one WebSocket carries live updates. Missed balls replay from a cursor; REST supplies authoritative snapshots and chat/commentary history. Hash navigation, mobile bottom tabs and a desktop header share the same React views.

## Run locally

Use Node.js 22+ (with global `fetch` and `WebSocket`), pnpm 12.3.4, and PostgreSQL. CI uses Postgres 17. From the workspace root:

```sh
pnpm install --frozen-lockfile
cp .env.example .env
cp .env.test.example .env.test
```

Create a development database and a **different** test database with a name ending in `_test`. Set each file's `DATABASE_URL` to its own database and supply `JWT_SECRET` (at least 32 characters). The test suite migrates and truncates its test tables. Keep credentials in the environment, not in source control.

```sh
pnpm db:migrate
pnpm db:seed
pnpm dev
```

Open `http://localhost:5173`; Vite proxies API and WebSocket requests to port 4000. See [the seed definitions](apps/server/src/db/seed.ts) for local fan and admin demo sign-ins. Seeding is idempotent; it does not rewind a match that has already started.

```sh
pnpm format:check
pnpm typecheck
pnpm test
pnpm build
node apps/server/dist/index.js
```

Stop the dev server before starting the built service on the same port. The built service serves the SPA at `http://localhost:4000`. In production, inject environment variables into the process rather than relying on `.env`.

## Design in brief

TypeScript throughout: a pnpm workspace with a React/Vite/Tailwind SPA, shared types, and one Node/Express service using native WebSocket frames via `ws`. Drizzle ORM stores match state in PostgreSQL. Vitest and Supertest exercise the HTTP contracts against real Postgres; WebSocket integration tests connect real clients.

The design protects eight properties: **I1** unique, strictly monotonic `(match_id, seq)` ordering across restarts, cycles and innings; **I2** write-before-publish, committing each delivery before WebSocket projection; **I3** replay convergence with ordered, gap-free and duplicate-free replay-to-live handoff; **I4** database-backed identity and roles checked on every protected request; **I5** non-authoritative AI off the critical path with deterministic fallbacks and provenance; **I6** code-side numeric grounding against a database fact sheet; **I7** exactly-once settlement per `(match, cycle, innings, over)` via transaction and constraint; **I8** no secrets, password hashes or stack traces crossing API/WebSocket boundaries. See the [invariant-to-test map](docs/ARCHITECTURE.md#invariants-and-executable-checks).

AI is optional. Configure `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL`, and `AI_TIMEOUT_MS` for an OpenAI-compatible provider. Without a key the app uses deterministic moderation, commentary and answers. Generated match text is checked against database facts and labelled by source. AI never computes scores, settles points, authorizes users, or controls realtime delivery.

## Operations and transparency

- [Architecture and protocol](docs/ARCHITECTURE.md) · [Design decisions](docs/DECISIONS.md)
- [Render + Neon deployment and monitoring](docs/DEPLOYMENT.md)
- [AI usage, safeguards and development record](docs/AI_USAGE.md)
- [Load/reconnect measurements](docs/evidence/load-reconnect.json) · [Verification record](docs/evidence/verification.md)

The free Render service may sleep; the first visit or reconnect can incur a cold start. A keepalive is best effort, not an uptime guarantee. Provider timeouts fall back to match facts. The demo targets one match and one server process, not a multi-instance broadcast cluster.
