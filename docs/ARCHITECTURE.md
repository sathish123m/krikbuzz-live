# Architecture

```mermaid
flowchart LR
  UI[React match centre] -->|HTTP reads and authenticated writes| API[Express routes]
  UI <-->|one WebSocket /ws| GW[Gateway + in-process match hub]
  API --> S[Auth / live directory / matches / predictions / chat / analysis]
  API -->|server-side polling| SF[Cricbuzz public live scores]
  S <-->|Drizzle queries and transactions| DB[(PostgreSQL)]
  S -->|committed ball, accepted chat, commentary| GW
  S <-->|optional text completion| AI[OpenAI-compatible provider]
```

[`app.ts`](../apps/server/src/app.ts) mounts HTTP middleware and routes; [`index.ts`](../apps/server/src/index.ts) shares the hub between the HTTP app and upgrade handler and serves the Vite build. The browser renders snapshots; it does not reconstruct official scores or award points.

## HTTP flows

Paths below are relative to `/api`; `M` means `/matches/:matchId` for either a locally scored club match or a persisted provider fixture. Errors have `{error, code, requestId}`. Protected endpoints take a bearer JWT in the HTTP header. Endpoint paths and WebSocket frame names are part of the public contract and are kept stable.

| Method and path                                         | Access                                 | Result or effect                                                                                                                                                                    |
| ------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`, `GET /readiness`                         | Public                                 | Process liveness; separate database readiness probe (503 if unavailable).                                                                                                           |
| `POST /auth/signup`, `POST /auth/login`; `GET /auth/me` | Public writes; authenticated `/me`     | Token + public user on success; `/me` returns the current public user. Legacy `@demo.krikbuzz` accounts are rejected outside tests.                                                 |
| `GET /live`                                             | Public                                 | Provider score snapshot (`unconfigured`, `waiting`, `current`, `unavailable`, `checkedAt`, `fixtures`) plus live local club matches and an optional separate labelled `demo` entry. |
| `POST /live/club`                                       | Admin                                  | Validate teams, venue and overs; create a live locally scored match `{id, title}`.                                                                                                  |
| `GET M`, `GET M/scorecard`                              | Public                                 | `{match, cycle, score}` or `{match, cycle, innings}`. Latest cycle by default, cycle 1 before play.                                                                                 |
| `GET M/balls`                                           | Public                                 | Ascending `{balls}`; optional `afterSeq`, `cycle`, `innings`, `limit` (max 200). Without a cycle filter this spans cycles.                                                          |
| `POST M/balls`, `POST M/finish`                         | Admin                                  | Insert `{ball}`; finish sets `completed`, settles completed overs and removes the match from the live directory.                                                                    |
| `POST M/simulate`                                       | Admin, `NODE_ENV=test` only            | Deterministic test fixture helper. Returns 404 outside tests.                                                                                                                       |
| `GET M/commentary`, `POST M/ask`                        | Public history; authenticated question | Ascending entries by cycle/cursor; answer with provenance.                                                                                                                          |
| `GET M/chat/messages`, `POST M/chat/messages`           | Public history; authenticated post     | Recent messages oldest first; allowed post returns message and moderation provenance.                                                                                               |
| `POST M/predictions`, `GET M/predictions/me`            | Authenticated                          | Submit `{innings, over, bucket}`; read own predictions for a cycle.                                                                                                                 |
| `GET M/leaderboard`                                     | Public                                 | Cycle-scoped ranks with points, correct count and prediction count.                                                                                                                 |

For a ball write: authenticate and check admin role → validate body → match service transaction (lock match, allocate `seq`, insert delivery, update match) → settlement transaction → `publishBall` → notify commentary service. The production demo loop (`simulation/demo-match.ts`) and the test-only simulator endpoint use the same ingest, settlement, hub and commentary paths per delivery; a batch is not a single transaction. An interruption does not roll back previously committed balls.

### Live score feed

`modules/live/live-feed.ts` polls Cricbuzz's public live-score page `GET https://www.cricbuzz.com/cricket-match/live-scores` server-side every 30 seconds; no provider API key or token is needed. `modules/live/cricbuzz.ts` decodes the page's embedded Next.js streamed payload, validates matches with Zod, keeps only ongoing fixtures (including women's internationals and multi-innings matches), normalizes cricket overs notation and maps innings into the `LiveFixture` contract. The base `cricbuzzProvider` remains landing-page-only; production wires `createCricbuzzProvider()`, whose `loadDeliveries` reads each innings' public full-commentary JSON `GET /api/mcenter/{matchId}/full-commentary/{inningsId}` with browser headers, bounded timeouts, limited concurrency and per-match isolation. `modules/live/cricbuzz-deliveries.ts` maps delivery entries into `ProviderBallInput` (legal/illegal deliveries, wides/no-balls/byes, wickets and dismissal parsing, canonicalised dismissed-batter names, stable collision-checked `providerBallId`s derived from entry timestamps), ignores non-delivery notes such as over breaks and previews, skips malformed payloads, and caches finalised earlier innings while refreshing the current innings each poll. A changed status or innings signature appends a confirmed **score feed** line; when an AI provider is configured, a bounded completion based on that fact sheet may replace the newest line and mark it **AI commentary**. The UI renders this separate scoreboard feed alongside the match when no delivery commentary exists, and shows delivery-level commentary when available. An ungrounded, failed or superseded generation leaves the score-feed line intact. Provider failures or HTML changes keep the last confirmed snapshot and set the feed state to `unavailable`; the initial state is `waiting`, and the legacy union member `unconfigured` remains for compatibility.

