import { useEffect, useState } from 'react';
import { useSession } from './auth/useSession';
import { AuthDialog } from './auth/AuthDialog';
import { AskPanel } from './components/AskPanel';
import { CommentaryFeed } from './components/CommentaryFeed';
import { MatchView } from './components/MatchView';
import { Header, Nav, currentTab } from './components/Navigation';
import { Scorecard } from './components/Scorecard';
import { eyebrow, panel, secondary, Skeleton } from './components/ui';
import { useMatchRealtime } from './realtime/useMatchRealtime';
export default function App() {
  const [tab, setTab] = useState(currentTab);
  const [dialog, setDialog] = useState(false);
  const auth = useSession();
  const live = useMatchRealtime();
  const { snapshot, card, entries, balls } = live;
  useEffect(() => {
    const change = () => {
      setTab(currentTab());
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  const logout = () => auth.save(null);
  const signin = () => setDialog(true);
  return (
    <>
      <a
        href="#content"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById('content')?.focus();
        }}
        className="sr-only focus:not-sr-only"
      >
        Skip to content
      </a>
      <Header
        tab={tab}
        connection={live.connection}
        restoring={auth.restoring}
        user={auth.session?.user}
        auth={auth.session ? logout : signin}
      />
      <main
        id="content"
        tabIndex={-1}
        className="mx-auto min-h-[75vh] max-w-6xl px-4 pt-7 pb-[calc(6rem+env(safe-area-inset-bottom))] sm:px-8 sm:pt-10"
      >
        <div className="mb-6">
          <p className={`${eyebrow} flex items-center gap-2`}>
            <span className="h-0.5 w-6 bg-gold" /> Cricket / Match centre
          </p>
          <h1 className="mt-2 text-3xl font-black tracking-tight sm:text-5xl">
            {snapshot?.match.title ?? 'Match centre'}
          </h1>
          {snapshot && (
            <p className="mt-2 text-sm text-muted">
              {snapshot.match.venue} <span aria-hidden="true"> / </span>{' '}
              {snapshot.match.oversPerInnings} overs per innings
            </p>
          )}
        </div>
        {auth.notice && (
          <div className={`${panel} mb-4`}>
            Session restore: {auth.notice}{' '}
            <button disabled={auth.restoring} className={secondary} onClick={auth.retry}>
              Retry session
            </button>
          </div>
        )}
        {live.problem && (
          <section
            role="alert"
            className={`${panel} mb-4 flex flex-wrap items-center justify-between gap-3`}
          >
            <div>
              <h2 className="font-bold">Match update unavailable</h2>
              <p className="text-sm text-muted">{live.problem}</p>
            </div>
            <button className={secondary} onClick={live.retry}>
              Retry
            </button>
          </section>
        )}
        {live.loading ? (
          <Skeleton />
        ) : (
          snapshot && (
            <>
              {tab === 'match' && (
                <MatchView
                  snapshot={snapshot}
                  card={card}
                  entries={entries}
                  balls={balls}
                  ask={() => {
                    location.hash = 'ask';
                    if (!auth.session && !auth.restoring) signin();
                  }}
                />
              )}
              {tab === 'scorecard' && <Scorecard card={card} match={snapshot.match} />}
              {tab === 'commentary' && <CommentaryFeed entries={entries} />}
            </>
          )
        )}
        <div hidden={tab !== 'ask' || live.loading || !snapshot}>
          <AskPanel
            key={auth.session?.token ? 'user-' + auth.session.user.id : 'guest'}
            session={auth.session}
            restoring={auth.restoring}
            signin={signin}
            logout={logout}
          />
        </div>
      </main>
      <Nav mobile tab={tab} />
      {dialog && (
        <AuthDialog
          close={() => setDialog(false)}
          success={(value) => {
            auth.save(value);
            setDialog(false);
          }}
        />
      )}
    </>
  );
}
