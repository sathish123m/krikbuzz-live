import { batchPublicRead } from '../../http/public-read.js';
import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import type { Database } from '../../db/client.js';
import { env } from '../../env.js';
import { sendError } from '../../http/errors.js';
import { createRealtimeHub, type RealtimeHub } from '../../realtime/hub.js';
import { createAuthService } from '../auth/auth.service.js';
import { createRequireAuth, requireRole } from '../auth/auth.middleware.js';
import {
  createSettlementService,
  type SettlementService,
} from '../predictions/settlement.service.js';
import { createCommentaryService, type CommentaryService } from '../analysis/commentary.service.js';
import { simulateBodySchema } from '../simulation/simulation.schema.js';
import {
  SimulationServiceError,
  createSimulationService,
  type SimulationService,
} from '../simulation/simulation.service.js';
import { ballsListQuerySchema, ingestBallSchema, matchReadQuerySchema } from './matches.schema.js';
import {
  MatchesServiceError,
  createMatchesService,
  type MatchesService,
} from './matches.service.js';

export interface MatchesRouterDependencies {
  commentaryService?: CommentaryService;
  database?: Database;
  matchesService?: MatchesService;
  requireAuth?: RequestHandler;
  realtimeHub?: RealtimeHub;
  settlementService?: SettlementService;
  simulationService?: SimulationService;
}

function handleServiceError(error: unknown, res: Response, next: NextFunction): void {
  if (error instanceof MatchesServiceError || error instanceof SimulationServiceError) {
    sendError(res, error.status, error.code, error.message);
    return;
  }
  next(error);
}

function getMatchId(req: Request): string {
  const matchId = req.params.matchId;
  return typeof matchId === 'string' ? matchId : '';
}

export function createMatchesRouter(dependencies: MatchesRouterDependencies = {}): Router {
  const matchesService = dependencies.matchesService ?? createMatchesService(dependencies.database);
  const realtimeHub = dependencies.realtimeHub ?? createRealtimeHub();
  const commentaryService =
    dependencies.commentaryService ??
    createCommentaryService({ database: dependencies.database, realtimeHub });
  const settlementService =
    dependencies.settlementService ?? createSettlementService(dependencies.database);
  const simulationService =
    dependencies.simulationService ??
    createSimulationService({
      database: dependencies.database,
      matchesService,
      realtimeHub,
      settlementService,
      commentaryService,
    });
  const requireAuth =
    dependencies.requireAuth ?? createRequireAuth(createAuthService(dependencies.database));
  const router = Router();

  const getMatch = batchPublicRead(matchesService.getMatch.bind(matchesService));
  const getScorecard = batchPublicRead(matchesService.getScorecard.bind(matchesService));
  const listBalls = batchPublicRead(matchesService.listBalls.bind(matchesService));

  router.get('/:matchId', async (req, res, next) => {
    const parsed = matchReadQuerySchema.safeParse(req.query);

    if (!parsed.success) {
      sendError(res, 400, 'INVALID_QUERY', 'Invalid query parameters');
      return;
    }

    try {
      const result = await getMatch(getMatchId(req), parsed.data);
      res.status(200).json(result);
    } catch (error) {
      handleServiceError(error, res, next);
    }
  });

  router.get('/:matchId/scorecard', async (req, res, next) => {
    const parsed = matchReadQuerySchema.safeParse(req.query);

    if (!parsed.success) {
      sendError(res, 400, 'INVALID_QUERY', 'Invalid query parameters');
      return;
    }

    try {
      const result = await getScorecard(getMatchId(req), parsed.data);
      res.status(200).json(result);
    } catch (error) {
      handleServiceError(error, res, next);
    }
  });

  router.get('/:matchId/balls', async (req, res, next) => {
    const parsed = ballsListQuerySchema.safeParse(req.query);

    if (!parsed.success) {
      sendError(res, 400, 'INVALID_QUERY', 'Invalid query parameters');
      return;
    }

    try {
      const result = await listBalls(getMatchId(req), parsed.data);
      res.status(200).json({ balls: result });
    } catch (error) {
      handleServiceError(error, res, next);
    }
  });

  router.post('/:matchId/balls', requireAuth, requireRole('admin'), async (req, res, next) => {
    const parsed = ingestBallSchema.safeParse(req.body);

    if (!parsed.success) {
      sendError(res, 400, 'INVALID_BODY', 'Invalid request body');
      return;
    }

    try {
      const matchId = getMatchId(req);
      const ball = await matchesService.ingestBall(matchId, parsed.data);
      await settlementService.settleCompletedOvers(matchId);
      realtimeHub.publishBall(matchId, ball);
      try {
        commentaryService.onBallCommitted(matchId, ball);
      } catch {
        // Commentary must never break ball ingestion.
      }
      res.status(201).json({ ball });
    } catch (error) {
      handleServiceError(error, res, next);
    }
  });

  router.post('/:matchId/finish', requireAuth, requireRole('admin'), async (req, res, next) => {
    try {
      const matchId = getMatchId(req);
      const result = await matchesService.completeMatch(matchId);
      await settlementService.settleCompletedOvers(matchId);
      res.status(200).json(result);
    } catch (error) {
      handleServiceError(error, res, next);
    }
  });

  router.post(
    '/:matchId/simulate',
    (_req, res, next) => {
      if (env.NODE_ENV !== 'test') {
        sendError(res, 404, 'NOT_FOUND', 'Not found');
        return;
      }
      next();
    },
    requireAuth,
    requireRole('admin'),
    async (req, res, next) => {
      const rawBody: unknown = req.body === undefined ? {} : req.body;
      const parsed = simulateBodySchema.safeParse(rawBody);

      if (!parsed.success) {
        sendError(res, 400, 'INVALID_BODY', 'Invalid request body');
        return;
      }

      try {
        const result = await simulationService.simulateMatch(getMatchId(req), parsed.data.count);
        res.status(200).json(result);
      } catch (error) {
        handleServiceError(error, res, next);
      }
    },
  );

  return router;
}
