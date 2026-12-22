import { Router, type RequestHandler } from 'express';
import { sendError } from '../../http/errors.js';
import { loginSchema, signupSchema } from './auth.schema.js';
import { AuthServiceError, createAuthService, type AuthService } from './auth.service.js';
import { createRequireAuth, getAuthUser } from './auth.middleware.js';

export interface AuthRouterDependencies {
  authService?: AuthService;
  requireAuth?: RequestHandler;
}

export function createAuthRouter(dependencies: AuthRouterDependencies = {}): Router {
  const authService = dependencies.authService ?? createAuthService();
  const requireAuth = dependencies.requireAuth ?? createRequireAuth(authService);
  const router = Router();

  router.post('/signup', async (req, res, next) => {
    const parsed = signupSchema.safeParse(req.body);

    if (!parsed.success) {
      sendError(res, 400, 'INVALID_BODY', 'Invalid request body');
      return;
    }

    try {
      const result = await authService.signup(parsed.data);
      res.status(201).json(result);
    } catch (error) {
      if (error instanceof AuthServiceError) {
        sendError(res, error.status, error.code, error.message);
        return;
      }
      next(error);
    }
  });

  router.post('/login', async (req, res, next) => {
    const parsed = loginSchema.safeParse(req.body);

    if (!parsed.success) {
      sendError(res, 400, 'INVALID_BODY', 'Invalid request body');
      return;
    }

    try {
      const result = await authService.login(parsed.data);
      res.status(200).json(result);
    } catch (error) {
      if (error instanceof AuthServiceError) {
        sendError(res, error.status, error.code, error.message);
        return;
      }
      next(error);
    }
  });

  router.get('/me', requireAuth, (_req, res) => {
    res.status(200).json({ user: getAuthUser(res) });
  });

  return router;
}
