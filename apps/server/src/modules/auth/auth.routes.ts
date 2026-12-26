import { Router, type RequestHandler } from 'express';
import { loginSchema, signupSchema } from './auth.schema.js';
import { AuthServiceError, createAuthService, type AuthService } from './auth.service.js';
import { createRequireAuth, getAuthUser } from './auth.middleware.js';
import {
  createSlidingWindowRateLimiter,
  type SlidingWindowRateLimiter,
} from '../../http/rate-limit.js';
import { sendError } from '../../http/errors.js';

export interface AuthRouterDependencies {
  authService?: AuthService;
  requireAuth?: RequestHandler;
  loginRateLimiter?: SlidingWindowRateLimiter;
  signupRateLimiter?: SlidingWindowRateLimiter;
}

export function createAuthRouter(dependencies: AuthRouterDependencies = {}): Router {
  const authService = dependencies.authService ?? createAuthService();
  const requireAuth = dependencies.requireAuth ?? createRequireAuth(authService);
  const loginRateLimiter =
    dependencies.loginRateLimiter ?? createSlidingWindowRateLimiter({ max: 10, windowMs: 60_000 });
  const signupRateLimiter =
    dependencies.signupRateLimiter ?? createSlidingWindowRateLimiter({ max: 5, windowMs: 60_000 });
  const router = Router();

  router.post('/signup', async (req, res, next) => {
    const parsed = signupSchema.safeParse(req.body);

    if (!parsed.success) {
      sendError(res, 400, 'INVALID_BODY', 'Invalid request body');
      return;
    }

    const key = `${req.ip ?? 'unknown'}:signup:${parsed.data.email}`;
    const ipKey = `${req.ip ?? 'unknown'}:signup-ip`;
    const emailLimit = signupRateLimiter.consume(key);
    const ipLimit = signupRateLimiter.consume(ipKey);
    const signupLimit =
      emailLimit.allowed && ipLimit.allowed ? emailLimit : !ipLimit.allowed ? ipLimit : emailLimit;
    if (!signupLimit.allowed) {
      res.setHeader('Retry-After', String(signupLimit.retryAfterSeconds));
      sendError(res, 429, 'RATE_LIMITED', 'Too many signup attempts');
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

    const key = `${req.ip ?? 'unknown'}:${parsed.data.email}`;
    const loginLimit = loginRateLimiter.consume(key);
    if (!loginLimit.allowed) {
      res.setHeader('Retry-After', String(loginLimit.retryAfterSeconds));
      sendError(res, 429, 'RATE_LIMITED', 'Too many login attempts');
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
