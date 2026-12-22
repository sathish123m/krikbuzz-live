import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { sendError } from '../../http/errors.js';
import {
  createAuthService,
  type AuthService,
  type AuthUser,
  type UserRole,
} from './auth.service.js';

declare global {
  namespace Express {
    interface Locals {
      user?: AuthUser;
    }
  }
}

export function getAuthUser(res: Response): AuthUser {
  const user = res.locals.user;
  if (!user) {
    throw new Error('Authenticated user is not available');
  }
  return user;
}

function extractBearerToken(header: string | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  const match = /^Bearer\s+(\S+)$/.exec(header);
  return match?.[1];
}

function sendUnauthorized(res: Response): void {
  sendError(res, 401, 'UNAUTHORIZED', 'Unauthorized');
}

export function createRequireAuth(authService: AuthService = createAuthService()): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = extractBearerToken(req.get('authorization'));

    if (!token) {
      sendUnauthorized(res);
      return;
    }

    let userId: string;

    try {
      userId = authService.verifyToken(token);
    } catch {
      sendUnauthorized(res);
      return;
    }

    let user: AuthUser | undefined;

    try {
      user = await authService.getPublicUserById(userId);
    } catch (error) {
      next(error);
      return;
    }

    if (!user) {
      sendUnauthorized(res);
      return;
    }

    res.locals.user = user;
    next();
  };
}

export function requireRole(...roles: UserRole[]): RequestHandler {
  const allowedRoles = new Set(roles);

  return (_req: Request, res: Response, next: NextFunction) => {
    const user = res.locals.user;

    if (!user) {
      sendUnauthorized(res);
      return;
    }

    if (!allowedRoles.has(user.role)) {
      sendError(res, 403, 'FORBIDDEN', 'Forbidden');
      return;
    }

    next();
  };
}
