export interface HealthResponse {
  status: 'ok';
}

export type ReadinessResponse = { status: 'ready' } | { status: 'unavailable' };

export interface ErrorEnvelope {
  error: string;
  code: string;
  requestId: string;
}
