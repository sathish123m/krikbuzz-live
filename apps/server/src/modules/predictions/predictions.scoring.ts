export const PREDICTION_BUCKETS = ['0-5', '6-10', '11+'] as const;

export type PredictionBucket = (typeof PREDICTION_BUCKETS)[number];

export const CORRECT_PREDICTION_POINTS = 10;
export const INCORRECT_PREDICTION_POINTS = 0;

export function bucketForRuns(runs: number): PredictionBucket {
  if (runs <= 5) {
    return '0-5';
  }
  if (runs <= 10) {
    return '6-10';
  }
  return '11+';
}

export function pointsForPrediction(
  predictedBucket: PredictionBucket,
  actualBucket: PredictionBucket,
): number {
  return predictedBucket === actualBucket ? CORRECT_PREDICTION_POINTS : INCORRECT_PREDICTION_POINTS;
}
