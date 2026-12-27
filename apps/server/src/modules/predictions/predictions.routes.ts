import { batchPublicRead } from '../../http/public-read.js';
import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import type { Database } from '../../db/client.js';
import { sendError } from '../../http/errors.js';
import { createAuthService } from '../auth/auth.service.js';
import { createRequireAuth, getAuthUser } from '../auth/auth.middleware.js';
import {
  createPredictionBodySchema,
  leaderboardQuerySchema,
  myPredictionsQuerySchema,
} from './predictions.schema.js';
import {
  PredictionsServiceError,
  createPredictionsService,
  type PredictionsService,
} from './predictions.service.js';

export interface PredictionsRouterDependencies {
  database?: Database;
  predictionsService?: PredictionsService;
  requireAuth?: RequestHandler;
}

function handleServiceError(error: unknown, res: Response, next: NextFunction): void {
  if (error instanceof PredictionsServiceError) {
    sendError(res, error.status, error.code, error.message);
    return;
  }
  next(error);
}

function getMatchId(req: Request): string {
  const matchId = req.params.matchId;
  return typeof matchId === 'string' ? matchId : '';
}

export function createPredictionsRouter(dependencies: PredictionsRouterDependencies = {}): Router {
  const predictionsService =
    dependencies.predictionsService ?? createPredictionsService(dependencies.database);
  const requireAuth =
    dependencies.requireAuth ?? createRequireAuth(createAuthService(dependencies.database));
  const router = Router();

  router.post('/:matchId/predictions', requireAuth, async (req, res, next) => {
    const parsed = createPredictionBodySchema.safeParse(req.body);

    if (!parsed.success) {
      sendError(res, 400, 'INVALID_BODY', 'Invalid request body');
      return;
    }

    try {
      const user = getAuthUser(res);
      const prediction = await predictionsService.createPrediction(
        getMatchId(req),
        user.id,
        parsed.data,
      );
      res.status(201).json({ prediction });
    } catch (error) {
      handleServiceError(error, res, next);
    }
  });

  const getLeaderboard = batchPublicRead(
    predictionsService.getLeaderboard.bind(predictionsService),
  );

  router.get('/:matchId/predictions/me', requireAuth, async (req, res, next) => {
    const parsed = myPredictionsQuerySchema.safeParse(req.query);

    if (!parsed.success) {
      sendError(res, 400, 'INVALID_QUERY', 'Invalid query parameters');
      return;
    }

    try {
      const user = getAuthUser(res);
      const result = await predictionsService.getMyPredictions(
        getMatchId(req),
        user.id,
        parsed.data,
      );
      res.status(200).json(result);
    } catch (error) {
      handleServiceError(error, res, next);
    }
  });

  router.get('/:matchId/leaderboard', async (req, res, next) => {
    const parsed = leaderboardQuerySchema.safeParse(req.query);

    if (!parsed.success) {
      sendError(res, 400, 'INVALID_QUERY', 'Invalid query parameters');
      return;
    }

    try {
      const result = await getLeaderboard(getMatchId(req), parsed.data);
      res.status(200).json(result);
    } catch (error) {
      handleServiceError(error, res, next);
    }
  });

  return router;
}
