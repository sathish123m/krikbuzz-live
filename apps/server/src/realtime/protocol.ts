import type { BallDto } from '../modules/matches/matches.service.js';
import type { ChatMessageDto } from '../modules/chat/chat.service.js';
import type { CommentaryDto } from '../modules/analysis/commentary.service.js';

export interface RealtimeQuery {
  matchId: string;
  afterSeq: number;
}

export type RealtimeQueryResult = { ok: true; value: RealtimeQuery } | { ok: false };

export type ServerFrame =
  | { type: 'ball'; ball: BallDto }
  | { type: 'chat'; message: ChatMessageDto }
  | { type: 'commentary'; commentary: CommentaryDto }
  | { type: 'ready'; matchId: string; lastSeq: number }
  | { type: 'pong' }
  | { type: 'error'; code: 'INVALID_QUERY' | 'MATCH_NOT_FOUND'; message: string };

const MAX_SEQ = 2147483647;

export function parseRealtimeQuery(searchParams: URLSearchParams): RealtimeQueryResult {
  let matchId: string | undefined;
  let afterSeqRaw: string | undefined;

  for (const [key, value] of searchParams) {
    if (key === 'matchId') {
      if (matchId !== undefined) {
        return { ok: false };
      }
      matchId = value;
    } else if (key === 'afterSeq') {
      if (afterSeqRaw !== undefined) {
        return { ok: false };
      }
      afterSeqRaw = value;
    } else {
      return { ok: false };
    }
  }

  if (matchId === undefined || matchId.trim().length === 0) {
    return { ok: false };
  }

  let afterSeq = 0;

  if (afterSeqRaw !== undefined) {
    if (!/^\d+$/.test(afterSeqRaw)) {
      return { ok: false };
    }
    const parsed = Number(afterSeqRaw);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_SEQ) {
      return { ok: false };
    }
    afterSeq = parsed;
  }

  return { ok: true, value: { matchId, afterSeq } };
}
