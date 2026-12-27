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

export interface LiveDirectory {
  feed: 'waiting' | 'current' | 'unavailable' | 'unconfigured';
  checkedAt: string | null;
  fixtures: LiveFixture[];
  local: { id: string; title: string }[];
}

export type ReadinessResponse = { status: 'ready' } | { status: 'unavailable' };

export interface ErrorEnvelope {
  error: string;
  code: string;
  requestId: string;
}
