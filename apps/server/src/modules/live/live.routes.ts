import { randomUUID } from 'node:crypto';
import { and, eq, ne } from 'drizzle-orm';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { db, type Database } from '../../db/client.js';
import { matches } from '../../db/schema.js';
import type { AiProvider } from '../../ai/ai.provider.js';
import { sendError } from '../../http/errors.js';
import { LEGACY_FIXTURE_ID } from '../../legacy-fixtures.js';
import { createAuthService } from '../auth/auth.service.js';
import { createRequireAuth, requireRole } from '../auth/auth.middleware.js';
import { emptyLiveAiDiagnostics, type LiveFeed } from './live-feed.js';

export interface LiveRouterDependencies {
  aiProvider?: AiProvider;
  database?: Database;
  liveFeed?: LiveFeed;
  requireAuth?: RequestHandler;
}

const clubMatchSchema = z.strictObject({
  battingFirst: z.string().trim().min(1).max(64),
  bowlingFirst: z.string().trim().min(1).max(64),
  venue: z.string().trim().min(1).max(120),
  overs: z.number().int().min(1).max(50),
});

export function createLiveRouter(dependencies: LiveRouterDependencies = {}): Router {
  const database = dependencies.database ?? db;
  const requireAuth = dependencies.requireAuth ?? createRequireAuth(createAuthService(database));
  const router = Router();

  router.get('/', async (_req, res, next) => {
    try {
      const local = await database
        .select({ id: matches.id, title: matches.title })
        .from(matches)
        .where(
          and(
            eq(matches.status, 'live'),
            eq(matches.source, 'club'),
            eq(matches.isDemo, false),
            ne(matches.id, LEGACY_FIXTURE_ID),
          ),
        )
        .orderBy(matches.id);
      const [demo] = await database
        .select({ id: matches.id, title: matches.title })
        .from(matches)
        .where(eq(matches.isDemo, true))
        .orderBy(matches.id)
        .limit(1);
      const feed = dependencies.liveFeed?.snapshot() ?? {
        feed: 'unconfigured' as const,
        checkedAt: null,
        fixtures: [],
        ai: emptyLiveAiDiagnostics(dependencies.aiProvider),
      };
      res.status(200).json({ ...feed, local, ...(demo ? { demo } : {}) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/club', requireAuth, requireRole('admin'), async (req, res, next) => {
    const parsed = clubMatchSchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(res, 400, 'INVALID_BODY', 'Invalid match details');
      return;
    }

    const { battingFirst, bowlingFirst, venue, overs } = parsed.data;
    const title = `${battingFirst} vs ${bowlingFirst}`;
    if (battingFirst.toLowerCase() === bowlingFirst.toLowerCase() || title.length > 120) {
      sendError(res, 400, 'INVALID_BODY', 'Invalid match details');
      return;
    }

    try {
      const [match] = await database
        .insert(matches)
        .values({
          id: randomUUID(),
          title,
          homeTeam: battingFirst,
          awayTeam: bowlingFirst,
          venue,
          oversPerInnings: overs,
          status: 'live',
        })
        .returning({ id: matches.id, title: matches.title });
      res.status(201).json(match);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
