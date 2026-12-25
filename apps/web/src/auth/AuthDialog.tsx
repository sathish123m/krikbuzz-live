import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, explain } from '../api/client';
import type { Session } from '../api/types';
import { eyebrow, field, primary, secondary } from '../components/ui';

export function AuthDialog({
  close,
  success,
}: {
  close: () => void;
  success: (value: Session) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [signup, setSignup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  useEffect(() => {
    const el = dialog.current;
    const previous = document.activeElement;
    el?.showModal();
    emailInput.current?.focus();
    return () => {
      request.current?.abort();
      el?.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
      else document.getElementById('auth-action')?.focus();
    };
  }, []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const email = String(data.get('email')).trim(),
      password = String(data.get('password')),
      name = String(data.get('name') ?? '').trim();
    const issues: Record<string, string> = {};
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 255)
      issues.email = 'Enter a valid email address.';
    if (password.length < (signup ? 8 : 1) || password.length > 72)
      issues.password = signup
        ? 'Use 8 to 72 characters.'
        : 'Enter your password (up to 72 characters).';
    if (signup && (!name || name.length > 80))
      issues.name = 'Use a name between 1 and 80 characters.';
    setErrors(issues);
    setMessage('');
    const invalid = Object.keys(issues)[0];
    if (invalid) {
      form.querySelector<HTMLInputElement>(`[name="${invalid}"]`)?.focus();
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    try {
      const session = await api<Session>(signup ? '/auth/signup' : '/auth/login', {
        signal: controller.signal,
        body: signup ? { email, password, name } : { email, password },
      });
      if (!controller.signal.aborted) success(session);
    } catch (error) {
      if (!controller.signal.aborted) setMessage(explain(error));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === dialog.current) close();
      }}
      className="fixed inset-0 m-auto max-h-[90dvh] w-[min(26rem,calc(100%-2rem))] rounded-2xl bg-panel text-cream shadow-2xl backdrop:bg-black/75"
    >
      <div className="rounded-2xl border border-line p-6">
        <div className="flex items-center justify-between">
          <span className={eyebrow}>Fan access</span>
          <button className={secondary} onClick={close} aria-label="Close dialog">
            Close
          </button>
        </div>
        <h2 id="auth-title" className="my-4 text-3xl font-bold">
          {signup ? 'Create an account' : 'Welcome back'}
        </h2>
        <form key={String(signup)} noValidate onSubmit={submit} className="space-y-4">
          {['email', 'password', ...(signup ? ['name'] : [])].map((id) => (
            <div key={id}>
              <label htmlFor={`auth-${id}`} className="text-sm font-semibold">
                {id === 'name' ? 'Display name' : id === 'email' ? 'Email' : 'Password'}
              </label>
              <input
                id={`auth-${id}`}
                name={id}
                ref={id === 'email' ? emailInput : undefined}
                type={id === 'name' ? 'text' : id}
                autoComplete={
                  id === 'password' ? (signup ? 'new-password' : 'current-password') : id
                }
                className={field}
                aria-invalid={!!errors[id]}
                aria-describedby={errors[id] ? `error-${id}` : undefined}
              />
              {errors[id] && (
                <p className="mt-1 text-sm text-rose-300" id={`error-${id}`}>
                  {errors[id]}
                </p>
              )}
            </div>
          ))}
          {message && (
            <p role="alert" className="text-rose-300">
              {message}
            </p>
          )}
          <button disabled={busy} className={`${primary} w-full`}>
            {busy ? 'Please wait…' : signup ? 'Create account' : 'Sign in'}
          </button>
        </form>
        <button
          className="mt-3 min-h-11 text-sm text-mint underline"
          disabled={busy}
          onClick={() => {
            setSignup(!signup);
            setErrors({});
            setMessage('');
          }}
        >
          {signup ? 'Already registered? Sign in' : 'New here? Sign up'}
        </button>
      </div>
    </dialog>
  );
}
