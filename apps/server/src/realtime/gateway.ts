import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { and, asc, eq, gt } from 'drizzle-orm';
import { WebSocketServer, type WebSocket } from 'ws';
import { db, type Database } from '../db/client.js';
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

    const initialize = async (): Promise<void> => {
      const [match] = await database
        .select({ id: matches.id })
        .from(matches)
        .where(eq(matches.id, matchId))
        .limit(1);

      if (disconnected || socket.readyState !== socket.OPEN) {
        return;
      }

      if (!match) {
        sendErrorAndClose(socket, 'MATCH_NOT_FOUND', 'Match not found');
        return;
      }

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

      const backlog = await database
        .select(ballSelection)
        .from(balls)
        .where(and(eq(balls.matchId, matchId), gt(balls.seq, afterSeq)))
        .orderBy(asc(balls.seq));

      if (disconnected || socket.readyState !== socket.OPEN) {
        return;
      }

      for (const row of backlog) {
        const ball = toBallDto(row);
        if (ball.seq <= lastSent) {
          continue;
        }
        lastSent = ball.seq;
        sendFrame(socket, { type: 'ball', ball });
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
