import { useState, type FormEvent } from 'react';
import type { Ball, Session, Snapshot } from '../api/types';
import { useMatchAction } from '../api/useMatchAction';
import { eyebrow, field, panel, primary, secondary } from './ui';

interface Props {
  session: Session;
  logout: () => void;
  refreshMatch: () => void;
  onFinished?: () => void;
  snapshot: Snapshot;
}
function NumberField({
  name,
  label,
  min,
  max,
  initial,
}: {
  name: string;
  label: string;
  min: number;
  max: number;
  initial: number;
}) {
  return (
    <label className="min-w-0 text-sm font-semibold">
      {label}
      <input
        className={field}
        name={name}
        type="number"
        step={1}
        required
        min={min}
        max={max}
        defaultValue={initial}
      />
    </label>
  );
}
function TextField({ name, label, max }: { name: string; label: string; max: number }) {
  return (
    <label className="min-w-0 text-sm font-semibold">
      {label}
      <input className={field} name={name} required pattern=".*\S.*" maxLength={max} />
    </label>
  );
}
function ManualBall({ session, logout, refreshMatch, snapshot }: Props) {
  const action = useMatchAction(session.token, logout);
  const [wicket, setWicket] = useState(false);
  const [legal, setLegal] = useState(true);
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '').trim();
    const num = (name: string) => Number(text(name));
    const body = {
      cycle: num('cycle'),
      innings: num('innings'),
      over: num('over'),
      ballInOver: num('ballInOver'),
      batter: text('batter'),
      bowler: text('bowler'),
      runsOffBat: num('runsOffBat'),
      extraRuns: num('extraRuns'),
      isLegal: legal,
      isWicket: wicket,
      ...(wicket && {
        dismissedBatter: text('dismissedBatter'),
        dismissalType: text('dismissalType'),
      }),
    };
    void action.post<{ ball: Ball }>('balls', body, ({ ball }) => {
      refreshMatch();
      return `Recorded ${ball.over}.${ball.ballInOver} · ${ball.bowler} to ${ball.batter}${ball.isWicket ? ' · Wicket' : ''}.`;
    });
  }
  return (
    <details className={panel}>
      <summary className="min-h-11 cursor-pointer text-xl font-bold">Manual ball entry</summary>
      <p className="mb-4 text-sm text-muted">
        Record the delivery observed on the field. Over index starts at zero.
      </p>
      <form onSubmit={submit}>
        <fieldset
          disabled={action.busy || snapshot.match.status === 'completed'}
          className="grid min-w-0 grid-cols-2 gap-3"
        >
          <NumberField name="cycle" label="Cycle" min={1} max={1000} initial={snapshot.cycle} />
          <NumberField
            name="innings"
            label="Innings"
            min={1}
            max={2}
            initial={snapshot.match.currentInnings}
          />
          <NumberField
            name="over"
            label="Over index"
            min={0}
            max={snapshot.match.oversPerInnings - 1}
            initial={0}
          />
          <NumberField name="ballInOver" label="Ball in over" min={1} max={6} initial={1} />
          <TextField name="batter" label="Batter" max={80} />
          <TextField name="bowler" label="Bowler" max={80} />
          <NumberField name="runsOffBat" label="Runs off bat" min={0} max={6} initial={0} />
          <NumberField name="extraRuns" label="Extras" min={legal ? 0 : 1} max={5} initial={0} />
          <label className="flex min-h-11 items-center gap-2">
            <input type="checkbox" checked={legal} onChange={(e) => setLegal(e.target.checked)} />
            Legal delivery
          </label>
          <label className="flex min-h-11 items-center gap-2">
            <input type="checkbox" checked={wicket} onChange={(e) => setWicket(e.target.checked)} />
            Wicket
          </label>
          {!legal && (
            <p className="col-span-2 text-sm text-muted">
              An illegal delivery requires at least one extra.
            </p>
          )}
          {wicket && (
            <>
              <TextField name="dismissedBatter" label="Dismissed batter" max={80} />
              <TextField name="dismissalType" label="Dismissal type" max={32} />
            </>
          )}
          <button className={`${primary} col-span-2`}>
            {action.busy ? 'Recording…' : 'Record delivery'}
          </button>
        </fieldset>
      </form>
      <p className="mt-3 text-mint" role="status">
        {action.notice}
      </p>
    </details>
  );
}
export function AdminOps(props: Props) {
  const action = useMatchAction(props.session.token, props.logout);
  const completed = props.snapshot.match.status === 'completed';
  return (
    <div className="mx-auto grid max-w-3xl gap-4">
      <div>
        <p className={eyebrow}>Broadcast controls</p>
        <h2 className="mt-1 text-2xl font-bold">Admin operations</h2>
        <p className="mt-3 rounded-lg border border-gold/50 p-3 text-gold">
          Actions are live and visible to all viewers.
        </p>
      </div>
      <section className={panel}>
        <h2 className="text-xl font-bold">Match status</h2>
        {completed ? (
          <p className="mt-2 text-sm text-muted">
            This match is completed and no longer accepts deliveries.
          </p>
        ) : (
          <>
            <p className="mt-2 text-sm text-muted">
              Finish the match when play is over to close scoring and remove it from the live list.
            </p>
            <button
              className={`${secondary} mt-4`}
              disabled={action.busy}
              onClick={() => {
                if (!window.confirm('Finish this match and close scoring?')) return;
                void action.post('finish', {}, () => {
                  props.refreshMatch();
                  props.onFinished?.();
                  return 'Match completed.';
                });
              }}
            >
              {action.busy ? 'Finishing…' : 'Finish match'}
            </button>
          </>
        )}
        <p role="status" className="mt-3 text-mint">
          {action.notice}
        </p>
      </section>
      <ManualBall {...props} />
    </div>
  );
}
