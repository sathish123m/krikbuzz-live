import { useState } from 'react';
import type { Ball, Bucket, Leader, Prediction, Session, Snapshot } from '../api/types';
import { useMatchAction } from '../api/useMatchAction';
import { eyebrow, panel, primary, secondary } from './ui';

export interface Listing<T> {
  items: T[];
  loading: boolean;
  error: string;
}
function ListingStatus({
  data,
  retry,
  empty,
}: {
  data: Listing<unknown>;
  retry: () => void;
  empty: string;
}) {
  if (data.error)
    return (
      <div role="alert" className="mt-3">
        {data.error}{' '}
        <button className={secondary} onClick={retry}>
          Retry
        </button>
      </div>
    );
  if (data.loading && !data.items.length)
    return (
      <p role="status" className="mt-4 text-muted">
        Loading…
      </p>
    );
  return !data.items.length ? <p className="mt-4 text-muted">{empty}</p> : null;
}
export function Leaders({
  data,
  userId,
  retry,
}: {
  data: Listing<Leader>;
  userId?: string;
  retry: () => void;
}) {
  return (
    <section className={panel}>
      <p className={eyebrow}>Fan standings</p>
      <h2 className="mt-1 text-2xl font-bold">Leaderboard</h2>
      <ListingStatus
        data={data}
        retry={retry}
        empty="No predictions yet. Be the first on the board."
      />
      <ol className="mt-4 divide-y divide-line">
        {data.items.map((row) => (
          <li
            key={row.userId}
            className={`flex items-center gap-3 rounded px-2 py-3 ${row.userId === userId ? 'bg-raised' : ''}`}
          >
            <span className={`min-w-8 font-mono ${row.rank <= 3 ? 'text-gold' : 'text-muted'}`}>
              #{row.rank}
            </span>
            <div className="min-w-0 flex-1">
              <b>{row.name}</b>
              {row.userId === userId && <small className="ml-2 text-mint">You</small>}
              <p className="text-xs text-muted">
                {row.correct}/{row.predictions} correct
              </p>
            </div>
            <b>{row.points} pts</b>
          </li>
        ))}
      </ol>
    </section>
  );
}
const choices: ReadonlyArray<[Bucket, string]> = [
  ['0-5', 'Low'],
  ['6-10', 'Steady'],
  ['11+', 'Big'],
];
export function PredictionPanel({
  snapshot,
  balls,
  session,
  signin,
  logout,
  data,
  refresh,
  refreshMatch,
}: {
  snapshot: Snapshot;
  balls: Ball[];
  session: Session | null;
  signin: () => void;
  logout: () => void;
  data: Listing<Prediction>;
  refresh: () => void;
  refreshMatch: () => void;
}) {
  const { currentInnings, oversPerInnings, status, source } = snapshot.match;
  const over =
    source === 'provider'
      ? Math.floor(snapshot.score.legalBalls / 6) + (snapshot.score.legalBalls % 6 ? 1 : 0)
      : balls.reduce(
          (next, b) =>
            b.innings === currentInnings && b.cycle === snapshot.cycle
              ? Math.max(next, b.over + 1)
              : next,
          0,
        );
  const windowId = `${snapshot.cycle}:${currentInnings}:${over}`;
  const [selection, setSelection] = useState<{ windowId: string; bucket: Bucket }>();
  const selected = selection?.windowId === windowId ? selection.bucket : undefined;
  const action = useMatchAction(session?.token, logout);
  const open =
    status === 'live' && over < oversPerInnings && (source === 'club' || balls.length > 0);
  return (
    <div className="grid gap-4">
      <section className={panel}>
        <p className={eyebrow}>Over forecast</p>
        <h2 className="mt-1 text-2xl font-bold">Make your prediction</h2>
        <p className="mt-2 text-muted">Predict the runs conceded in the next over.</p>
        {!open && (
          <p className="mt-4 text-gold">
            {source === 'provider' && balls.length === 0
              ? 'Predictions are unavailable until provider delivery detail is available.'
              : 'No open over in the current innings.'}
          </p>
        )}
        {!session ? (
          <button className={`${primary} mt-4`} onClick={signin}>
            Sign in to predict
          </button>
        ) : (
          open && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!selected) return;
                void action.post<{ prediction: Prediction }>(
                  'predictions',
                  { innings: currentInnings, over, bucket: selected },
                  ({ prediction }) => {
                    refresh();
                    return `Prediction recorded for over ${prediction.over + 1}.`;
                  },
                  (error) => {
                    if (error.status === 409 || error.code === 'INVALID_PREDICTION') {
                      refresh();
                      refreshMatch();
                    }
                  },
                );
              }}
            >
              <fieldset disabled={action.busy} className="mt-4">
                <legend className="text-sm font-semibold">
                  Innings {currentInnings} · Over {over + 1}
                </legend>
                <div className="my-3 grid grid-cols-3 gap-2">
                  {choices.map(([bucket, name]) => (
                    <label
                      key={bucket}
                      className={`cursor-pointer rounded-lg border p-2 text-center focus-within:outline-2 focus-within:outline-gold ${selected === bucket ? 'border-gold bg-raised' : 'border-line'}`}
                    >
                      <input
                        className="accent-amber-300"
                        type="radio"
                        name="bucket"
                        checked={selected === bucket}
                        onChange={() => setSelection({ windowId, bucket })}
                      />{' '}
                      <b>{name}</b>
                      <span className="block text-sm">{bucket.replace('-', '–')}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <button className={primary} disabled={!selected || action.busy}>
                {action.busy ? 'Submitting…' : 'Submit prediction'}
              </button>
            </form>
          )
        )}
        <p role="status" className="mt-2 text-mint">
          {action.notice}
        </p>
      </section>
      {session && (
        <section className={panel}>
          <p className={eyebrow}>Cycle {snapshot.cycle}</p>
          <h2 className="mt-1 text-xl font-bold">Your predictions</h2>
          <ListingStatus data={data} retry={refresh} empty="No predictions this cycle." />
          {!!data.items.length && (
            <>
              <p className="my-3 text-gold">
                {data.items.reduce((sum, p) => sum + (p.points ?? 0), 0)} points ·{' '}
                {data.items.filter((p) => p.points === 10).length} correct
              </p>
              <ul className="divide-y divide-line">
                {data.items.map((p) => (
                  <li key={p.id} className="flex flex-wrap justify-between gap-2 py-3 text-sm">
                    <span>
                      Innings {p.innings} · Over {p.over + 1} · {p.bucket} runs
                    </span>
                    <b>
                      {p.points === null
                        ? 'Pending'
                        : p.points === 10
                          ? '+10 · Correct'
                          : '0 · Missed'}
                    </b>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}
    </div>
  );
}
