import { desc, eq } from 'drizzle-orm';
import { createAiProvider, type AiProvider } from '../../ai/ai.provider.js';
import { db, type Database } from '../../db/client.js';
import { chatMessages, matches, users } from '../../db/schema.js';
import { env } from '../../env.js';
import { createPostgresRateLimiter } from '../../http/postgres-rate-limit.js';
import type { SlidingWindowRateLimiter } from '../../http/rate-limit.js';
import type { RealtimeHub } from '../../realtime/hub.js';
import type { AuthUser } from '../auth/auth.service.js';
import { createModerationService, type ModerationService } from './moderation.js';

export type ChatErrorCode = 'MATCH_NOT_FOUND' | 'RATE_LIMITED' | 'MESSAGE_REJECTED';

export class ChatServiceError extends Error {
  readonly status: number;
  readonly code: ChatErrorCode;
  readonly retryAfterSeconds?: number;

  constructor(status: number, code: ChatErrorCode, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'ChatServiceError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface ChatMessageDto {
  id: string;
  matchId: string;
  userId: string;
  name: string;
  text: string;
  createdAt: string;
}

export interface ChatModerationDto {
  decision: 'allowed';
  source: 'ai' | 'fallback';
  model: string | null;
}

export interface CreateChatMessageResult {
  message: ChatMessageDto;
  moderation: ChatModerationDto;
}

export interface ChatService {
  createMessage(matchId: string, user: AuthUser, text: string): Promise<CreateChatMessageResult>;
  listMessages(matchId: string, limit: number): Promise<ChatMessageDto[]>;
}

export interface ChatServiceOptions {
  aiProvider?: AiProvider;
  database?: Database;
  moderationService?: ModerationService;
  rateLimiter?: SlidingWindowRateLimiter;
  realtimeHub?: RealtimeHub;
}

const DEFAULT_RATE_LIMIT_MAX = 5;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 10_000;

export function createChatService(options: ChatServiceOptions = {}): ChatService {
  const database = options.database ?? db;
  const moderationService =
    options.moderationService ??
    createModerationService(
      options.aiProvider ??
        createAiProvider({
          apiKey: env.AI_API_KEY,
          baseUrl: env.AI_BASE_URL,
          model: env.AI_MODEL,
          timeoutMs: env.AI_TIMEOUT_MS,
        }),
    );
  const rateLimiter =
    options.rateLimiter ??
    createPostgresRateLimiter(
      'chat',
      {
        max: DEFAULT_RATE_LIMIT_MAX,
        windowMs: DEFAULT_RATE_LIMIT_WINDOW_MS,
      },
      database,
    );
  const realtimeHub = options.realtimeHub;

  async function ensureMatchExists(matchId: string): Promise<void> {
    const [match] = await database
      .select({ id: matches.id })
      .from(matches)
      .where(eq(matches.id, matchId))
      .limit(1);

    if (!match) {
      throw new ChatServiceError(404, 'MATCH_NOT_FOUND', 'Match not found');
    }
  }

  return {
    async createMessage(
      matchId: string,
      user: AuthUser,
      text: string,
    ): Promise<CreateChatMessageResult> {
      await ensureMatchExists(matchId);

      const rateLimit = await rateLimiter.consume(user.id);
      if (!rateLimit.allowed) {
        throw new ChatServiceError(
          429,
          'RATE_LIMITED',
          'Too many messages',
          rateLimit.retryAfterSeconds,
        );
      }

      const moderation = await moderationService.moderate(text);
      if (!moderation.allowed) {
        throw new ChatServiceError(422, 'MESSAGE_REJECTED', 'Message rejected by moderation');
      }

      const [row] = await database
        .insert(chatMessages)
        .values({ matchId, userId: user.id, text })
        .returning({
          id: chatMessages.id,
          matchId: chatMessages.matchId,
          userId: chatMessages.userId,
          text: chatMessages.text,
          createdAt: chatMessages.createdAt,
        });

      if (!row) {
        throw new Error('Failed to create chat message');
      }

      const message: ChatMessageDto = {
        id: row.id,
        matchId: row.matchId,
        userId: row.userId,
        name: user.name,
        text: row.text,
        createdAt: row.createdAt.toISOString(),
      };

      realtimeHub?.publishChat(matchId, message);

      return {
        message,
        moderation: {
          decision: 'allowed',
          source: moderation.provenance.source === 'ai' ? 'ai' : 'fallback',
          model: moderation.provenance.source === 'ai' ? moderation.provenance.model : null,
        },
      };
    },

    async listMessages(matchId: string, limit: number): Promise<ChatMessageDto[]> {
      await ensureMatchExists(matchId);

      const rows = await database
        .select({
          id: chatMessages.id,
          matchId: chatMessages.matchId,
          userId: chatMessages.userId,
          name: users.name,
          text: chatMessages.text,
          createdAt: chatMessages.createdAt,
        })
        .from(chatMessages)
        .innerJoin(users, eq(users.id, chatMessages.userId))
        .where(eq(chatMessages.matchId, matchId))
        .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
        .limit(limit);

      return rows.reverse().map((row) => ({
        id: row.id,
        matchId: row.matchId,
        userId: row.userId,
        name: row.name,
        text: row.text,
        createdAt: row.createdAt.toISOString(),
      }));
    },
  };
}