`provider-sync.ts` persists confirmed provider fixtures and official innings totals (`matches.official_score`) first, and marks stale provider rows completed. When a delivery map is supplied it inserts only unseen deliveries in `(innings, over, ballInOver, providerBallId)` order with sequential `seq`, deduplicated by `(match_id, provider_ball_id)` under the match row lock; official totals stay authoritative for scoreboard `runs/wickets/overs` while persisted deliveries supply batting/bowling scorecard lines, recent balls and over settlement. Inserted balls publish over the hub, notify commentary with supplied Cricbuzz wording (provider provenance, bypassing AI) and trigger completed-over settlement. Detail fetch failures are isolated from official score updates; a fixture with no deliveries keeps predictions closed and shows official totals with empty player detail rather than fabricated balls. Provider matches remain read-only in club scoring. Locally scored club matches and the demo use the same persisted ball ledger and WebSocket path described below; the legacy `demo` fixture is hidden from REST and WebSocket outside tests. Separately, `simulation/demo-match.ts` creates and advances one `matches.is_demo` match through the same persisted paths, labels it as simulated in `/api/live` and `/api/matches`, and rotates to a new cycle on completion while pruning older demo cycles. It is excluded from real `fixtures` and `local` lists.

## Data model

[`db/schema.ts`](../apps/server/src/db/schema.ts) and [`drizzle/`](../apps/server/drizzle/) define the PostgreSQL schema. Every match- or user-owned row cascades on delete, and database checks/unique constraints back-stop application invariants.

```mermaid
erDiagram
  users ||--o{ predictions : submits
  users ||--o{ chat_messages : posts
  matches ||--o{ balls : contains
  matches ||--o{ predictions : receives
  matches ||--o{ over_settlements : settles
  matches ||--o{ chat_messages : hosts
  users {
    uuid id PK
    varchar email UK
    text password_hash
    varchar name
    enum role
    timestamptz created_at
  }
  matches {
    varchar id PK
    varchar title
    varchar venue
    varchar home_team
    varchar away_team
    integer overs_per_innings
    enum status
    integer current_innings
    enum source
    varchar competition
    varchar status_label
    boolean is_demo
    jsonb official_score
    timestamptz created_at
  }
  balls {
    bigserial id PK
    varchar match_id FK
    integer seq
    integer cycle
    integer innings
    integer over
    integer ball_in_over
    varchar batter
    varchar bowler
    integer runs_off_bat
    integer extra_runs
    boolean is_legal
    boolean is_wicket
    varchar dismissed_batter
    varchar dismissal_type
    text commentary
    integer provider_ball_id
    timestamptz created_at
  }
  predictions {
    uuid id PK
    uuid user_id FK
    varchar match_id FK
    integer cycle
    integer innings
    integer over
    enum bucket
    integer points
    timestamptz created_at
  }
  over_settlements {
    bigserial id PK
    varchar match_id FK
    integer cycle
    integer innings
    integer over
    integer runs
    enum bucket
    timestamptz settled_at
  }
  chat_messages {
    uuid id PK
    varchar match_id FK
    uuid user_id FK
    varchar text
    timestamptz created_at
  }
  rate_limit_attempts {
    text bucket
    timestamptz expires_at
  }
```

