import type { ErrorEnvelope } from '@krikbuzz/shared';
import type { Response } from 'express';

export function sendError(res: Response, status: number, code: string, error: string): void {
  const rawRequestId: unknown = res.locals.requestId;
  const requestId = typeof rawRequestId === 'string' ? rawRequestId : '';
  const body: ErrorEnvelope = { error, code, requestId };
  res.status(status).json(body);
}
