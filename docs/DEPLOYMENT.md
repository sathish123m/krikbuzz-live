# Deploy one Render web service with Neon Postgres

1. **Provision storage.** Create a Neon project/database and a role with the required schema and data privileges. Copy its SSL-enabled connection string into your private environment manager as `DATABASE_URL`. Use a separate local database for development and another ending in `_test` for tests.
2. **Initialize the intended database.** From the repository root install the pinned pnpm workspace. Supply the intended database settings privately to the migration process and verify the target first:

   ```sh
   pnpm install --frozen-lockfile
   pnpm db:migrate
   ```

   Migrate applies the checked-in Drizzle migrations. Do not seed fixtures or shared accounts. Test fixtures exist only inside `NODE_ENV=test`, and seeding is rejected in every other environment. Never point tests or the local load harness at the deployed database.

3. **Configure Render.** Connect the repository to a Node web service using the workspace root, Node 22+ and the `packageManager` version of pnpm. Build with `pnpm install --frozen-lockfile && pnpm build` (include build-time dev dependencies). Start with `node apps/server/dist/index.js`. One process accepts HTTP and WebSocket upgrades on the platform-provided `PORT`; there is no separate static-site deployment.
4. **Set the environment in the service settings.** Production reads process environment variables; the local `.env` file is not deployed.

   | Variable                                                 | Requirement / use                                                                                                                                                                                                                                                                                   |
   | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `DATABASE_URL`, `JWT_SECRET`                             | Required. Private Postgres connection setting and signing secret (at least 32 characters).                                                                                                                                                                                                          |
   | `NODE_ENV`, `PORT`, `CORS_ORIGIN`                        | Set `NODE_ENV=production` and use Render's port. Leave `CORS_ORIGIN` unset for the same-origin SPA. Only set it when a separate trusted browser origin needs access.                                                                                                                                |
   | `SPORTMONKS_API_TOKEN`                                   | Optional. Private Sportmonks Cricket API token for the live scoreboard feed. Keep it server-side; do not commit it or paste it into chat. Without it `/api/live` reports `unconfigured` and the home screen explains that the external feed is not connected, while local club scoring still works. |
   | `REALTIME_DATABASE_URL`                                  | Leave unset on one instance. Before enabling replicas, configure **every** instance with a direct/session PostgreSQL URL pointing to the same private database as `DATABASE_URL`, and the same `JWT_SECRET`. A transaction-pooled connection does not support `LISTEN`.                             |
   | `JWT_EXPIRES_IN`, `BCRYPT_ROUNDS`                        | Optional; defaults `7d` and `10`.                                                                                                                                                                                                                                                                   |
   | `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL`, `AI_TIMEOUT_MS` | Optional text provider. Live commentary is generated from confirmed scoreboard changes when a key is present and is labelled **AI commentary**; otherwise updates stay labelled **Score feed**. Default timeout 4000 ms; see [AI usage](AI_USAGE.md).                                               |

5. **Create a real scorer account when club scoring is needed.** Public signup creates fan accounts. After a person signs up through the site, promote that exact account in the intended Neon database (verify the project/database first; never put credentials in chat):

   ```sql
   UPDATE users SET role = 'admin' WHERE email = 'scorer@example.com';
   ```

   The role is reloaded from PostgreSQL on every protected request. The admin can then use **Score a club match**, record deliveries and finish the fixture so it leaves the live list. Never use the retired `@demo.krikbuzz` accounts; they are rejected outside tests.

6. **Check service health and live data.** `/api/health` is liveness; `/api/readiness` checks the database. For a deploy check, load `/`, verify `/api/live`, sign up or sign in with a real account, and check that WebSocket `/ws?matchId=<club-match-id>&afterSeq=0` reaches `ready` for a locally scored club match. When `SPORTMONKS_API_TOKEN` is set, confirm the feed state is `current` (or a clear unavailable state during provider trouble); when no match is in play, the page should say so rather than showing a simulated fixture. This is a procedure, not a claim of a live production check.

For an existing installation, apply migration `0002_durable_rate_limits` **before** rolling out this version if it is not already applied. Readiness checks for this schema. Login, signup, Ask and chat windows survive process replacement and are shared by replicas. Active sockets reconnect on process replacement. In replica mode all instances listen before accepting HTTP; a lost listener exits so the process supervisor can restart it and clients can recover from persisted history. This mode assumes one shared writable PostgreSQL primary, not independent regional databases.

## Sleep and monitoring

Render free instances can sleep while idle; Neon compute may also need to wake. The first request and socket initialization can therefore take longer than subsequent requests. The external score feed is polled by the server and resumes after wake or restart.

[keepalive.yml](../.github/workflows/keepalive.yml) requests the public `/api/health` every ten minutes and can be run with `workflow_dispatch`. It requires read-only repository permissions and no credentials, retries transport failures with bounded timeouts and fails unless the final status is 2xx. Scheduled workflows run from the default branch when Actions schedules are enabled. They may be delayed or disabled; neither the job nor a passing health response is an availability guarantee.

For independent observation and alerts, configure an external HTTPS uptime monitor (for example UptimeRobot) on the same `/api/health` path. Pick an interval consistent with provider policies and free-tier quotas. Keep load tests on a disposable local database; a keepalive does not need authentication, simulation or seed data.