- `users`: hashed passwords, unique normalized email and a `fan`/`admin` role reloaded from the database on every protected request.
- `matches`: local club, provider fixture or explicitly labelled demo metadata, `source`, `is_demo`, optional `official_score` JSON snapshot (provider innings), status and current innings.
- `balls`: persisted delivery ledger for club, demo and any future delivery-level provider source. `(match_id, seq)` is unique and monotonic; `(match_id, provider_ball_id)` deduplicates provider deliveries. Indexed by match/cycle/innings/over and batter.
- `predictions`: one pick per user/match/cycle/innings/over with bucket `0-5`, `6-10` or `11+`; `points` is filled exactly once by settlement.
- `over_settlements`: one immutable winning-bucket row per match/cycle/innings/over, gating idempotent point updates.
- `chat_messages`: accepted moderated chat text with match and author references.
- `rate_limit_attempts`: expiring sliding-window rows for login/signup/Ask/chat limits.

Generated commentary is cached in memory for the live process and reconstructed deterministically from persisted `balls` when needed; it is not a new table. Provider fixture status and official innings are refreshed into `matches.official_score` on sync; provider deliveries and their supplied commentary are stored in `balls` with `provider_ball_id` and reconstructed as provider-provenance commentary for provider matches.

Scorecards merge official innings totals with computed delivery aggregates (`matches/official-score.ts`): official totals override runs/wickets/overs, while per-batter and per-bowler lines come from persisted deliveries when present. Byes and leg-byes are not charged to the bowler; run-outs and similar non-bowler dismissals do not credit a bowler wicket.

## Trade-offs

| Choice                                                                               | Benefit                                                                                        | Cost accepted                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One Node service serves SPA, API and WebSocket                                       | One origin and one deploy; hub shares transactions with ingest                                 | Process-local sockets, commentary cache and AI queue reset on restart; multi-replica live fan-out uses PostgreSQL LISTEN/NOTIFY                                                                                  |
| PostgreSQL as source of truth, provider snapshots and deliveries for external scores | Durable public facts and exact-once settlement; provider score never depends on generated text | Cricbuzz's public endpoints are unofficial and may change or throttle; official totals stay authoritative and missing detail falls back to totals-only with predictions closed rather than invented balls        |
| Optional OpenAI-compatible AI with deterministic fallbacks                           | App remains useful without a key; AI latency never blocks scoring/realtime                     | Best-effort generated text; numeric grounding limits invented numbers but not every semantic error                                                                                                               |
| Gemini default with automatic model fallback/cooldown                                | Deployed AI recovers from quota/model errors without hammering provider                        | First request after a quota change can still try a limited model before cooling down; operators should monitor `/api/live` diagnostics                                                                           |
| Server-side Cricbuzz public live-score and commentary polling                        | No provider key is required; normalizes payloads and isolates page-format parsing              | Coverage and availability depend on the public pages; payload format can change or block requests, detail failures keep official totals, and the 30-second poll bounds update freshness                          |
| In-memory commentary cache + deterministic reconstruction                            | No extra write path and history can be rebuilt from deliveries                                 | New process has no AI cache until regenerate/reconstruct; historical replies may be deterministic fallback                                                                                                       |
| Test-only deterministic simulation/accounts and separate demo loop                   | Reproducible integration tests plus an evaluable public demo even without a live fixture       | Production excludes simulator routes, legacy fixture and shared demo accounts; the public demo is `is_demo` labelled, looped and excluded from real lists; local setup requires real signup or DB role promotion |

## WebSocket handoff

