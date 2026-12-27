import type { Commentary } from '../api/types';
import type { LiveFixture } from '@krikbuzz/shared';
import { panel, eyebrow, Source } from './ui';
export function CommentaryFeed({
  entries,
  preview = false,
  providerFixture,
}: {
  entries: Commentary[];
  preview?: boolean;
  providerFixture?: LiveFixture;
}) {
  return (
    <section className={panel}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className={eyebrow}>From the middle</p>
          <h2 className="mt-1 text-xl font-bold">
            {preview ? 'Latest commentary' : 'Ball-by-ball commentary'}
          </h2>
        </div>
        {preview && (
          <a
            className="inline-flex min-h-11 items-center text-sm font-bold text-gold"
            href="#commentary"
          >
            View feed →
          </a>
        )}
      </div>
      {providerFixture?.commentary?.length ? (
        <ol className="mt-4 divide-y divide-line">
          {(preview ? providerFixture.commentary.slice(0, 2) : providerFixture.commentary).map(
            (line) => (
              <li key={line.at} className="py-4 motion-safe:animate-arrive">
                <p className="mb-2 leading-relaxed">{line.text}</p>
                <span
                  className={`inline-block rounded border px-2 py-0.5 text-xs font-medium ${
                    line.source === 'ai' ? 'border-mint/50 text-mint' : 'border-line text-muted'
                  }`}
                >
                  {line.source === 'ai' ? 'AI commentary' : 'Score feed'}
                </span>
              </li>
            ),
          )}
        </ol>
      ) : entries.length ? (
        <ol className="mt-4 divide-y divide-line">
          {(preview ? entries.slice(0, 2) : entries).map((line) => (
            <li key={line.seq} className="flex gap-4 py-4 motion-safe:animate-arrive">
              <div className="shrink-0 text-center">
                <span className="block rounded bg-raised px-2 py-1 font-mono font-bold text-gold">
                  {line.over}.{line.ballInOver}
                </span>
                <span className="text-xs text-muted">Inn {line.innings}</span>
              </div>
              <div className="min-w-0">
                <p className="mb-2 leading-relaxed">{line.text}</p>
                <Source value={line.provenance} kind="commentary" />
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <p className="mt-5 border-t border-line pt-4 text-sm text-muted">
          Waiting for the first delivery. Commentary will appear here as play unfolds.
        </p>
      )}
    </section>
  );
}
