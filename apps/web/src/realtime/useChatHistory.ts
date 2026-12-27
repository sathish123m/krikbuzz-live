import { useMatchId } from '../api/match-context';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, explain } from '../api/client';
import type { ChatMessage } from '../api/types';

export function useChatHistory() {
  const matchId = useMatchId();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const merge = useCallback((incoming: ChatMessage[]) => {
    setMessages((previous) => {
      const byId = new Map(previous.map((m) => [m.id, m]));
      for (const m of incoming) byId.set(m.id, m);
      return [...byId.values()]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
        .slice(-100);
    });
  }, []);
  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError('');
    try {
      const result = await api<{ messages: ChatMessage[] }>(
        `/matches/${encodeURIComponent(matchId)}/chat/messages?limit=50`,
        { signal: controller.signal },
      );
      if (!controller.signal.aborted) merge(result.messages);
    } catch (e) {
      if (!controller.signal.aborted) setError(explain(e));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [merge, matchId]);
  useEffect(() => {
    setMessages([]);
    void refresh();
    return () => request.current?.abort();
  }, [refresh]);
  return { messages, loading, error, merge, refresh };
}
