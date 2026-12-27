import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { and, asc, eq, gt } from 'drizzle-orm';
import { WebSocketServer, type WebSocket } from 'ws';
import { db, type Database } from '../db/client.js';
import { isHiddenFixtureId } from '../legacy-fixtures.js';
import { balls, matches } from '../db/schema.js';
import {
  ballSelection,
  toBallDto,
  type MatchesService,
} from '../modules/matches/matches.service.js';
import { createRealtimeHub, type RealtimeHub, type RealtimeSubscription } from './hub.js';
import { parseRealtimeQuery, type ServerFrame } from './protocol.js';

export interface AttachRealtimeGatewayOptions {
  hub?: RealtimeHub;
  database?: Database;
  matchesService?: MatchesService;
}

export interface RealtimeGateway {
  close(): Promise<void>;
}

function sendFrame(socket: WebSocket, frame: ServerFrame): void {
  if (socket.readyState !== socket.OPEN) {
    return;
  }
  try {
    socket.send(JSON.stringify(frame));
  } catch {
    try {
      socket.terminate();
    } catch {
      // The socket is already unusable.
    }
  }
}

function sendErrorAndClose(
  socket: WebSocket,
  code: 'INVALID_QUERY' | 'MATCH_NOT_FOUND',
  message: string,
): void {
  sendFrame(socket, { type: 'error', code, message });
  try {
    socket.close(1008);
  } catch {
    socket.terminate();
  }
}

export function attachRealtimeGateway(
  server: HttpServer,
  options: AttachRealtimeGatewayOptions = {},
): RealtimeGateway {
  const hub = options.hub ?? createRealtimeHub();
  const database = options.database ?? db;
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();
  let closed = false;

  // Only group subscribers waiting BEFORE the query starts. Sharing an older
  // in-flight snapshot could miss a commit made before a later subscription.
  const pageSize = 200;
  async function readPage(matchId: string, afterSeq: number) {
    const rows = await database
      .select({ id: matches.id, ball: ballSelection })
      .from(matches)
      .leftJoin(balls, and(eq(matches.id, balls.matchId), gt(balls.seq, afterSeq)))
      .where(eq(matches.id, matchId))
      .orderBy(asc(balls.seq))
      .limit(pageSize);
    if (!rows.length) return undefined;
    return rows.flatMap(({ ball }) =>
      ball
        ? [{ seq: ball.seq, json: JSON.stringify({ type: 'ball', ball: toBallDto(ball) }) }]
        : [],
    );
  }
  const waiting = new Map<string, ReturnType<typeof readPage>>();
  function replayPage(matchId: string, afterSeq: number) {
    const key = `${matchId}:${afterSeq}`;
    const existing = waiting.get(key);
    if (existing) return existing;
    const page = new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
      waiting.delete(key);
      return readPage(matchId, afterSeq);
    });
    waiting.set(key, page);
    return page;
  }

  const handleUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    let url: URL;

    try {
      url = new URL(request.url ?? '', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }

    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  };

  server.on('upgrade', handleUpgrade);

  wss.on('connection', (socket: WebSocket, request: IncomingMessage) => {
    clients.add(socket);
    let disconnected = false;
    let subscription: RealtimeSubscription | undefined;
    let lastSent = 0;

    const cleanup = (): void => {
      if (disconnected) {
        return;
      }
      disconnected = true;
      subscription?.unsubscribe();
      subscription = undefined;
      clients.delete(socket);
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);

    socket.on('message', (data) => {
      try {
        const parsed: unknown = JSON.parse(data.toString());
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          'type' in parsed &&
          parsed.type === 'ping'
        ) {
          sendFrame(socket, { type: 'pong' });
        }
      } catch {
        // Ignore malformed or unsupported inbound messages.
      }
    });

    let url: URL;
    try {
      url = new URL(request.url ?? '', 'http://localhost');
    } catch {
      sendErrorAndClose(socket, 'INVALID_QUERY', 'Invalid query parameters');
      return;
    }

    const parsedQuery = parseRealtimeQuery(url.searchParams);
    if (!parsedQuery.ok) {
      sendErrorAndClose(socket, 'INVALID_QUERY', 'Invalid query parameters');
      return;
    }

    const { matchId, afterSeq } = parsedQuery.value;
    if (isHiddenFixtureId(matchId)) {
      sendErrorAndClose(socket, 'MATCH_NOT_FOUND', 'Match not found');
      return;
    }

    const initialize = async (): Promise<void> => {
      lastSent = afterSeq;

      subscription = hub.subscribe(
        matchId,
        (ball) => {
          if (disconnected || socket.readyState !== socket.OPEN) {
            return;
          }
          if (ball.seq <= lastSent) {
            return;
          }
          lastSent = ball.seq;
          sendFrame(socket, { type: 'ball', ball });
        },
        (message) => {
          if (disconnected || socket.readyState !== socket.OPEN) {
            return;
          }
          sendFrame(socket, { type: 'chat', message });
        },
        (commentary) => {
          if (disconnected || socket.readyState !== socket.OPEN) {
            return;
          }
          sendFrame(socket, { type: 'commentary', commentary });
        },
      );

      while (!disconnected) {
        const page = await replayPage(matchId, lastSent);
        if (disconnected || socket.readyState !== socket.OPEN) return;
        if (!page) {
          sendErrorAndClose(socket, 'MATCH_NOT_FOUND', 'Match not found');
          return;
        }
        for (const frame of page) {
          socket.send(frame.json);
          lastSent = frame.seq;
        }
        if (page.length < pageSize) break;
      }

      sendFrame(socket, { type: 'ready', matchId, lastSeq: lastSent });
      subscription.activate(lastSent);
    };

    void initialize().catch(() => {
      if (!disconnected && socket.readyState === socket.OPEN) {
        try {
          socket.close(1011);
        } catch {
          socket.terminate();
        }
      }
    });
  });

  return {
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;

      server.off('upgrade', handleUpgrade);

      for (const client of clients) {
        try {
          client.terminate();
        } catch {
          // Ignore sockets that are already closed.
        }
      }
      clients.clear();

      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    },
  };
}
