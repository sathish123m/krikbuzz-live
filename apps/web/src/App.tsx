import { useEffect, useState } from 'react';
import type { HealthResponse } from '@krikbuzz/shared';

type ConnectionState = 'checking' | 'online' | 'offline';

export default function App() {
  const [connectionState, setConnectionState] = useState<ConnectionState>('checking');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setConnectionState('checking');

    async function checkHealth() {
      try {
        const response = await fetch('/api/health', { signal: controller.signal });

        if (!response.ok) {
          setConnectionState('offline');
          return;
        }

        const body = (await response.json()) as HealthResponse;
        setConnectionState(body.status === 'ok' ? 'online' : 'offline');
      } catch {
        if (controller.signal.aborted) {
          return;
        }
        setConnectionState('offline');
      }
    }

    void checkHealth();

    return () => controller.abort();
  }, [attempt]);

  return (
    <main className="min-h-dvh bg-slate-50 px-4 py-8 text-slate-900">
      <section className="mx-auto flex w-full max-w-[430px] flex-col gap-4">
        <h1 className="text-xl font-semibold">Krikbuzz Live</h1>
        <p className="text-sm text-slate-600">
          Service status: <span className="font-medium">{connectionState}</span>
        </p>
        {connectionState === 'offline' ? (
          <button
            type="button"
            className="self-start rounded border border-slate-300 bg-white px-3 py-2 text-sm font-medium"
            onClick={() => setAttempt((value) => value + 1)}
          >
            Retry
          </button>
        ) : null}
      </section>
    </main>
  );
}
