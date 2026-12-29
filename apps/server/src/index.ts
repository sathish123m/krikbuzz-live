import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createApp } from './app.js';
import { createAiProvider } from './ai/ai.provider.js';
import { closeDatabase, db } from './db/client.js';
import { env } from './env.js';
import { createCommentaryService } from './modules/analysis/commentary.service.js';
import { createLiveFeed } from './modules/live/live-feed.js';
import { createProviderSync } from './modules/live/provider-sync.js';
import { createSettlementService } from './modules/predictions/settlement.service.js';
import { createDemoMatchLoop } from './modules/simulation/demo-match.js';
import { attachRealtimeGateway } from './realtime/gateway.js';
import { createRealtimeHub } from './realtime/hub.js';
import { createPostgresHub } from './realtime/postgres-hub.js';

const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));

try {
  await migrate(db, { migrationsFolder });
} catch (error) {
  console.error(
    JSON.stringify({
      level: 'error',
      event: 'migration_failed',
      errorName: error instanceof Error ? error.name : 'unknown',
    }),
  );
  process.exit(1);
}

const aiProvider = createAiProvider({
  apiKey: env.AI_API_KEY,
  baseUrl: env.AI_BASE_URL,
  model: env.AI_MODEL,
  timeoutMs: env.AI_TIMEOUT_MS,
});

const webDistDir = fileURLToPath(new URL('../../web/dist', import.meta.url));
const hasWebBuild = existsSync(path.join(webDistDir, 'index.html'));
const realtimeHub = env.REALTIME_DATABASE_URL
  ? await createPostgresHub(env.REALTIME_DATABASE_URL, env.JWT_SECRET, () =>
      shutdown('realtime_disconnected'),
    )
  : createRealtimeHub();
const commentaryService = createCommentaryService({ realtimeHub, aiProvider });
const settlementService = createSettlementService();
const providerSync = env.SPORTMONKS_API_TOKEN
  ? createProviderSync({
      token: env.SPORTMONKS_API_TOKEN,
      realtimeHub,
      commentaryService,
      settlementService,
    })
  : undefined;

const liveFeed = createLiveFeed(env.SPORTMONKS_API_TOKEN, aiProvider, fetch, {
  sync: providerSync,
});
liveFeed.start();
const demoMatchLoop = createDemoMatchLoop({ realtimeHub, commentaryService });
try {
  await demoMatchLoop.ensureMatch();
} catch (error) {
  console.error(
    JSON.stringify({
      level: 'error',
      event: 'demo_match_ensure_failed',
      errorName: error instanceof Error ? error.name : typeof error,
    }),
  );
}
demoMatchLoop.start();
const app = createApp({
  aiProvider,
  commentaryService,
  liveFeed,
  webDistDir: hasWebBuild ? webDistDir : undefined,
  realtimeHub,
});

const server = app.listen(env.PORT, () => {
  console.log(`[server] listening on port ${env.PORT} (${env.NODE_ENV})`);
});

const realtimeGateway = attachRealtimeGateway(server, { hub: realtimeHub });

let shuttingDown = false;

function shutdown(signal: NodeJS.Signals | 'realtime_disconnected'): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  const demoStopped = demoMatchLoop.stop();
  liveFeed.stop();

  const forceExit = setTimeout(() => {
    console.error(`[server] forced exit after timeout (${signal})`);
    process.exit(1);
  }, 10_000);

  void (async () => {
    const drained = new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeIdleConnections();
    });
    try {
      await Promise.all([drained, realtimeGateway.close(), demoStopped]);
      await realtimeHub.close();
      await closeDatabase();
      clearTimeout(forceExit);
      process.exit(signal === 'realtime_disconnected' ? 1 : 0);
    } catch (error) {
      console.error(
        `[server] error during shutdown: ${error instanceof Error ? error.name : 'unknown'}`,
      );
      process.exit(1);
    }
  })();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
