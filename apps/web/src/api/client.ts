export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfter: number,
  ) {
    super('Request failed');
  }
}
export function explain(error: unknown): string {
  if (!(error instanceof ApiError))
    return 'Could not reach the server. Check your connection and try again.';
  if (error.code === 'INVALID_CREDENTIALS') return 'The email or password is incorrect.';
  if (error.code === 'EMAIL_TAKEN') return 'That email is already registered. Try signing in.';
  const messages: Record<number, string> = {
    400: 'Check the information and try again.',
    401: 'Please sign in again.',
    403: 'You do not have permission for this action.',
    404: 'This match could not be found.',
    409: 'This request conflicts with the current state.',
    422: 'This request could not be accepted.',
    429: 'Too many requests. Please wait before trying again.',
  };
  return messages[error.status] ?? 'The service is unavailable. Try again shortly.';
}
export async function api<T>(
  path: string,
  options: { signal?: AbortSignal; token?: string; body?: object } = {},
): Promise<T> {
  const { signal, token, body } = options;
  const response = await fetch(`/api${path}`, {
    signal,
    method: body ? 'POST' : 'GET',
    cache: 'no-store',
    headers: {
      ...(body && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    const seconds = Number(response.headers.get('Retry-After'));
    throw new ApiError(
      response.status,
      String(details?.code ?? ''),
      Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 10,
    );
  }
  return response.json() as Promise<T>;
}
