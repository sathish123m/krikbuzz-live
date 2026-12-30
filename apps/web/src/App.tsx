import { useEffect, useState, type FormEvent } from 'react';
import type { LiveDirectory } from '@krikbuzz/shared';
import { api, explain } from './api/client';
import { MatchContext } from './api/match-context';
import { useSession } from './auth/useSession';
import { AuthDialog } from './auth/AuthDialog';
import { ClubCentre } from './ClubCentre';
import { eyebrow, field, panel, primary, secondary } from './components/ui';

function StartClub({
  token,
  created,
}: {
  token: string;
  created: (match: { id: string; title: string }) => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError('');
    try {
      const match = await api<{ id: string; title: string }>('/live/club', {
        token,
        body: {
          battingFirst: data.get('batting'),
          bowlingFirst: data.get('bowling'),
          venue: data.get('venue'),
          overs: Number(data.get('overs')),
        },
      });
      form.reset();
      created(match);
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className={panel}>
      <summary className="min-h-11 cursor-pointer text-lg font-bold">Score a club match</summary>
      <p className="mt-2 text-sm text-muted">
        Start a real local fixture and record each delivery from the field. It appears on this page
        while it is live.
      </p>
      <form onSubmit={submit} className="mt-4 grid gap-3 sm:grid-cols-2">
        <label className="text-sm font-semibold">
          Team batting first
          <input required maxLength={64} className={field} name="batting" />
        </label>
        <label className="text-sm font-semibold">
          Team bowling first
          <input required maxLength={64} className={field} name="bowling" />
        </label>
        <label className="text-sm font-semibold">
          Venue
          <input required maxLength={120} className={field} name="venue" />
        </label>
        <label className="text-sm font-semibold">
          Overs per innings
          <input
            required
            type="number"
            min={1}
            max={50}
            defaultValue={20}
            className={field}
            name="overs"
          />
        </label>
        <button disabled={busy} className={`${primary} sm:col-span-2`}>
          {busy ? 'Starting match…' : 'Start live scoring'}
        </button>
        {error && (
          <p role="alert" className="text-rose-300 sm:col-span-2">
            {error}
          </p>
        )}
      </form>
    </details>
  );
}

export default function App() {
  const auth = useSession();
  const [directory, setDirectory] = useState<LiveDirectory>();
  const [error, setError] = useState('');
  const [selection, select] = useState('');
  const [dialog, setDialog] = useState(false);
  const [revision, refresh] = useState(0);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function read() {
      try {
        const data = await api<LiveDirectory>('/live', { signal: controller.signal });
        if (active) {
          setDirectory(data);
          setError('');
        }
      } catch (e) {
        if (active) setError(explain(e));
      } finally {
        if (active) timer = setTimeout(() => void read(), 15000);
      }
    }

    void read();
    return () => {
      active = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [revision]);

  const demoEntry = directory?.demo;
  const options = [
    ...(directory?.fixtures ?? []),
    ...(directory?.local ?? []),
    ...(demoEntry ? [demoEntry] : []),
  ];
  const selectedEntry = options.find((option) => option.id === selection);
  const demoSelected = demoEntry !== undefined && selectedEntry?.id === demoEntry.id;
  const local =
    selectedEntry && !demoSelected
      ? directory?.local.find((item) => item.id === selectedEntry.id)
      : undefined;
  const external =
    demoSelected || local
      ? undefined
      : (directory?.fixtures.find((item) => item.id === selection) ?? directory?.fixtures[0]);
  const selectValue = selectedEntry?.id ?? external?.id ?? '';

  function created(match: { id: string; title: string }) {
    setDirectory((current) =>
      current
        ? {
            ...current,
            local: [...current.local.filter((item) => item.id !== match.id), match],
          }
        : current,
    );
    select(match.id);
    refresh((value) => value + 1);
  }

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
      <header className="border-b border-line bg-night">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-8">
          <button
            type="button"
            onClick={() => select('')}
            className="flex min-h-11 items-center gap-2.5 font-black tracking-tight"
          >
            <svg aria-hidden="true" viewBox="0 0 40 40" className="size-9 rounded-lg bg-gold">
              <path fill="#0b1919" d="m8 28 5-17h5l-5 17zm8 0 5-17h5l-5 17zm9 0 4-13h4l-4 13z" />
            </svg>
            <span className="text-xl">
              Krikbuzz <span className="text-gold">Live</span>
            </span>
          </button>
          {options.length > 0 && (
            <label className="flex min-w-0 items-center gap-2 text-sm text-muted">
              <span>Match</span>
              <select
                aria-label="Select match"
                className="min-h-11 max-w-full rounded-lg border border-line bg-night px-3 py-2 text-base text-cream"
                value={selectValue}
                onChange={(event) => select(event.target.value)}
              >
                <option value="">Live centre</option>
                {directory?.fixtures.length ? (
                  <optgroup label="Live score feed">
                    {directory.fixtures.map((fixture) => (
                      <option key={fixture.id} value={fixture.id}>
                        {fixture.title}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                {directory?.local.length ? (
                  <optgroup label="Club matches">
                    {directory.local.map((match) => (
                      <option key={match.id} value={match.id}>
                        {match.title}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                {demoEntry ? (
                  <optgroup label="Demo simulation (not real cricket)">
                    <option value={demoEntry.id}>{demoEntry.title}</option>
                  </optgroup>
                ) : null}
              </select>
            </label>
          )}
          {demoEntry && !demoSelected && (
            <button
              type="button"
              className="min-h-11 rounded-lg border border-gold/50 px-3 py-2 text-sm font-semibold text-gold"
              onClick={() => select(demoEntry.id)}
            >
              Demo match
            </button>
          )}
          <div className="ml-auto flex items-center gap-2">
            {auth.session && (
              <span className="max-w-32 truncate text-sm" title={auth.session.user.name}>
                {auth.session.user.name}
                {auth.session.user.role === 'admin' && (
                  <span className="ml-2 rounded border border-gold/40 px-1.5 py-0.5 text-xs text-gold">
                    Admin
                  </span>
                )}
              </span>
            )}
            <button
              id="auth-action"
              className={secondary}
              disabled={auth.restoring}
              onClick={() => (auth.session ? auth.save(null) : setDialog(true))}
            >
              {auth.restoring
                ? 'Restoring…'
                : auth.session
                  ? 'Sign out'
                  : 'Sign in / Create account'}
            </button>
          </div>
        </div>
      </header>

      {local ? (
        <MatchContext.Provider value={local.id}>
          <ClubCentre
            key={local.id}
            auth={auth}
            signin={() => setDialog(true)}
            onMatchFinished={() => refresh((value) => value + 1)}
          />
        </MatchContext.Provider>
      ) : demoSelected && demoEntry ? (
        <MatchContext.Provider value={demoEntry.id}>
          <ClubCentre
            key={demoEntry.id}
            auth={auth}
            signin={() => setDialog(true)}
            demo
            onMatchFinished={() => refresh((value) => value + 1)}
          />
        </MatchContext.Provider>
      ) : external ? (
        <MatchContext.Provider value={external.id}>
          <ClubCentre
            key={external.id}
            auth={auth}
            signin={() => setDialog(true)}
            providerFixture={external}
          />
        </MatchContext.Provider>
      ) : (
        <main id="content" tabIndex={-1} className="mx-auto grid max-w-4xl gap-4 px-4 py-7 sm:px-8">
          <div>
            <p className={`${eyebrow} flex items-center gap-2`}>
              <span className="h-0.5 w-6 bg-gold" /> Cricket / Live centre
            </p>
            <h1 className="mt-2 text-3xl font-black tracking-tight sm:text-5xl">
              Live match centre
            </h1>
            <p className="mt-2 text-sm text-muted">
              Real international, league and club matches. Scores refresh automatically.
            </p>
          </div>
          {auth.notice && (
            <div className={`${panel} flex flex-wrap items-center justify-between gap-3`}>
              <span>Session restore: {auth.notice}</span>
              <button disabled={auth.restoring} className={secondary} onClick={auth.retry}>
                Retry session
              </button>
            </div>
          )}
          {error && (
            <p
              className={`${panel} flex flex-wrap items-center justify-between gap-3`}
              role="alert"
            >
              <span>Live directory unavailable: {error}</span>
              <button className={secondary} onClick={() => refresh((n) => n + 1)}>
                Retry
              </button>
            </p>
          )}
          {!directory && !error && (
            <p role="status" className={panel}>
              Checking live fixtures…
            </p>
          )}
          {directory?.feed === 'waiting' && (
            <p role="status" className={panel}>
              Connecting to the live score feed…
            </p>
          )}
          {directory?.feed === 'unconfigured' && (
            <section className={panel}>
              <h2 className="font-bold">External score feed not connected</h2>
              <p className="mt-2 text-sm text-muted">
                The live cricket score feed is not configured on this server yet. Signed-in admins
                can still score a real club match below.
              </p>
            </section>
          )}
          {directory?.feed === 'unavailable' && (
            <p role="status" className={panel}>
              The live score feed is temporarily unavailable.{' '}
              {external
                ? 'Showing the last confirmed score below while retrying automatically.'
                : 'Retrying automatically.'}
            </p>
          )}
          {directory?.feed === 'current' && !external && (
            <section className={panel}>
              <h2 className="font-bold">No live matches right now</h2>
              <p className="mt-2 text-sm text-muted">
                The connected feed has no match in play at the moment. This page checks
                automatically, and club matches appear here while they are live.
              </p>
            </section>
          )}
          {directory?.checkedAt && (
            <small className="text-muted">
              Feed: Cricbuzz public live scores · Last confirmed{' '}
              {new Date(directory.checkedAt).toLocaleString()} · Refreshes automatically
            </small>
          )}
          {directory && directory.local.length > 0 && !local && (
            <section className={panel}>
              <p className={eyebrow}>Local scoring</p>
              <h2 className="mt-1 text-xl font-bold">Live club matches</h2>
              <div className="mt-3 flex flex-wrap gap-2">
                {directory.local.map((match) => (
                  <button key={match.id} className={secondary} onClick={() => select(match.id)}>
                    Open {match.title}
                  </button>
                ))}
              </div>
            </section>
          )}
          {demoEntry && (
            <section className={`${panel} border-dashed border-gold/50`}>
              <p className={eyebrow}>Demo simulation</p>
              <h2 className="mt-1 text-xl font-bold">Demo match — simulated, not live</h2>
              <p className="mt-2 text-sm text-muted">
                A clearly labelled simulated match that loops automatically for product evaluation.
                It is separate from real fixtures and never appears as a live match. Chat,
                predictions, Ask, commentary, scorecard and realtime updates all work on it using
                simulated deliveries.
              </p>
              <div className="mt-3">
                <button className={secondary} onClick={() => select(demoEntry.id)}>
                  Open {demoEntry.title}
                </button>
              </div>
            </section>
          )}
          {auth.session?.user.role === 'admin' && (
            <StartClub token={auth.session.token} created={created} />
          )}
        </main>
      )}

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
