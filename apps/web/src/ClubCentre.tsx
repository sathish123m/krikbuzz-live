import { useCallback, useEffect, useState } from 'react';
import type { LiveFixture } from '@krikbuzz/shared';
import { AdminOps } from './components/AdminOps';
import { FanZone } from './components/FanZone';
import { useSession } from './auth/useSession';
import { AskPanel } from './components/AskPanel';
import { CommentaryFeed } from './components/CommentaryFeed';
import { MatchView } from './components/MatchView';
import { Nav, currentTab } from './components/Navigation';
import { Scorecard } from './components/Scorecard';
import { eyebrow, panel, secondary, Skeleton } from './components/ui';
import { useMatchRealtime } from './realtime/useMatchRealtime';

export function ClubCentre({
  auth,
  signin,
  onMatchFinished,
  providerFixture,
  demo,
}: {
  auth: ReturnType<typeof useSession>;
  signin: () => void;
  onMatchFinished?: () => void;
  providerFixture?: LiveFixture;
  demo?: boolean;
}) {
  const [tab, setTab] = useState(currentTab);
  const live = useMatchRealtime();
  const { snapshot, card, entries, balls } = live;
  const isDemo = demo || snapshot?.match.isDemo === true;
  const isProvider = providerFixture !== undefined || snapshot?.match.source === 'provider';
  const competition = snapshot?.match.competition || providerFixture?.competition || 'Match centre';
  const statusLabel =
    providerFixture?.status || snapshot?.match.statusLabel || snapshot?.match.status || 'live';

  useEffect(() => {
    const change = () => {
      const next = currentTab();
      if (location.hash !== `#${next}`) history.replaceState(null, '', `#${next}`);
      setTab(next);
      window.scrollTo(0, 0);
    };
    change();
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);

  const logout = useCallback(() => auth.save(null), [auth.save]);

  return (
    <>
      <div className="mx-auto hidden max-w-6xl px-4 pt-4 sm:px-8 lg:block">
        <Nav tab={tab} admin={!isProvider && auth.session?.user.role === 'admin'} />
      </div>
      <main
        id="content"
        tabIndex={-1}
        className="mx-auto min-h-[75vh] max-w-6xl px-4 pt-7 pb-[calc(6rem+env(safe-area-inset-bottom))] sm:px-8 sm:pt-10"
      >
        <div className="mb-6">
          <p className={`${eyebrow} flex items-center gap-2`}>
            <span className="h-0.5 w-6 bg-gold" /> Cricket / {competition}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <h1 className="text-3xl font-black tracking-tight sm:text-5xl">
              {snapshot?.match.title ?? providerFixture?.title ?? 'Match centre'}
            </h1>
            <span
              role="status"
              className="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-xs text-muted"
            >
              <span
                className={`size-1.5 rounded-full ${
                  live.connection === 'Connected'
                    ? 'bg-mint'
                    : live.connection === 'Offline'
                      ? 'bg-muted'
                      : 'bg-gold'
                }`}
              />
              {live.connection}
            </span>
          </div>
          {isDemo && (
            <div
              role="note"
              className="mt-3 rounded-xl border border-gold/60 bg-gold/10 p-3 text-sm text-gold"
            >
              <span className="font-bold uppercase tracking-wider">Demo simulation</span>
              <span className="mx-2" aria-hidden="true">
                ·
              </span>
              Simulated match, not real cricket. It runs in an automatic loop; chat, predictions,
              Ask, commentary, scorecard and realtime updates use simulated deliveries.
            </div>
          )}
          {isProvider && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
              <span className="rounded-full border border-gold/50 px-2.5 py-1 font-bold uppercase tracking-wider text-gold">
                {statusLabel}
              </span>
              <span className="rounded-full border border-line px-2.5 py-1 text-muted">
                Cricbuzz live score feed · read-only
              </span>
            </div>
          )}
          {snapshot && (
            <p className="mt-2 text-sm text-muted">
              {snapshot.match.venue || providerFixture?.venue || 'Venue to be confirmed'}{' '}
              <span aria-hidden="true"> / </span> {snapshot.match.oversPerInnings} overs per innings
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
                  providerFixture={providerFixture}
                  balls={balls}
                  ask={() => {
                    location.hash = 'ask';
                    if (!auth.session && !auth.restoring) signin();
                  }}
                />
              )}
              {tab === 'scorecard' && <Scorecard card={card} match={snapshot.match} />}
              {tab === 'commentary' && (
                <CommentaryFeed entries={entries} providerFixture={providerFixture} />
              )}
              {tab === 'fan' && (
                <FanZone
                  chat={live.chat}
                  snapshot={snapshot}
                  balls={balls}
                  session={auth.session}
                  signin={signin}
                  logout={logout}
                  refreshMatch={live.refreshSnapshot}
                />
              )}
              {tab === 'admin' &&
                (isProvider ? (
                  <section className={panel}>
                    <h2 className="text-xl font-bold">Official live match</h2>
                    <p className="my-3 text-muted">
                      Score and deliveries for this fixture come from the live score feed. Local
                      ball entry and manual finish are disabled for provider matches.
                    </p>
                  </section>
                ) : auth.session?.user.role === 'admin' ? (
                  isDemo ? (
                    <div className="mx-auto grid max-w-3xl gap-4">
                      <section className={panel}>
                        <h2 className="text-xl font-bold">Demo simulation controls</h2>
                        <p className="my-3 text-muted">
                          Deliveries for this match are generated automatically and the match
                          restarts in a new cycle when complete. Normal admin score and finish
                          actions below remain available for evaluation and are visible to all
                          viewers.
                        </p>
                      </section>
                      <AdminOps
                        key={auth.session.user.id}
                        session={auth.session}
                        logout={logout}
                        snapshot={snapshot}
                        refreshMatch={live.refreshSnapshot}
                        onFinished={onMatchFinished}
                      />
                    </div>
                  ) : (
                    <AdminOps
                      key={auth.session.user.id}
                      session={auth.session}
                      logout={logout}
                      snapshot={snapshot}
                      refreshMatch={live.refreshSnapshot}
                      onFinished={onMatchFinished}
                    />
                  )
                ) : auth.restoring ? (
                  <Skeleton />
                ) : (
                  <section className={panel}>
                    <h2 className="text-xl font-bold">Admins only</h2>
                    <p className="my-3 text-muted">
                      {isDemo
                        ? 'The demo match is driven by the autoplay simulation. Sign in with an admin account to manage it.'
                        : 'Sign in with an admin account to manage this match.'}
                    </p>
                    <button className={secondary} onClick={signin}>
                      Sign in
                    </button>
                  </section>
                ))}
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
      <Nav mobile tab={tab} admin={!isProvider && auth.session?.user.role === 'admin'} />
    </>
  );
}
