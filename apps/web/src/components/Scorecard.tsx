import type { Card, Match } from '../api/types';
import { team } from './MatchView';
import { eyebrow, panel } from './ui';
function Table({
  title,
  columns,
  rows,
}: {
  title: string;
  columns: string[];
  rows: (string | number)[][];
}) {
  return (
    <div className="mt-5">
      <h3 className={eyebrow}>{title}</h3>
      <div
        className="mt-2 overflow-x-auto"
        tabIndex={0}
        role="region"
        aria-label={`${title} table`}
      >
        <table className="w-full text-left text-sm whitespace-nowrap">
          <caption className="sr-only">{title} statistics</caption>
          <thead className="bg-raised text-muted">
            <tr>
              {columns.map((c) => (
                <th key={c} scope="col" className="px-3 py-2">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(([name, ...stats]) => (
              <tr key={name} className="border-b border-line">
                <th scope="row" className="px-3 py-3">
                  {name}
                </th>
                {stats.map((value, i) => (
                  <td key={columns[i + 1]} className="px-3 py-3">
                    {value}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
export function Scorecard({ match, card }: { match: Match; card?: Card }) {
  if (!card?.innings.length)
    return (
      <section className={panel}>
        <h2 className="text-xl font-bold">Innings scorecard</h2>
        <p className="mt-2 text-muted">
          {card
            ? match.source === 'provider'
              ? 'Waiting for the official innings score.'
              : 'Batting and bowling figures appear after the first delivery.'
            : 'Waiting for the scorecard.'}
        </p>
      </section>
    );
  return (
    <div className="space-y-4">
      {card.innings.map((i) => (
        <section key={i.innings} className={panel}>
          <p className={eyebrow}>Innings scorecard</p>
          <div className="mt-2 flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-xl font-bold">
              {i.innings === 1 ? '1st' : '2nd'} innings · {team(match, i.innings)}
            </h2>
            <p>
              <b className="text-2xl text-gold">
                {i.runs}/{i.wickets}
              </b>{' '}
              · {i.overs} ov
            </p>
          </div>
          {match.source === 'provider' && !i.batting.length && !i.bowling.length && (
            <p className="mt-3 text-sm text-muted">
              Innings total from the official provider score. Ball-by-ball batting and bowling
              figures are not available for this innings.
            </p>
          )}
          <Table
            title="Batting"
            columns={['Batter', 'R', 'B', '4s', '6s', 'SR', 'Status']}
            rows={i.batting.map((b) => [
              b.batter,
              b.runs,
              b.ballsFaced,
              b.fours,
              b.sixes,
              b.ballsFaced ? ((100 * b.runs) / b.ballsFaced).toFixed(2) : '—',
              b.dismissed ? (b.dismissalType ?? 'Out') : 'Not out',
            ])}
          />
          <Table
            title="Bowling"
            columns={['Bowler', 'O', 'R', 'W', 'Econ']}
            rows={i.bowling.map((b) => [
              b.bowler,
              b.overs,
              b.runsConceded,
              b.wickets,
              b.legalBalls ? ((6 * b.runsConceded) / b.legalBalls).toFixed(2) : '—',
            ])}
          />
        </section>
      ))}
    </div>
  );
}
