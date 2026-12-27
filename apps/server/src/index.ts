import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { closeDatabase } from './db/client.js';
import { env } from './env.js';
import { createLiveFeed } from './modules/live/live-feed.js';
import { createAiProvider } from './ai/ai.provider.js';
import { attachRealtimeGateway } from './realtime/gateway.js';
import { createRealtimeHub } from './realtime/hub.js';
import { createPostgresHub } from './realtime/postgres-hub.js';

const webDistDir = fileURLToPath(new URL('../../web/dist', import.meta.url));
const hasWebBuild = existsSync(path.join(webDistDir, 'index.html'));
const realtimeHub = env.REALTIME_DATABASE_URL
  ? await createPostgresHub(env.REALTIME_DATABASE_URL, env.JWT_SECRET, () =>
      shutdown('realtime_disconnected'),
    )
  : createRealtimeHub();

const liveFeed = createLiveFeed(
  env.SPORTMONKS_API_TOKEN,
  createAiProvider({
    apiKey: env.AI_API_KEY,
    baseUrl: env.AI_BASE_URL,
    model: env.AI_MODEL,
    timeoutMs: env.AI_TIMEOUT_MS,
  }),
);
liveFeed.start();
const app = createApp({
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
      await Promise.all([drained, realtimeGateway.close()]);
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
