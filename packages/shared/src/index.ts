export interface HealthResponse {
  status: 'ok';
}

export interface LiveFixture {
  id: string;
  title: string;
  status: string;
  competition: string;
  venue: string;
  innings: { team: string; number: number; runs: number; wickets: number; overs: number }[];
  commentary: { at: string; text: string; source: 'ai' | 'score feed' }[];
}

export type AiOutcome = 'success' | 'timeout' | 'provider_error' | 'not_configured' | null;

export interface LiveAiDiagnostics {
  configured: boolean;
  provider: 'openai-compatible';
  model: string | null;
  baseUrlHost: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastOutcome: AiOutcome;
  lastHttpStatus: number | null;
  lastErrorCode: string | null;
  commentary: {
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    lastOutcome: 'success' | 'rejected' | 'timeout' | 'provider_error' | 'not_configured' | null;
    lastRejectionReason: 'empty' | 'too_long' | 'not_grounded' | null;
  };
}

export interface ProviderSyncDiagnostics {
  lastSyncAt: string | null;
  lastBallSyncAt: string | null;
  lastError: string | null;
  lastFixtures: number;
  lastBallsInserted: number;
  totalBallsInserted: number;
}

export interface LiveDirectory {
  feed: 'waiting' | 'current' | 'unavailable' | 'unconfigured';
  checkedAt: string | null;
  fixtures: LiveFixture[];
  local: { id: string; title: string }[];
  /** Explicitly labelled simulated match; never part of real fixtures or local. */
  demo?: { id: string; title: string };
  ai: LiveAiDiagnostics;
  providerSync?: ProviderSyncDiagnostics;
}

export type ReadinessResponse = { status: 'ready' } | { status: 'unavailable' };

export interface ErrorEnvelope {
  error: string;
  code: string;
  requestId: string;
}
