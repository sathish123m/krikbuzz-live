import { useMatchId } from '../api/match-context';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, explain } from './client';

const messages: Record<string, string> = {
  MESSAGE_REJECTED: 'Message blocked by moderation. Please rephrase.',
  PREDICTION_LOCKED: 'That over has already started. Check the next open over.',
  PREDICTION_EXISTS: 'You already predicted this over.',
  PREDICTION_CLOSED: 'Predictions are closed for this match.',
  INVALID_PREDICTION: 'That prediction window is no longer available.',
  MATCH_COMPLETED: 'The match is already completed.',
};
// One mutation at a time per form. An unmounted form cannot update the next session.
export function useMatchAction(token: string | undefined, logout: () => void) {
  const matchId = useMatchId();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), [token, matchId]);
  async function post<T>(
    path: string,
    body: object,
    success: (value: T) => string,
    onError?: (error: ApiError) => void,
  ) {
    if (active.current || !token) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setNotice('');
    try {
      const result = await api<T>(`/matches/${encodeURIComponent(matchId)}/${path}`, {
        token,
        body,
        signal: controller.signal,
      });
      if (!controller.signal.aborted) setNotice(success(result));
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ApiError) {
        if (e.status === 401) {
          logout();
          return;
        }
        onError?.(e);
        setNotice(e.status === 403 ? 'Admin access required' : (messages[e.code] ?? explain(e)));
      } else setNotice(explain(e));
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return { busy, notice, setNotice, post };
}
