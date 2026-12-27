import { useMatchId } from '../api/match-context';
import { useEffect, useRef, useState } from 'react';
import { useChatHistory } from './useChatHistory';
import { api, explain } from '../api/client';
import type { Ball, Card, Commentary, Frame, Snapshot } from '../api/types';

export type Connection = 'Connected' | 'Reconnecting…' | 'Offline';

export function useMatchRealtime() {
  const matchId = useMatchId();
  const path = `/matches/${encodeURIComponent(matchId)}`;
  const chat = useChatHistory();
  const { refresh: refreshChat, merge: mergeChat } = chat;
  const refreshSnapshot = useRef<() => void>(() => {});
  const [attempt, setAttempt] = useState(0);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [card, setCard] = useState<Card>();
  const [balls, setBalls] = useState<Ball[]>([]);
  const [entries, setEntries] = useState<Commentary[]>([]);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState('');
  const [connection, setConnection] = useState<Connection>('Reconnecting…');
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const deliveries = new Map<number, Ball>();
    const lines = new Map<number, Commentary>();
    let socket: WebSocket | undefined;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let paint = 0,
      cursor = 0,
      retries = 0;
    let busy = false,
      pending = false,
      fullPending = false,
      stopped = false;
    setLoading(true);
    setProblem('');
    setConnection(navigator.onLine ? 'Reconnecting…' : 'Offline');

    function paintFeeds() {
      if (paint) return;
      paint = requestAnimationFrame(() => {
        paint = 0;
        setBalls([...deliveries.values()].sort((a, b) => a.seq - b.seq));
        setEntries([...lines.values()].sort((a, b) => b.seq - a.seq));
      });
    }
    function mergeLine(line: Commentary) {
      if (lines.get(line.seq)?.provenance.source === 'ai' && line.provenance.source !== 'ai')
        return;
      lines.set(line.seq, line);
    }
    async function loadFeeds() {
      async function loadPages<T extends { seq: number }>(
        readPage: (afterSeq: number) => Promise<T[]>,
        merge: (item: T) => void,
      ) {
        let afterSeq = 0;
        while (!signal.aborted) {
          const page = await readPage(afterSeq);
          if (signal.aborted) return;
          page.forEach(merge);
          paintFeeds();
          const last = page.at(-1);
          if (page.length < 200 || !last || last.seq <= afterSeq) return;
          afterSeq = last.seq;
        }
      }
      await Promise.all([
        loadPages(
          async (after) =>
            (await api<{ balls: Ball[] }>(`${path}/balls?limit=200&afterSeq=${after}`, { signal }))
              .balls,
          (ball) => deliveries.set(ball.seq, ball),
        ),
        loadPages(
          async (after) =>
            (
              await api<{ entries: Commentary[] }>(
                `${path}/commentary?limit=200&afterSeq=${after}`,
                { signal },
              )
            ).entries,
          mergeLine,
        ),
      ]);
    }
    // Serialize snapshots; a ready frame promotes a queued score refresh to a full catch-up.
    async function refresh() {
      if (busy || signal.aborted) return;
      busy = true;
      const full = fullPending;
      pending = fullPending = false;
      const [match, scorecard, history] = await Promise.allSettled([
        api<Snapshot>(path, { signal }),
        api<Card>(`${path}/scorecard`, { signal }),
        full ? loadFeeds() : undefined,
      ]);
      if (signal.aborted) return;
      if (match.status === 'fulfilled') setSnapshot(match.value);
      if (scorecard.status === 'fulfilled') setCard(scorecard.value);
      const failure = [match, scorecard, history].find((result) => result.status === 'rejected');
      if (failure?.status === 'rejected') setProblem(explain(failure.reason));
      else if (full) setProblem('');
      setLoading(false);
      busy = false;
      if (pending) schedule(fullPending);
    }
    function schedule(full: boolean, delay = 200) {
      pending = true;
      fullPending ||= full;
      if (!busy && debounce === undefined)
        debounce = setTimeout(() => {
          debounce = undefined;
          void refresh();
        }, delay);
    }
    function connect() {
      if (signal.aborted || stopped) return;
      if (!navigator.onLine) {
        setConnection('Offline');
        return;
      }
      const url = new URL('/ws', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      url.search = new URLSearchParams({ matchId, afterSeq: String(cursor) }).toString();
      socket = new WebSocket(url);
      socket.onopen = () => {
        heartbeat = setInterval(() => {
          if (socket?.readyState === WebSocket.OPEN) socket.send('{"type":"ping"}');
        }, 30_000);
      };
      socket.onmessage = (event) => {
        let frame: Frame;
        try {
          frame = JSON.parse(event.data) as Frame;
        } catch {
          return;
        }
        if (frame.type === 'ready') {
          retries = 0;
          setConnection('Connected');
          void refreshChat();
          schedule(true, 0);
        } else if (frame.type === 'ball') {
          if (frame.ball.seq > cursor + 1) {
            socket?.close();
            return;
          }
          cursor = Math.max(cursor, frame.ball.seq);
          deliveries.set(frame.ball.seq, frame.ball);
          paintFeeds();
          schedule(false);
        } else if (frame.type === 'chat') {
          mergeChat([frame.message]);
        } else if (frame.type === 'commentary') {
          mergeLine(frame.commentary);
          paintFeeds();
        } else if (frame.type === 'error' && frame.code === 'MATCH_NOT_FOUND') {
          stopped = true;
          setConnection('Offline');
          socket?.close();
        }
      };
      socket.onclose = () => {
        clearInterval(heartbeat);
        if (signal.aborted || stopped) return;
        setConnection(navigator.onLine ? 'Reconnecting…' : 'Offline');
        reconnect = setTimeout(
          connect,
          Math.min(10000, 1000 * 2 ** retries++) + Math.random() * 240,
        );
      };
    }
    function offline() {
      setConnection('Offline');
      socket?.close();
    }
    function online() {
      if (!stopped && (!socket || socket.readyState === WebSocket.CLOSED)) {
        clearTimeout(reconnect);
        setConnection('Reconnecting…');
        connect();
      }
    }
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    fullPending = true;
    refreshSnapshot.current = () => schedule(true, 0);
    void refresh();
    const start = setTimeout(connect, 0);
    return () => {
      controller.abort();
      clearTimeout(start);
      clearInterval(heartbeat);
      clearTimeout(reconnect);
      clearTimeout(debounce);
      cancelAnimationFrame(paint);
      if (socket) {
        socket.onopen = null;
        socket.onclose = null;
        socket.onmessage = null;
        socket.close();
      }
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
    };
  }, [attempt, refreshChat, mergeChat, path, matchId]);
  return {
    snapshot,
    card: card?.cycle === snapshot?.cycle ? card : undefined,
    balls: balls.filter((ball) => ball.cycle === snapshot?.cycle),
    entries: entries.filter((line) => line.cycle === snapshot?.cycle),
    loading,
    problem,
    connection,
    chat,
    refreshSnapshot: () => refreshSnapshot.current(),
    retry: () => setAttempt((n) => n + 1),
  };
}
