import type { Provenance } from '../api/types';
export const panel = 'min-w-0 rounded-2xl border border-line bg-panel p-5 sm:p-7';
export const eyebrow = 'text-[0.68rem] font-bold uppercase tracking-[0.18em] text-muted';
export const primary =
  'inline-flex min-h-11 items-center justify-center rounded-lg bg-gold px-5 text-sm font-bold text-night hover:brightness-110 disabled:opacity-60';
export const secondary =
  'inline-flex min-h-11 items-center justify-center rounded-lg border border-line px-4 text-sm font-semibold text-cream hover:bg-raised disabled:opacity-60';
export const field =
  'mt-1.5 w-full rounded-lg border border-line bg-night px-3 py-3 text-base text-cream';
export function Source({
  value,
  kind = 'answer',
}: {
  value: Provenance;
  kind?: 'answer' | 'commentary';
}) {
  const label =
    value.source === 'ai'
      ? kind === 'commentary'
        ? 'AI commentary'
        : 'AI answer'
      : value.source === 'provider'
        ? kind === 'commentary'
          ? 'Cricbuzz commentary'
          : 'Provided feed'
        : 'Match facts';
  return (
    <span
      className={`inline-block rounded border px-2 py-0.5 text-xs font-medium ${
        value.source === 'ai'
          ? 'border-mint/50 text-mint'
          : value.source === 'provider'
            ? 'border-gold/50 text-gold'
            : 'border-line text-muted'
      }`}
      title={value.source === 'ai' && value.model ? `Model: ${value.model}` : undefined}
    >
      {label}
    </span>
  );
}
export function Skeleton() {
  return (
    <section className={`${panel} space-y-5 motion-safe:animate-pulse`} role="status">
      <span className="sr-only">Loading match centre…</span>
      <div className="h-3 w-32 rounded bg-raised" />
      <div className="h-12 w-2/3 rounded bg-raised" />
      <div className="h-28 rounded-xl bg-raised" />
    </section>
  );
}
