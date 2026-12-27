import { batchPublicRead } from '../../http/public-read.js';
import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { z } from 'zod';
import type { AiProvider } from '../../ai/ai.provider.js';
import type { Database } from '../../db/client.js';
import { sendError } from '../../http/errors.js';
import type { RealtimeHub } from '../../realtime/hub.js';
import { createAuthService } from '../auth/auth.service.js';
import { createRequireAuth, getAuthUser } from '../auth/auth.middleware.js';
import { ChatServiceError, createChatService, type ChatService } from './chat.service.js';

export interface ChatRouterDependencies {
  aiProvider?: AiProvider;
  database?: Database;
  chatService?: ChatService;
  realtimeHub?: RealtimeHub;
  requireAuth?: RequestHandler;
}

function strictIntegerQuery(min: number, max: number) {
  return z
    .string()
    .regex(/^\d+$/, 'Must be an integer')
    .transform((value) => Number(value))
    .pipe(z.number().int().min(min).max(max));
}

const createChatMessageBodySchema = z.strictObject({
  text: z.string().trim().min(1).max(500),
});

const chatMessagesQuerySchema = z.strictObject({
  limit: strictIntegerQuery(1, 100).default(50),
});

function getMatchId(req: Request): string {
  const matchId = req.params.matchId;
  return typeof matchId === 'string' ? matchId : '';
}

function handleServiceError(error: unknown, res: Response, next: NextFunction): void {
  if (error instanceof ChatServiceError) {
    if (error.code === 'RATE_LIMITED') {
      res.setHeader('Retry-After', String(error.retryAfterSeconds ?? 1));
    }
    sendError(res, error.status, error.code, error.message);
    return;
  }
  next(error);
}

export function createChatRouter(dependencies: ChatRouterDependencies = {}): Router {
  const chatService =
    dependencies.chatService ??
    createChatService({
      aiProvider: dependencies.aiProvider,
      database: dependencies.database,
      realtimeHub: dependencies.realtimeHub,
    });
  const requireAuth =
    dependencies.requireAuth ?? createRequireAuth(createAuthService(dependencies.database));
  const router = Router();

  router.post('/:matchId/chat/messages', requireAuth, async (req, res, next) => {
    const parsed = createChatMessageBodySchema.safeParse(req.body);

    if (!parsed.success) {
      sendError(res, 400, 'INVALID_BODY', 'Invalid request body');
      return;
    }

    try {
      const user = getAuthUser(res);
      const result = await chatService.createMessage(getMatchId(req), user, parsed.data.text);
      res.status(201).json(result);
    } catch (error) {
      handleServiceError(error, res, next);
    }
  });

  const listMessages = batchPublicRead(chatService.listMessages.bind(chatService));

  router.get('/:matchId/chat/messages', async (req, res, next) => {
    const parsed = chatMessagesQuerySchema.safeParse(req.query);

    if (!parsed.success) {
      sendError(res, 400, 'INVALID_QUERY', 'Invalid query parameters');
      return;
    }

    try {
      const messages = await listMessages(getMatchId(req), parsed.data.limit);
      res.status(200).json({ messages });
    } catch (error) {
      handleServiceError(error, res, next);
    }
  });

  return router;
}
