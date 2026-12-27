# Deploy one Render web service with Neon Postgres

1. **Provision storage.** Create a Neon project/database and a role with the required schema and data privileges. Copy its SSL-enabled connection string into your private environment manager as `DATABASE_URL`. Use a separate local database for development and another ending in `_test` for tests.
2. **Initialize the intended database.** From the repository root install the pinned pnpm workspace. For local setup use `.env`; for a deployment, supply the intended database settings privately to the migration/seed process. Verify the target before running either command:

   ```sh
   pnpm install --frozen-lockfile
   pnpm db:migrate
   pnpm db:seed
   ```

   Migrate applies the checked-in Drizzle migrations. Seed creates/updates the `demo` fixture and public-demo accounts. These are demo identities, not private operator credentials. Reseeding updates demo account hashes; it does not reset ball history. Never point tests or the evidence reset at the deployed database.

3. **Configure Render.** Connect the repository to a Node web service using the workspace root, Node 22+ and the `packageManager` version of pnpm. Build with `pnpm install --frozen-lockfile && pnpm build` (include build-time dev dependencies). Start with `node apps/server/dist/index.js`. One process accepts HTTP and WebSocket upgrades on the platform-provided `PORT`; there is no separate static-site deployment.
4. **Set the environment in the service settings.** Production reads process environment variables; the local `.env` file is not deployed.

   | Variable                                                 | Requirement / use                                                                                                                                                                                                                                                       |
   | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `DATABASE_URL`, `JWT_SECRET`                             | Required. Private Postgres connection setting and signing secret (at least 32 characters).                                                                                                                                                                              |
   | `NODE_ENV`, `PORT`, `CORS_ORIGIN`                        | Set `NODE_ENV=production` and use Render's port. Leave `CORS_ORIGIN` unset for the same-origin SPA. Only set it when a separate trusted browser origin needs access.                                                                                                    |
   | `REALTIME_DATABASE_URL`                                  | Leave unset on one instance. Before enabling replicas, configure **every** instance with a direct/session PostgreSQL URL pointing to the same private database as `DATABASE_URL`, and the same `JWT_SECRET`. A transaction-pooled connection does not support `LISTEN`. |
   | `JWT_EXPIRES_IN`, `BCRYPT_ROUNDS`                        | Optional; defaults `7d` and `10`.                                                                                                                                                                                                                                       |
   | `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL`, `AI_TIMEOUT_MS` | Optional text provider. With no key the app needs no AI service. Default timeout 4000 ms; see [AI usage](AI_USAGE.md).                                                                                                                                                  |

5. **Check service health.** `/api/health` is liveness; `/api/readiness` checks the database. For a deploy check, load `/`, open the demo match and check that `/ws` reaches `ready`. This is a procedure, not a claim of a live production check.

For an existing installation, apply migration `0002_durable_rate_limits` **before** rolling out this version. It adds an indexed table; no reseed is needed. Readiness checks for this schema. Login, signup, Ask and chat windows survive process replacement and are shared by replicas. Active sockets reconnect on process replacement. In replica mode all instances listen before accepting HTTP; a lost listener exits so the process supervisor can restart it and clients can recover from persisted history. This mode assumes one shared writable PostgreSQL primary, not independent regional databases.

## Sleep and monitoring

Render free instances can sleep while idle; Neon compute may also need to wake. The first request and socket initialization can therefore take longer than subsequent requests.

[keepalive.yml](../.github/workflows/keepalive.yml) requests the public `/api/health` every ten minutes and can be run with `workflow_dispatch`. It requires read-only repository permissions and no credentials, retries transport failures with bounded timeouts and fails unless the final status is 2xx. Scheduled workflows run from the default branch when Actions schedules are enabled. They may be delayed or disabled; neither the job nor a passing health response is an availability guarantee.

For independent observation and alerts, configure an external HTTPS uptime monitor (for example UptimeRobot) on the same `/api/health` path. Pick an interval consistent with provider policies and free-tier quotas. Keep load tests on a disposable local database; a keepalive does not need authentication or simulation.
