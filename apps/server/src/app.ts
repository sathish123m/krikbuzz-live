import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import type { ErrorEnvelope, HealthResponse, ReadinessResponse } from '@krikbuzz/shared';
import type { AiProvider } from './ai/ai.provider.js';
import { checkDatabase } from './db/client.js';
import { env } from './env.js';
import { createAnalysisRouter } from './modules/analysis/analysis.routes.js';
import {
  createCommentaryService,
  type CommentaryService,
} from './modules/analysis/commentary.service.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { createChatRouter } from './modules/chat/chat.routes.js';
import { createMatchesRouter } from './modules/matches/matches.routes.js';
import { createPredictionsRouter } from './modules/predictions/predictions.routes.js';
import { createRealtimeHub, type RealtimeHub } from './realtime/hub.js';
import type { LiveFeed } from './modules/live/live-feed.js';
import { createLiveRouter } from './modules/live/live.routes.js';
import { isHiddenFixtureId } from './legacy-fixtures.js';

export interface CreateAppOptions {
  aiProvider?: AiProvider;
  liveFeed?: LiveFeed;
  readinessProbe?: () => Promise<boolean>;
  corsOrigin?: string;
  webDistDir?: string;
  analysisRouter?: Router;
  authRouter?: Router;
  chatRouter?: Router;
  commentaryService?: CommentaryService;
  matchesRouter?: Router;
  liveRouter?: Router;
  predictionsRouter?: Router;
  realtimeHub?: RealtimeHub;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function resolveRequestId(req: Request): string {
  const incoming = req.get('x-request-id');
  return incoming !== undefined && REQUEST_ID_PATTERN.test(incoming) ? incoming : randomUUID();
}

function errorBody(code: string, error: string, requestId: string): ErrorEnvelope {
  return { error, code, requestId };
}

function getErrorType(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('type' in error)) {
    return undefined;
  }
  return typeof error.type === 'string' ? error.type : undefined;
}

function logUnhandledError(error: unknown, req: Request, requestId: string): void {
  console.error(
    JSON.stringify({
      level: 'error',
      event: 'unhandled_error',
      requestId,
      method: req.method,
      path: req.path,
      errorName: error instanceof Error ? error.name : typeof error,
      errorMessage: error instanceof Error ? error.message : undefined,
      stack: error instanceof Error ? error.stack : undefined,
    }),
  );
}

export function createApp(options: CreateAppOptions = {}): express.Express {
  const app = express();
  const readinessProbe = options.readinessProbe ?? checkDatabase;
  const corsOrigin = options.corsOrigin ?? env.CORS_ORIGIN;
  const webDistDir = options.webDistDir ? path.resolve(options.webDistDir) : undefined;
  const webIndexPath = webDistDir ? path.join(webDistDir, 'index.html') : undefined;
  const realtimeHub = options.realtimeHub ?? createRealtimeHub();
  const commentaryService =
    options.commentaryService ??
    createCommentaryService({ realtimeHub, aiProvider: options.aiProvider });

  app.disable('x-powered-by');

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
    next();
  });

  app.use((req, res, next) => {
    const requestId = resolveRequestId(req);
    res.locals.requestId = requestId;
    res.setHeader('x-request-id', requestId);
    next();
  });

  app.use(cors({ origin: corsOrigin ? [corsOrigin] : false }));

  app.use('/api', express.json({ strict: false }));
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  app.get('/api/health', (_req, res) => {
    const body: HealthResponse = { status: 'ok' };
    res.status(200).json(body);
  });

  app.get('/api/readiness', async (_req, res) => {
    let ready = false;

    try {
      ready = await readinessProbe();
    } catch {
      ready = false;
    }

    const body: ReadinessResponse = { status: ready ? 'ready' : 'unavailable' };
    res.status(ready ? 200 : 503).json(body);
  });

  app.use('/api/auth', options.authRouter ?? createAuthRouter());
  app.use(
    '/api/live',
    options.liveRouter ??
      createLiveRouter({ aiProvider: options.aiProvider, liveFeed: options.liveFeed }),
  );
  app.use('/api/matches', (req, res, next) => {
    const rawSegment = req.path.split('/')[1] ?? '';
    let matchId = rawSegment;
    try {
      matchId = decodeURIComponent(rawSegment);
    } catch {
      // A malformed escape cannot match a real fixture identifier.
    }
    if (isHiddenFixtureId(matchId)) {
      res.status(404).json(errorBody('NOT_FOUND', 'Not found', res.locals.requestId as string));
      return;
    }
    next();
  });
  app.use('/api/matches', options.predictionsRouter ?? createPredictionsRouter());
  app.use(
    '/api/matches',
    options.chatRouter ?? createChatRouter({ realtimeHub, aiProvider: options.aiProvider }),
  );
  app.use(
    '/api/matches',
    options.analysisRouter ??
      createAnalysisRouter({ commentaryService, aiProvider: options.aiProvider }),
  );
  app.use(
    '/api/matches',
    options.matchesRouter ?? createMatchesRouter({ realtimeHub, commentaryService }),
  );

  app.use('/api', (_req, res) => {
    const requestId = res.locals.requestId as string;
    res.status(404).json(errorBody('NOT_FOUND', 'Not found', requestId));
  });

  if (webDistDir && webIndexPath && existsSync(webIndexPath)) {
    app.use(
      express.static(webDistDir, {
        setHeaders(res, filePath) {
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else {
            res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
          }
        },
      }),
    );
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path === '/api' || req.path.startsWith('/api/')) {
        next();
        return;
      }
      if (path.posix.basename(req.path).includes('.') || req.path.startsWith('/assets/')) {
        res.status(404).json(errorBody('NOT_FOUND', 'Not found', res.locals.requestId as string));
        return;
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(webIndexPath);
    });
  }

  app.use((_req, res) => {
    const requestId = res.locals.requestId as string;
    res.status(404).json(errorBody('NOT_FOUND', 'Not found', requestId));
  });

  app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    const requestId = res.locals.requestId as string;
    const errorType = getErrorType(error);

    if (errorType === 'entity.parse.failed') {
      res.status(400).json(errorBody('INVALID_JSON', 'Malformed JSON body', requestId));
      return;
    }

    if (errorType === 'entity.too.large') {
      res.status(413).json(errorBody('PAYLOAD_TOO_LARGE', 'Request body too large', requestId));
      return;
    }

    logUnhandledError(error, req, requestId);
    res.status(500).json(errorBody('INTERNAL', 'Internal server error', requestId));
  });

  return app;
}
