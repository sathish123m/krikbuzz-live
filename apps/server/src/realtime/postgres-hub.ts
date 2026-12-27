import { createHmac, timingSafeEqual } from 'node:crypto';
import { Client } from 'pg';
import { createRealtimeHub, type RealtimeHub } from './hub.js';
import type { ServerFrame } from './protocol.js';

type Broadcast = Extract<ServerFrame, { type: 'ball' | 'chat' | 'commentary' }>;
const channel = 'krikbuzz_live_events';

// LISTEN needs a session connection, not a transaction-pooled database URL.
export async function createPostgresHub(
  connectionString: string,
  secret: string,
  onDisconnect: () => void,
): Promise<RealtimeHub> {
  const local = createRealtimeHub();
  const client = new Client({ connectionString, connectionTimeoutMillis: 3000, keepAlive: true });
  let closed = false;
  let listening = false;
  const disconnected = () => {
    if (closed || !listening) return;
    listening = false;
    onDisconnect();
  };
  client.on('error', disconnected);
  client.on('end', disconnected);
  const sign = (text: string) =>
    createHmac('sha256', secret).update('realtime:').update(text).digest();
  client.on('notification', (notification) => {
    const payload = notification.payload;
    if (closed || !payload || notification.channel !== channel) return;
    const data = payload.slice(64);
    const signature = Buffer.from(payload.slice(0, 64), 'hex');
    if (signature.length !== 32 || !timingSafeEqual(signature, sign(data))) return;
    const { matchId, frame } = JSON.parse(data) as { matchId: string; frame: Broadcast };
    if (frame.type === 'ball') local.publishBall(matchId, frame.ball);
    else if (frame.type === 'chat') local.publishChat(matchId, frame.message);
    else local.publishCommentary(matchId, frame.commentary);
  });
  try {
    await client.connect();
    await client.query(`LISTEN ${channel}`);
    listening = true;
  } catch (error) {
    closed = true;
    await client.end().catch(() => {});
    throw error;
  }
  let pending = Promise.resolve();
  let queued = 0;
  function publish(matchId: string, frame: Broadcast) {
    if (closed || !listening) return;
    // Restart and recover from history if Postgres can no longer keep up.
    if (queued >= 1024) {
      disconnected();
      return;
    }
    const data = JSON.stringify({ matchId, frame });
    queued++;
    pending = pending.then(async () => {
      try {
        if (listening)
          await client.query('select pg_notify($1,$2)', [
            channel,
            sign(data).toString('hex') + data,
          ]);
      } catch {
        disconnected();
      } finally {
        queued--;
      }
    });
  }
  return {
    subscribe: local.subscribe,
    publishBall: (matchId, ball) => publish(matchId, { type: 'ball', ball }),
    publishChat: (matchId, message) => publish(matchId, { type: 'chat', message }),
    publishCommentary: (matchId, commentary) =>
      publish(matchId, { type: 'commentary', commentary }),
    async close() {
      closed = true;
      local.close();
      await pending;
      await client.end();
    },
  };
}
