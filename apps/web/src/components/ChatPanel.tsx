import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChatMessage, Session } from '../api/types';
import { useMatchAction } from '../api/useMatchAction';
import type { useChatHistory } from '../realtime/useChatHistory';
import { eyebrow, field, panel, primary, secondary } from './ui';

const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
export function ChatPanel({
  chat,
  session,
  signin,
  logout,
}: {
  chat: ReturnType<typeof useChatHistory>;
  session: Session | null;
  signin: () => void;
  logout: () => void;
}) {
  const [text, setText] = useState('');
  const [until, setUntil] = useState(0);
  const [remaining, setRemaining] = useState(0);
  const action = useMatchAction(session?.token, logout);
  const { setNotice } = action;
  const list = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [unread, setUnread] = useState(false);
  const latest = chat.messages.at(-1)?.id;
  useLayoutEffect(() => {
    if (!list.current || !latest) return;
    if (following.current) list.current.scrollTop = list.current.scrollHeight;
    else setUnread(true);
  }, [latest]);
  useEffect(() => {
    if (!until) return;
    const tick = () => {
      const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      setRemaining(left);
      if (!left) {
        setUntil(0);
        setNotice('');
      }
    };
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [until, setNotice]);
  return (
    <section className={panel}>
      <p className={eyebrow}>From the stands</p>
      <h2 className="mt-1 text-2xl font-bold">Match chat</h2>
      {chat.error && (
        <p role="alert">
          {chat.error}{' '}
          <button className={secondary} onClick={chat.refresh}>
            Retry chat
          </button>
        </p>
      )}
      <div
        ref={list}
        role="log"
        aria-label="Match messages"
        aria-live="polite"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.clientHeight - el.scrollTop < 56;
          if (following.current) setUnread(false);
        }}
        className="my-5 max-h-80 min-h-24 space-y-3 overflow-y-auto overscroll-contain rounded-xl border border-line bg-night p-3"
      >
        {!chat.messages.length &&
          (chat.loading ? (
            <div
              role="status"
              className="h-16 rounded bg-raised p-3 text-sm text-muted motion-safe:animate-pulse"
            >
              Loading messages…
            </div>
          ) : (
            !chat.error && (
              <p className="p-2 text-muted">No messages yet. Start the conversation.</p>
            )
          ))}
        {chat.messages.map((m) => {
          const own = m.userId === session?.user.id;
          return (
            <article
              key={m.id}
              className={`w-fit max-w-[90%] rounded-xl px-3 py-2 ${own ? 'ml-auto bg-emerald-950' : 'bg-raised'}`}
            >
              <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
                <b className="text-mint">
                  {m.name}
                  {own ? ' · You' : ''}
                </b>
                <time className="text-muted" dateTime={m.createdAt}>
                  {clock.format(new Date(m.createdAt))}
                </time>
              </div>
              <p className="mt-1 whitespace-pre-wrap">{m.text}</p>
            </article>
          );
        })}
      </div>
      {unread && (
        <button
          className={secondary}
          onClick={() => {
            if (list.current) list.current.scrollTop = list.current.scrollHeight;
            following.current = true;
            setUnread(false);
          }}
        >
          New messages ↓
        </button>
      )}
      {!session ? (
        <button className={primary} onClick={signin}>
          Sign in to chat
        </button>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!text.trim() || Date.now() < until) return;
            void action.post<{ message: ChatMessage }>(
              'chat/messages',
              { text: text.trim() },
              ({ message }) => {
                chat.merge([message]);
                setText('');
                return 'Message sent.';
              },
              (error) => {
                if (error.status === 429) setUntil(Date.now() + error.retryAfter * 1000);
              },
            );
          }}
        >
          <label htmlFor="chat-text" className="font-semibold">
            Your message
          </label>
          <textarea
            id="chat-text"
            className={`${field} resize-y`}
            maxLength={500}
            rows={2}
            disabled={action.busy}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <div className="mt-2 flex items-center justify-between">
            <span className="text-xs text-muted">{text.length} / 500</span>
            <button className={primary} disabled={!text.trim() || action.busy || remaining > 0}>
              {action.busy ? 'Sending…' : 'Send message'}
            </button>
          </div>
        </form>
      )}
      <p role="status" className="mt-2 text-sm text-mint">
        {remaining ? `Too many messages. Try again in ${remaining}s.` : action.notice}
      </p>
    </section>
  );
}
