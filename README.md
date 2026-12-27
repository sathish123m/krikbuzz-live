# Krikbuzz Live

A mobile-first cricket match centre for real matches. Follow live scores from a connected cricket feed or score a club match delivery by delivery, read AI or score-feed commentary, predict an over, join the fan chat, or ask about the match. Scores come from provider scoreboards or persisted balls, never from a language model.

**[Live site](https://krikbuzz-live-mzq4.onrender.com/)** · **[Public repository](https://github.com/sathish123m/krikbuzz-live)** · **[Local verification evidence](docs/evidence/)**

## What you can do

- **Follow live matches:** the server polls Sportmonks Cricket `livescores` when `SPORTMONKS_API_TOKEN` is configured and shows genuine international, league and club fixtures with current scores, venue, status and a last-confirmed timestamp. Provider outages and unconfigured states are shown explicitly; scores are never simulated.
- **Read AI commentary:** confirmed scoreboard changes create a fact sheet. When an AI provider is configured, a grounded broadcast update is generated on scoreboard changes and labelled **AI commentary**; otherwise the confirmed score update stays labelled **Score feed**. This is scoreboard-level commentary, not fabricated ball-by-ball events.
- **Score a real club match:** an authenticated admin can create a local fixture and record each observed delivery, with persisted scorecards, commentary, WebSocket updates, chat and over predictions. Finishing the match closes scoring and removes it from the live list.
- **Create a real account:** email/password signup and login use PostgreSQL-backed identities and hashed passwords. Public signup creates fan accounts; the account menu is available even when no match is live.
- **Join the Fan Zone:** read live chat, post moderated messages, predict an over's run bundle and follow the leaderboard for locally scored club matches. Each over settles exactly once.
- **Reconnect:** one WebSocket carries live updates for locally scored matches. Missed balls replay from a cursor; REST supplies authoritative snapshots and chat/commentary history.

## Run locally

Use Node.js 22+ (with global `fetch` and `WebSocket`), pnpm 12+, and PostgreSQL. From the workspace root:

```sh
pnpm install --frozen-lockfile
cp .env.example .env
cp .env.test.example .env.test
```

Create a development database and a **different** test database with a name ending in `_test`. Set each file's `DATABASE_URL` to its own database and supply `JWT_SECRET` (at least 32 characters). Keep credentials in the environment, not in source control. For live provider scores, set `SPORTMONKS_API_TOKEN` in `.env` to a private Sportmonks Cricket API token; leave it blank to exercise the unconfigured state and local club scoring.

```sh
pnpm db:migrate
pnpm dev
```

Open `http://localhost:5173`; Vite proxies API and WebSocket requests to port 4000. Sign up in the UI to create a real fan account. There is no published fixture or shared login. Demo fixtures exist only inside the automated test suite.

To score a club match locally, promote your own signed-up account in the **intended local database** (never share operator credentials):

```sql
UPDATE users SET role = 'admin' WHERE email = 'you@example.com';
```

Sign in again through the UI and use **Score a club match** on the live centre.

```sh
pnpm format:check
pnpm typecheck
pnpm test
pnpm build
node apps/server/dist/index.js
```

Stop the dev server before starting the built service on the same port. The built service serves the SPA at `http://localhost:4000`. In production, inject environment variables into the process rather than relying on `.env`.

## Configuration

| Variable                                                 | Use                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`, `JWT_SECRET`                             | Required. PostgreSQL connection string and JWT signing secret (at least 32 characters).                                                                                                                                                                                                                                                                                             |
| `SPORTMONKS_API_TOKEN`                                   | Optional. Server-side Sportmonks Cricket API token for live international/league scores. Without it the UI reports that the external feed is not connected.                                                                                                                                                                                                                         |
| `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL`, `AI_TIMEOUT_MS` | Optional OpenAI-compatible provider for live commentary, Ask, chat moderation and deterministic fallbacks. `GEMINI_API_KEY`, `GOOGLE_API_KEY` and `OPENAI_API_KEY` are accepted as key aliases; Gemini keys default to the Gemini compatible endpoint and `gemini-helium`. Default timeout `8000` ms. Without a key, score-feed facts and deterministic responses remain available. |
| `NODE_ENV`, `PORT`, `CORS_ORIGIN`                        | Set `NODE_ENV=production` on a server. `CORS_ORIGIN` is only needed for a separate trusted browser origin.                                                                                                                                                                                                                                                                          |
| `REALTIME_DATABASE_URL`                                  | Optional PostgreSQL LISTEN/NOTIFY channel shared by multiple replicas of locally scored matches.                                                                                                                                                                                                                                                                                    |

## Design in brief

TypeScript throughout: a pnpm workspace with a React/Vite/Tailwind SPA, shared types, and one Node/Express service using native WebSocket frames via `ws`. Drizzle ORM stores accounts and locally scored match state in PostgreSQL. Vitest and Supertest exercise the HTTP contracts against real Postgres; WebSocket integration tests connect real clients.

The design protects the original eight properties: **I1** unique, strictly monotonic `(match_id, seq)` ordering across restarts, cycles and innings; **I2** write-before-publish, committing each delivery before WebSocket projection; **I3** replay convergence with ordered, gap-free and duplicate-free replay-to-live handoff; **I4** database-backed identity and roles checked on every protected request; **I5** non-authoritative AI off the critical path with deterministic fallbacks and provenance; **I6** code-side numeric grounding against a fact sheet; **I7** exactly-once settlement per `(match, cycle, innings, over)` via transaction and constraint; **I8** no secrets, password hashes or stack traces crossing API/WebSocket boundaries. See the [architecture and invariant map](docs/ARCHITECTURE.md#invariants-and-executable-checks).

The external score feed is polled server-side every 30 seconds; the API token stays on the server. Provider fixtures are persisted into PostgreSQL with their official innings snapshot and, when the provider returns them, deliveries are persisted into the same `balls` table so Ask, chat, predictions, commentary and realtime updates work for external matches too. Provider matches remain read-only in club scoring. Local club matches use the persisted ball ledger, player-level scorecards, predictions, chat and WebSocket replay. `/api/live` exposes sanitized `ai` and `providerSync` diagnostics so operators can see whether AI calls and provider ball sync are working without exposing credentials. Legacy test fixtures and shared test accounts are hidden and rejected outside `NODE_ENV=test`.

AI is optional. Configure `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL`, and `AI_TIMEOUT_MS` for an OpenAI-compatible provider; Gemini keys work via `GEMINI_API_KEY`/`GOOGLE_API_KEY` with the compatible endpoint and default model `gemini-helium`. Without a key, the app uses score-feed lines and deterministic moderation, commentary and answers. Generated text is numerically grounded against the supplied facts and labelled by source. AI never computes scores, settles points, authorizes users, or controls realtime delivery.

## Operations and transparency

- [Architecture and protocol](docs/ARCHITECTURE.md) · [Design decisions](docs/DECISIONS.md)
- [Render + Neon deployment and monitoring](docs/DEPLOYMENT.md)
- [AI usage, safeguards and development record](docs/AI_USAGE.md)
- [Load/reconnect measurements](docs/evidence/load-reconnect.json) · [Verification record](docs/evidence/verification.md)

The free Render service may sleep; the first visit or reconnect can incur a cold start. A keepalive is best effort, not an uptime guarantee. Provider timeouts fall back to confirmed score-feed lines. Live provider coverage depends on the Sportmonks subscription and current fixtures.