1. Client opens `/ws?matchId=<match-id>&afterSeq=N` over WS/WSS for a club or provider match. `N` is a match-wide exclusive cursor; first connection uses zero. Invalid query, hidden legacy fixture IDs or unknown matches yield `{type:"error",code,message}` and close code 1008.
2. The [gateway](../apps/server/src/realtime/gateway.ts) verifies the match, subscribes **inactive**, reads persisted `seq > N` in ascending order, and emits one `{type:"ball",ball}` per row. Live events during this read are buffered.
3. Gateway emits `{type:"ready",matchId,lastSeq}` and activates the [hub subscription](../apps/server/src/realtime/hub.ts). Buffered balls are sorted and filtered against the delivered high-water mark, then buffered chat and commentary are flushed. New `{type:"chat",message}` and `{type:"commentary",commentary}` frames are live notifications only. A client `{type:"ping"}` gets `{type:"pong"}`.
4. The [web hook](../apps/web/src/realtime/useMatchRealtime.ts) reconnects with backoff from the last contiguous delivery. The stream isn't cycle-filtered: views select the snapshot cycle. On ready, refresh REST snapshots and paginate history; merge chat by ID and commentary by `seq` without downgrading AI entries. Ball bursts schedule single-flight snapshot refreshes without resetting the pending timer.

## Invariants and executable checks

The module paths below are under [`apps/server/src/modules`](../apps/server/src/modules); quoted test titles are from [`apps/server/tests`](../apps/server/tests). Provider sync uses the same gateway/hub path for persisted provider balls and commentary, and provider matches reject local ball/finish mutations with `PROVIDER_MATCH`.

