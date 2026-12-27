import { batchPublicRead } from '../../http/public-read.js';
import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import type { AiProvider } from '../../ai/ai.provider.js';
import type { Database } from '../../db/client.js';
import { sendError } from '../../http/errors.js';
import { createAuthService } from '../auth/auth.service.js';
import { createRequireAuth, getAuthUser } from '../auth/auth.middleware.js';
import { AnalysisServiceError } from './analysis.errors.js';
import { askBodySchema, commentaryListQuerySchema } from './analysis.schema.js';
import { createAskService, type AskService } from './ask.service.js';
import { createCommentaryService, type CommentaryService } from './commentary.service.js';

export interface AnalysisRouterDependencies {
  aiProvider?: AiProvider;
  database?: Database;
  commentaryService?: CommentaryService;
  askService?: AskService;
  requireAuth?: RequestHandler;
}

function getMatchId(req: Request): string {
  const matchId = req.params.matchId;
  return typeof matchId === 'string' ? matchId : '';
}

function handleServiceError(error: unknown, res: Response, next: NextFunction): void {
  if (error instanceof AnalysisServiceError) {
    if (error.code === 'RATE_LIMITED') {
      res.setHeader('Retry-After', String(error.retryAfterSeconds ?? 1));
    }
    sendError(res, error.status, error.code, error.message);
    return;
  }
  next(error);
}

export function createAnalysisRouter(dependencies: AnalysisRouterDependencies = {}): Router {
  const commentaryService =
    dependencies.commentaryService ?? createCommentaryService({ database: dependencies.database });
  const askService =
    dependencies.askService ??
    createAskService({ database: dependencies.database, aiProvider: dependencies.aiProvider });
  const requireAuth =
    dependencies.requireAuth ?? createRequireAuth(createAuthService(dependencies.database));
  const router = Router();

  const listCommentary = batchPublicRead(commentaryService.listCommentary.bind(commentaryService));

  router.get('/:matchId/commentary', async (req, res, next) => {
    const parsed = commentaryListQuerySchema.safeParse(req.query);

    if (!parsed.success) {
      sendError(res, 400, 'INVALID_QUERY', 'Invalid query parameters');
      return;
    }

    try {
      const result = await listCommentary(getMatchId(req), parsed.data);
      res.status(200).json(result);
    } catch (error) {
      handleServiceError(error, res, next);
    }
  });

  router.post('/:matchId/ask', requireAuth, async (req, res, next) => {
    const parsed = askBodySchema.safeParse(req.body);

    if (!parsed.success) {
      sendError(res, 400, 'INVALID_BODY', 'Invalid request body');
      return;
    }

    try {
      const user = getAuthUser(res);
      const result = await askService.ask(getMatchId(req), user, parsed.data.question);
      res.status(200).json(result);
    } catch (error) {
      handleServiceError(error, res, next);
    }
  });

  return router;
}
