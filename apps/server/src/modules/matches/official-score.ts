import type { OfficialInnings, OfficialScoreSnapshot } from '../../db/schema.js';
import {
  calculateRunRate,
  formatOvers,
  type InningsScore,
  type InningsScorecard,
} from './scorecard.js';

export function oversToLegalBalls(overs: number): number {
  if (!Number.isFinite(overs) || overs <= 0) return 0;
  const completed = Math.floor(overs + 1e-9);
  const balls = Math.min(5, Math.max(0, Math.round((overs - completed) * 10)));
  return completed * 6 + balls;
}

export function officialInningsScore(innings: OfficialInnings): InningsScore {
  const legalBalls = oversToLegalBalls(innings.overs);
  return {
    innings: innings.number,
    runs: innings.runs,
    wickets: innings.wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: calculateRunRate(innings.runs, legalBalls),
  };
}

export function officialInningsScorecard(innings: OfficialInnings): InningsScorecard {
  return {
    ...officialInningsScore(innings),
    batting: [],
    bowling: [],
  };
}

export function officialCurrentScore(
  snapshot: OfficialScoreSnapshot | null | undefined,
  currentInnings: number,
): InningsScore | null {
  const innings = snapshot?.innings.find((entry) => entry.number === currentInnings);
  return innings ? officialInningsScore(innings) : null;
}

/**
 * Merge official provider innings totals with ball-level scorecards. Innings
 * without persisted deliveries are shown as official totals with empty detail
 * tables rather than as 0/0 or omitted scorecards.
 */
export function mergeOfficialScorecard(
  snapshot: OfficialScoreSnapshot | null | undefined,
  computed: InningsScorecard[],
): InningsScorecard[] {
  if (!snapshot || snapshot.innings.length === 0) return computed;
  const computedByInnings = new Map(computed.map((entry) => [entry.innings, entry]));
  const merged = snapshot.innings
    .slice()
    .sort((left, right) => left.number - right.number)
    .map((innings) => computedByInnings.get(innings.number) ?? officialInningsScorecard(innings));
  const known = new Set(snapshot.innings.map((innings) => innings.number));
  for (const entry of computed) {
    if (!known.has(entry.innings)) merged.push(entry);
  }
  return merged.sort((left, right) => left.innings - right.innings);
}