| ID  | Guarantee and enforcement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Representative checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I1  | **Unique monotonic sequence.** `matches/matches.service.ts` locks the match row and allocates `MAX(seq)+1` inside the write transaction, so ordering spans cycles, innings and restarts; unique `(match_id, seq)` is the database backstop.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `matches.test.ts`: “assigns unique contiguous seq values under concurrent ingestion”; “assigns contiguous seq values across cycles and innings”; `schema.test.ts`: “rejects a duplicate (match_id, seq) ball”.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| I2  | **Write before publish.** Ball ingest and simulation commit the delivery and match update first; only after commit does the route call `publishBall` on the hub, followed by commentary work. Clients never receive an uncommitted ball projection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `matches.test.ts`: “requires admin auth to ingest balls and returns the exact ball shape”; `realtime.test.ts`: “broadcasts balls committed through the existing ball ingestion endpoint”; `simulator.test.ts`: “returns MATCH_NOT_FOUND for unknown matches”.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| I3  | **Replay convergence.** Gateway subscribes inactive, replays persisted `seq > cursor` in order, emits `ready(lastSeq)` and activates while filtering buffered live events; the client reconnects with the last contiguous delivery cursor. No gaps or duplicates across the handoff.                                                                                                                                                                                                                                                                                                                                                                                                                                 | `realtime.test.ts`: “streams ready, live balls, and replay with no duplicates or gaps”; “converges clients connected while simulation is publishing”; “delivers live balls to 50 connected clients in order after replay”; [independent load run](evidence/load-reconnect.json).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| I4  | **Roles from the database per request.** `auth/auth.middleware.ts` verifies the bearer token and reloads the user from Postgres on every protected request; `requireRole('admin')` protects club creation, finish, ingest and test-only simulation. Hiding the Admin tab is never authorization; signup cannot self-assign admin and legacy demo accounts are rejected outside tests.                                                                                                                                                                                                                                                                                                                                | `auth.test.ts`: “enforces roles from the database on every request and rejects deleted-user tokens”; “rejects invalid signup bodies and extra fields including role”; `live.test.ts`: “disables legacy fixtures, demo accounts and simulation outside tests while real auth works”; `matches.test.ts`: “requires admin auth to ingest balls and returns the exact ball shape”.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| I5  | **Non-authoritative AI off the critical path.** Ball commentary, provider scoreboard updates and Ask run after the authoritative score update, bounded by provider timeout, and fall back to deterministic fact-based or score-feed output on failure, rejection or malformed output. Outputs carry `source: "ai"`, `"provider"` for verbatim Cricbuzz delivery wording, or fallback/feed labels; scoring, settlement, auth and ball publication never call AI.                                                                                                                                                                                                                                                      | `analysis.test.ts`: “falls back to deterministic commentary on provider failure, invented numbers, and bad length”; “suppresses synchronous commentary failures on ball ingestion”; `live-feed.test.ts`: “labels grounded AI commentary and keeps score-feed fallbacks on failure or invented numbers”; “discards a stale AI response and generates commentary for the newer score”; `provider-sync.test.ts`: “persists deduplicated provider deliveries with provider commentary, scorecard, realtime and settlement”; `chat.test.ts`: “allows messages with fallback provenance when the injected provider fails”.                                                                                                                                                                                                                |
| I6  | **Numeric grounding in code.** `analysis/fact-sheet.ts` derives explicit facts from persisted balls/scorecards and `ai/grounding.ts` accepts generated numbers only when they appear in the fact sheet (ignoring IDs/timestamps); empty, over-long or ungrounded text is rejected and replaced deterministically.                                                                                                                                                                                                                                                                                                                                                                                                    | `analysis.test.ts`: “derives grounded numbers only from factual values and never from IDs or timestamps”; “extracts numeric tokens with thousands separators and decimals and grounds text”; “builds ball fact sheets from earlier balls in the same cycle and innings only”; “falls back to deterministic commentary on provider failure, invented numbers, and bad length”.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| I7  | **Exactly-once settlement.** `predictions/settlement.service.ts` closes an over after six legal balls, a later over/innings, or match completion. The settlement insert and prediction point updates share a transaction; unique `(match, cycle, innings, over)` ensures repeated/concurrent settlement yields one result (10 or 0 points).                                                                                                                                                                                                                                                                                                                                                                          | `predictions.test.ts`: “settles exactly once under concurrent and repeated calls and is a no-op when nothing is complete”; “settles every script over through the simulator path including the partial final over”; `schema.test.ts`: “rejects duplicate predictions per cycle and allows the same over in another cycle”.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| I8  | **Boundary hygiene.** API errors use `{error, code, requestId}` envelopes without stack traces; auth responses omit password hashes; unhandled-error logs record request metadata and error details without request bodies or headers; AI prompts exclude session tokens and database settings; WebSocket frames carry only public DTOs.                                                                                                                                                                                                                                                                                                                                                                             | `auth.test.ts`: “signs up a fan with a normalized email, hashed password and public user shape”; “logs in with normalized email and returns identical errors for unknown email and wrong password”; `app.test.ts`: “returns the 500 INTERNAL envelope and logs one structured line for an unhandled error”; `chat.test.ts`: “stores benign messages, lists them chronologically with names, and leaks no sensitive fields”; `analysis.test.ts`: “accepts grounded AI answers, falls back on invalid provider output, and leaks nothing”.                                                                                                                                                                                                                                                                                            |
| I9  | **Honest live directory and provider detail.** The live directory merges provider fixtures filtered to in-play matches with locally scored live non-demo club matches, excludes legacy fixtures, preserves the last confirmed snapshot on provider failure and reports unconfigured/unavailable/empty states separately. Provider detail loading enriches fixtures only when deliveries genuinely exist, isolates per-match/innings failures, derives stable deduplicated provider ball ids, and keeps official totals authoritative. The looping demo is exposed only in a separate labelled `demo` field and is visibly marked simulated in the UI. Legacy fixture routes and WebSockets are hidden outside tests. | `live-feed.test.ts`: “stays unconfigured without a token and never contacts the provider”; “keeps the last confirmed snapshot on provider or payload failures and recovers”; “syncs official totals first, then enriched deliveries, and keeps totals if detail loading fails”; `cricbuzz-deliveries.test.ts`: “maps legal deliveries, extras, wickets and skips non-delivery notes”; “isolates failed commentary requests and uses the commentary API with browser headers”; “caches finalised earlier innings and still refreshes the current innings”; `live.test.ts`: “returns the provider snapshot and only live non-legacy club matches”; `demo-match.test.ts`: “exposes the labelled demo separately from real local and provider matches”; “runs all match features on the demo and loops into fresh cycles with cleanup”. |

Fail-closed request validation lives in the HTTP layer; the deterministic simulation HTTP endpoint is test-only and disabled outside `NODE_ENV=test`, while the production demo loop drives only the isolated `is_demo` match. Manual club scoring, the demo loop and the test simulator share the same atomic ball ingest and settlement transactions. Cycle-isolated score derivation is covered by `scorecard.test.ts` and `matches.test.ts` (“returns scorecards from persisted balls and selects cycles with the default rule”).

See [AI usage](AI_USAGE.md) for numeric grounding. Postgres stores scoring, replay and expiring rate-limit attempts. A transaction-scoped lock serializes admission for each keyed bucket. Subscriber sockets and generated commentary caches are process-local. The optional PostgreSQL event channel fans live deliveries, chat and commentary out to sibling instances; only committed ball and chat history are durable.
