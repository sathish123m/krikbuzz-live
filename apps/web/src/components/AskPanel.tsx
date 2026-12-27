import { useMatchId } from '../api/match-context';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, explain } from '../api/client';
import type { Answer, Session } from '../api/types';
import { eyebrow, field, panel, primary, secondary, Source } from './ui';
const samples = [
  'What is the score?',
  'Who is the top scorer?',
  'What is the target?',
  'What is the run rate?',
];
export function AskPanel({
  session,
  signin,
  logout,
  restoring,
}: {
  session: Session | null;
  signin: () => void;
  logout: () => void;
  restoring: boolean;
}) {
  const matchId = useMatchId();
  const [question, setQuestion] = useState('');
  const [history, setHistory] = useState<(Answer & { question: string })[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [until, setUntil] = useState(0);
  const [now, setNow] = useState(Date.now);
  const request = useRef<AbortController | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const remaining = Math.max(0, Math.ceil((until - now) / 1000));
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!until) return;
    const timer = setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= until) setUntil(0);
    }, 250);
    return () => clearInterval(timer);
  }, [until]);
  const length = question.trim().length;
  async function ask(event: FormEvent) {
    event.preventDefault();
    if (!session || request.current || Date.now() < until) return;
    if (length < 3 || length > 300) {
      setMessage('Enter a question between 3 and 300 characters.');
      input.current?.focus();
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setMessage('');
    const asked = question.trim();
    try {
      const result = await api<Answer>(`/matches/${encodeURIComponent(matchId)}/ask`, {
        token: session.token,
        body: { question: asked },
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        setHistory((items) => [{ ...result, question: asked }, ...items].slice(0, 3));
        setQuestion('');
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) {
        logout();
        return;
      }
      if (error instanceof ApiError && error.status === 429) {
        const time = Date.now();
        setNow(time);
        setUntil(time + error.retryAfter * 1000);
      } else setMessage(explain(error));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <div className="mx-auto grid max-w-3xl gap-4">
      <section className={panel}>
        <p className={eyebrow}>Match intelligence</p>
        <h2 className="mt-2 text-2xl font-bold">Ask the match</h2>
        <p className="mt-2 text-sm text-muted">Answers use live match facts only.</p>
        {!session ? (
          <div className="mt-5 border-t border-line pt-5">
            <p className="mb-4">Sign in to ask about the score, a chase or the standout batter.</p>
            <button disabled={restoring} onClick={signin} className={primary}>
              {restoring ? 'Restoring session…' : 'Sign in to ask'}
            </button>
          </div>
        ) : (
          <form onSubmit={ask} className="mt-6">
            <label htmlFor="question" className="font-semibold">
              Your question
            </label>
            <textarea
              ref={input}
              id="question"
              className={`${field} min-h-24 resize-y`}
              placeholder="What would you like to know?"
              maxLength={300}
              value={question}
              disabled={busy}
              aria-describedby="question-length"
              onChange={(e) => {
                setQuestion(e.target.value);
                setMessage('');
              }}
            />
            <p id="question-length" className="text-right text-xs text-muted">
              {length} / 300 · 3 minimum
            </p>
            <div className="my-4 flex flex-wrap gap-2">
              {samples.map((sample) => (
                <button
                  key={sample}
                  type="button"
                  disabled={busy}
                  className={secondary}
                  onClick={() => {
                    setQuestion(sample);
                    setMessage('');
                    input.current?.focus();
                  }}
                >
                  {sample}
                </button>
              ))}
            </div>
            {message && (
              <p role="alert" className="mb-3 text-rose-300">
                {message}
              </p>
            )}
            {remaining > 0 && (
              <p className="mb-3 text-gold">Too many questions. Try again in {remaining}s.</p>
            )}
            <button disabled={busy || remaining > 0} className={primary}>
              {busy ? 'Checking the match facts…' : 'Ask question →'}
            </button>
          </form>
        )}
      </section>
      {session && (
        <section aria-live="polite" className={panel}>
          <p className={eyebrow}>Recent answers</p>
          {history.length ? (
            history.map((item, i) => (
              <article key={i} className="mt-4 border-t border-line pt-4">
                <h3 className="mb-2 font-semibold">{item.question}</h3>
                <p className="mb-3 whitespace-pre-line">{item.answer}</p>
                <Source value={item.provenance} />
              </article>
            ))
          ) : (
            <p className="mt-3 text-sm text-muted">Your last three answers will appear here.</p>
          )}
        </section>
      )}
    </div>
  );
}
