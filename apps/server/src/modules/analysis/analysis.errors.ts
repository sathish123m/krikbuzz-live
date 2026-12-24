export type AnalysisErrorCode = 'MATCH_NOT_FOUND' | 'RATE_LIMITED';

export class AnalysisServiceError extends Error {
  readonly status: number;
  readonly code: AnalysisErrorCode;
  readonly retryAfterSeconds?: number;

  constructor(
    status: number,
    code: AnalysisErrorCode,
    message: string,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'AnalysisServiceError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
