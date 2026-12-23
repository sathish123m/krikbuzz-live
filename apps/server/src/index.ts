import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { closeDatabase } from './db/client.js';
import { env } from './env.js';
import { attachRealtimeGateway } from './realtime/gateway.js';
import { createRealtimeHub } from './realtime/hub.js';

const webDistDir = fileURLToPath(new URL('../../web/dist', import.meta.url));
const hasWebBuild = existsSync(path.join(webDistDir, 'index.html'));
const realtimeHub = createRealtimeHub();

const app = createApp({
  webDistDir: hasWebBuild ? webDistDir : undefined,
  realtimeHub,
});

const server = app.listen(env.PORT, () => {
  console.log(`[server] listening on port ${env.PORT} (${env.NODE_ENV})`);
});

const realtimeGateway = attachRealtimeGateway(server, { hub: realtimeHub });

let shuttingDown = false;

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  const forceExit = setTimeout(() => {
    console.error(`[server] forced exit after timeout (${signal})`);
    process.exit(1);
  }, 10_000);

  void (async () => {
    try {
      await realtimeGateway.close();
    } catch (error) {
      console.error(
        `[server] error while closing realtime gateway: ${
          error instanceof Error ? error.name : 'unknown'
        }`,
      );
    } finally {
      realtimeHub.close();
    }

    server.close((error) => {
      if (error) {
        console.error(`[server] error while closing HTTP server: ${error.name}`);
      }

      void closeDatabase()
        .then(() => {
          clearTimeout(forceExit);
          process.exit(0);
        })
        .catch((closeError: unknown) => {
          console.error(
            `[server] error while closing database: ${
              closeError instanceof Error ? closeError.name : 'unknown'
            }`,
          );
          clearTimeout(forceExit);
          process.exit(1);
        });
    });

    server.closeIdleConnections();
  })();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
