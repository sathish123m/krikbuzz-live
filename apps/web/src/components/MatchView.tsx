import type { Ball, Card, Commentary, Match, Snapshot } from '../api/types';
import type { LiveFixture } from '@krikbuzz/shared';
import { CommentaryFeed } from './CommentaryFeed';
import { eyebrow, panel, primary } from './ui';

export const team = (match: Match, innings: number) =>
  innings === 1 ? match.homeTeam : match.awayTeam;
function GroundArt() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 300 220"
      className="pointer-events-none absolute -right-10 bottom-8 w-1/2 max-w-80 -rotate-12 text-mint opacity-[0.14]"
    >
      <g fill="none" stroke="currentColor">
        <ellipse cx="150" cy="110" rx="145" ry="100" />
        <ellipse cx="150" cy="110" rx="132" ry="90" />
        <ellipse cx="150" cy="110" rx="120" ry="80" />
        <ellipse cx="150" cy="110" rx="108" ry="70" strokeDasharray="3 4" />
        <rect x="136" y="73" width="28" height="74" />
        <path d="M131 80h38m-38 60h38M22 62l12 8m25-38 9 10m40-26 4 12m42-17v13m44-7-5 12m41 2-8 11m44 15-12 8M17 157l14-6m33 40 8-11m41 26 3-12m66 12-3-12m46-2-7-10m43-14-12-8" />
      </g>
    </svg>
  );
}
function ScoreHero({ snapshot, card }: { snapshot: Snapshot; card?: Card }) {
  const { match, score, cycle } = snapshot;
  const first = card?.innings.find((i) => i.innings === 1);
  const target = match.currentInnings === 2 && first ? first.runs + 1 : null;
  const remaining = Math.max(0, match.oversPerInnings * 6 - score.legalBalls);
  return (
    <section className="relative isolate overflow-hidden rounded-2xl border border-[#3a6055] bg-linear-to-br from-[#25473c] via-[#18372f] to-[#102729] p-5 sm:p-8">
      <GroundArt />
      <div className="relative">
        <div className="flex items-center justify-between gap-3">
          <span className={eyebrow}>Scoreboard</span>
          <span className="flex items-center gap-2 rounded-full bg-night/70 px-3 py-1 text-xs font-bold uppercase tracking-widest">
            {match.status === 'live' && (
              <i className="size-2 rounded-full bg-rose-400 motion-safe:animate-pulse" />
            )}
            {match.status}
          </span>
        </div>
        <h2 className="mt-7 text-2xl font-bold">
          {team(match, score.innings)}{' '}
          <span className="ml-1 text-xs font-medium uppercase tracking-wider text-mint">
            Batting
          </span>
        </h2>
        <div
          aria-live="polite"
          aria-atomic="true"
          className="mt-1 flex flex-wrap items-baseline gap-x-4"
        >
          <strong className="text-7xl leading-tight font-black tracking-tighter text-gold sm:text-8xl">
            {score.runs}
            <span className="font-light">/</span>
            {score.wickets}
          </strong>
          <span className="font-semibold">
            {score.overs} / {match.oversPerInnings} <small>ov</small>
          </span>
        </div>
        <dl className="mt-6 grid grid-cols-3 gap-3 border-t border-white/15 pt-4">
          {[
            ['Run rate', score.runRate.toFixed(2)],
            ['Innings', score.innings],
            ['Cycle', cycle],
          ].map(([label, value]) => (
            <div key={label}>
              <dt className={eyebrow}>{label}</dt>
              <dd className="mt-1 text-xl font-semibold">{value}</dd>
            </div>
          ))}
        </dl>
        {target !== null && (
          <p className="mt-4 rounded-lg bg-night/60 p-3 text-sm">
            <b>Target {target}</b> · {score.runs >= target ? 'Target reached · ' : ''}
            {Math.max(0, target - score.runs)} runs needed · {remaining} balls remaining
          </p>
        )}
      </div>
    </section>
  );
}
function RecentBalls({ balls, provider }: { balls: Ball[]; provider: boolean }) {
  return (
    <section className={panel}>
      <p className={eyebrow}>Delivery tracker</p>
      <h2 className="mt-1 text-xl font-bold">Recent balls</h2>
      {balls.length ? (
        <ol className="mt-4 flex flex-wrap gap-2">
          {balls.slice(-8).map((b) => {
            const label = b.isWicket ? 'W' : b.runsOffBat === 0 ? '•' : b.runsOffBat;
            const color = b.isWicket
              ? 'bg-rose-950 text-rose-200'
              : b.runsOffBat === 4 || b.runsOffBat === 6
                ? 'bg-emerald-900 text-emerald-200'
                : 'bg-raised text-cream';
            return (
              <li key={b.seq} className="text-center">
                <span
                  className={`flex min-h-9 min-w-9 items-center justify-center rounded-full px-2 text-sm font-bold ${color}`}
                  aria-label={`Over ${b.over}.${b.ballInOver}, ${b.runsOffBat} runs off the bat, ${b.extraRuns} extras${b.isWicket ? ', wicket' : ''}`}
                >
                  {label}
                  {b.extraRuns > 0 && (
                    <small className="ml-0.5 text-[0.65rem]">+{b.extraRuns}</small>
                  )}
                </span>
                <small className="text-muted">
                  {b.over}.{b.ballInOver}
                </small>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="mt-4 text-sm text-muted">
          {provider
            ? 'Ball-by-ball deliveries are not available from the provider feed for this match.'
            : 'No deliveries yet. The first ball starts the tracker.'}
        </p>
      )}
    </section>
  );
}
export function MatchView({
  snapshot,
  card,
  balls,
  entries,
  providerFixture,
  ask,
}: {
  snapshot: Snapshot;
  card?: Card;
  balls: Ball[];
  entries: Commentary[];
  providerFixture?: LiveFixture;
  ask: () => void;
}) {
  return (
    <div className="grid items-start gap-4 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
      <div className="grid gap-4">
        <ScoreHero snapshot={snapshot} card={card} />
        <RecentBalls balls={balls} provider={snapshot.match.source === 'provider'} />
      </div>
      <div className="grid gap-4">
        <CommentaryFeed entries={entries} providerFixture={providerFixture} preview />
        <section className={`${panel} bg-linear-to-br from-panel to-raised`}>
          <p className={eyebrow}>Match intelligence</p>
          <h2 className="mt-2 text-2xl font-bold">Ask the match</h2>
          <p className="my-3 text-sm leading-relaxed text-muted">
            Who's leading with the bat? Get an answer from the live scorecard.
          </p>
          <button className={primary} onClick={ask}>
            Ask a question ↗
          </button>
        </section>
      </div>
    </div>
  );
}
