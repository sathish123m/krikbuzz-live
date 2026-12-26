# Verification record — 2026-12-26

Target: local built service and local development Postgres. No production URL, provider or deployment database was contacted.

| Command                                                     | Observed outcome                                                                                                  |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `pnpm format:check`                                         | Passed, all matched files conform to Prettier.                                                                    |
| `pnpm typecheck`                                            | Passed for shared, server and web packages.                                                                       |
| `pnpm test`                                                 | Vitest 3.2.7: 125 tests passed, 12 files passed, using the separate real Postgres test database.                  |
| `pnpm build`                                                | Server TypeScript build and production Vite build passed.                                                         |
| `AI_API_KEY='' PORT=4000 node apps/server/dist/index.js`    | Started the built service against the verified local, seeded dev database.                                        |
| `pnpm load:test -- --out docs/evidence/load-reconnect.json` | With `CLIENTS=50`, `SIMULATE=36` and seed credentials supplied privately via environment: exit 0, `passed: true`. |
| `CLIENTS=1 SIMULATE=0 pnpm load:test`                       | Additional read-only run at base 0: final 0, zero replay frames, REST converged, exit 0.                          |

## Measured result

The [recorded JSON](load-reconnect.json) was regenerated from this run (generated `2026-12-26T13:48:16.341Z`) and records Node **v22.20.0**, baseline **0**, final sequence **36**. All **50/50** original clients received **1–36** live; all **50/50** replacement clients received the same range in replay. Minimum and maximum replay count were both 36. Both phases had zero gaps, duplicates and errors; REST converged.

Initial connect-to-ready latency: **p50 76.79 ms**, **p95 80.88 ms**, **max 81.80 ms**. This is one local sample with AI disabled, not a hosted-service latency target.

## Cleanup

The server was stopped and a listener check found port **4000 released**. The dev reset used `TRUNCATE ... RESTART IDENTITY CASCADE` for transient data and restored the demo match to live innings 1. Queries verified:

| balls | chat_messages | predictions | over_settlements | users | matches | demo status / innings |
| ----: | ------------: | ----------: | ---------------: | ----: | ------: | --------------------- |
|     0 |             0 |           0 |                0 |     2 |       1 | live / 1              |

The two identities and roles matched the seed definitions. No users were created by the harness. The keepalive workflow was not dispatched as part of this verification.
