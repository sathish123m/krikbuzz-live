import { useMatchId } from '../api/match-context';
import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, explain } from '../api/client';
import type { Ball, Leader, Prediction, Session, Snapshot } from '../api/types';
import type { useChatHistory } from '../realtime/useChatHistory';
import { ChatPanel } from './ChatPanel';
import { PredictionPanel, Leaders, type Listing } from './PredictionPanel';

const sections = ['Chat', 'Predict', 'Leaders'] as const;
type Section = (typeof sections)[number];
interface Props {
  chat: ReturnType<typeof useChatHistory>;
  snapshot: Snapshot;
  balls: Ball[];
  session: Session | null;
  signin: () => void;
  logout: () => void;
  refreshMatch: () => void;
}
function emptyList<T>(): Listing<T> {
  return { items: [], loading: true, error: '' };
}
function FanContent({
  section,
  chat,
  snapshot,
  balls,
  session,
  signin,
  logout,
  refreshMatch,
}: Props & { section: Section }) {
  const matchId = useMatchId();
  const [mine, setMine] = useState(emptyList<Prediction>);
  const [leaders, setLeaders] = useState(emptyList<Leader>);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((n) => n + 1), []);
  const lastSeq = balls.at(-1)?.seq ?? 0;
  const [settledSeq, setSettledSeq] = useState(lastSeq);
  useEffect(() => {
    const timer = setTimeout(() => setSettledSeq(lastSeq), 500);
    return () => clearTimeout(timer);
  }, [lastSeq]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLeaders((current) => ({ ...current, loading: true, error: '' }));
    void api<{ leaderboard: Leader[] }>(
      `/matches/${encodeURIComponent(matchId)}/leaderboard?limit=50`,
      { signal },
    )
      .then((result) => {
        if (!signal.aborted) setLeaders({ items: result.leaderboard, loading: false, error: '' });
      })
      .catch((e) => {
        if (!signal.aborted)
          setLeaders((current) => ({ ...current, loading: false, error: explain(e) }));
      });
    if (session) {
      setMine((current) => ({ ...current, loading: true, error: '' }));
      void api<{ predictions: Prediction[] }>(
        `/matches/${encodeURIComponent(matchId)}/predictions/me`,
        {
          signal,
          token: session.token,
        },
      )
        .then((result) => {
          if (!signal.aborted) setMine({ items: result.predictions, loading: false, error: '' });
        })
        .catch((e) => {
          if (signal.aborted) return;
          if (e instanceof ApiError && e.status === 401) logout();
          else setMine((current) => ({ ...current, loading: false, error: explain(e) }));
        });
    }
    return () => controller.abort();
  }, [section, session, logout, snapshot.cycle, settledSeq, revision, matchId]);
  if (section === 'Leaders')
    return <Leaders data={leaders} userId={session?.user.id} retry={refresh} />;
  if (section === 'Predict')
    return (
      <PredictionPanel
        {...{ snapshot, balls, session, signin, logout, refreshMatch, refresh }}
        data={mine}
      />
    );
  return <ChatPanel {...{ chat, session, signin, logout }} />;
}
export function FanZone(props: Props) {
  const [section, setSection] = useState<Section>('Chat');
  return (
    <div className="mx-auto max-w-3xl">
      <h2 className="mb-3 text-2xl font-bold">Fan Zone</h2>
      <div
        role="tablist"
        aria-label="Fan Zone"
        className="mb-4 grid grid-cols-3 rounded-xl border border-line bg-panel p-1"
      >
        {sections.map((name, i) => (
          <button
            role="tab"
            id={`fan-${name}`}
            aria-selected={section === name}
            aria-controls="fan-content"
            tabIndex={section === name ? 0 : -1}
            key={name}
            className={`min-h-11 rounded-lg font-semibold ${section === name ? 'bg-raised text-gold' : 'text-muted'}`}
            onClick={() => setSection(name)}
            onKeyDown={(e) => {
              const indices: Record<string, number> = {
                ArrowRight: (i + 1) % 3,
                ArrowLeft: (i + 2) % 3,
                Home: 0,
                End: 2,
              };
              const next = sections[indices[e.key] ?? -1];
              if (!next) return;
              e.preventDefault();
              setSection(next);
              document.getElementById(`fan-${next}`)?.focus();
            }}
          >
            {name}
          </button>
        ))}
      </div>
      <div id="fan-content" role="tabpanel" aria-labelledby={`fan-${section}`}>
        <FanContent key={props.session?.user.id ?? 'guest'} section={section} {...props} />
      </div>
    </div>
  );
}
