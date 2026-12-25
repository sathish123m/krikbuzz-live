import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, explain } from '../api/client';
import type { Session, User } from '../api/types';
const key = 'krikbuzz.session.v1';
function read(): Session | null {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? 'null');
    const u = stored?.user;
    if (
      typeof stored?.token === 'string' &&
      typeof u?.id === 'string' &&
      typeof u.email === 'string' &&
      typeof u.name === 'string' &&
      ['fan', 'admin'].includes(u.role)
    )
      return stored;
  } catch {
    /* Storage may be disabled. */
  }
  return null;
}
export function useSession() {
  const [session, setSession] = useState<Session | null>(null);
  const [notice, setNotice] = useState('');
  const [restore, setRestore] = useState(0);
  const save = useCallback((value: Session | null) => {
    try {
      if (value)
        localStorage.setItem(key, JSON.stringify({ token: value.token, user: value.user }));
      else localStorage.removeItem(key);
    } catch {
      /* Keep the session in memory. */
    }
    setSession(value);
    setNotice('');
  }, []);
  const [restoring, setRestoring] = useState(true);
  useEffect(() => {
    const stored = read();
    if (!stored) {
      setRestoring(false);
      return;
    }
    const controller = new AbortController();
    setRestoring(true);
    void api<{ user: User }>('/auth/me', { token: stored.token, signal: controller.signal })
      .then(({ user }) => {
        if (!controller.signal.aborted) save({ token: stored.token, user });
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) save(null);
        else setNotice(explain(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setRestoring(false);
      });
    return () => controller.abort();
  }, [restore, save]);
  return { session, save, restoring, notice, retry: () => setRestore((n) => n + 1) };
}
