import type { User } from '../api/types';
import type { Connection } from '../realtime/useMatchRealtime';
import { secondary } from './ui';
const tabs = {
  match: 'Match',
  scorecard: 'Scorecard',
  commentary: 'Commentary',
  ask: 'Ask',
  fan: 'Fan Zone',
  admin: 'Admin',
} as const;
export type Tab = keyof typeof tabs;
export function currentTab(): Tab {
  const value = location.hash.slice(1);
  return Object.hasOwn(tabs, value) ? (value as Tab) : 'match';
}
const paths: Record<Tab, string> = {
  match: 'M3 17h3l3-11 4 14 3-10 2 7h3',
  scorecard: 'M4 4h16v16H4z M4 9h16 M4 14h16 M10 9v11',
  commentary: 'M3 4h18v13H9l-6 4z M7 8h10 M7 12h7',
  ask: 'm12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4z',
  fan: 'M3 4h18v13H9l-6 4z M8 10h1m3 0h1m3 0h1',
  admin: 'M12 3 3 7v5c0 4 4 7 9 10 5-3 9-6 9-10V7z M8 12l3 3 5-6',
};
const compact: Record<Tab, string> = {
  match: 'Match',
  scorecard: 'Card',
  commentary: 'Feed',
  ask: 'Ask',
  fan: 'Fan',
  admin: 'Admin',
};
export function Nav({
  tab,
  mobile = false,
  admin = false,
}: {
  tab: Tab;
  mobile?: boolean;
  admin?: boolean;
}) {
  return (
    <nav
      aria-label="Match centre"
      className={
        mobile
          ? `fixed inset-x-0 bottom-0 z-20 grid ${admin ? 'grid-cols-6' : 'grid-cols-5'} border-t border-line bg-night/95 px-1 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden`
          : 'hidden gap-1 lg:flex'
      }
    >
      {(Object.keys(tabs) as Tab[])
        .filter((id) => id !== 'admin' || admin)
        .map((id) => (
          <a
            key={id}
            href={`#${id}`}
            aria-label={mobile ? compact[id] : tabs[id]}
            aria-current={id === tab ? 'page' : undefined}
            className={`flex min-h-12 items-center justify-center gap-1.5 rounded-lg px-2 font-semibold hover:text-cream ${mobile ? 'flex-col py-2 text-xs' : 'px-3 text-sm'} ${id === tab ? 'bg-raised text-gold' : 'text-muted'}`}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinejoin="round"
              strokeLinecap="round"
              className="size-5"
            >
              <path d={paths[id]} />
            </svg>
            {mobile ? compact[id] : tabs[id]}
          </a>
        ))}
    </nav>
  );
}
export function Header({
  tab,
  connection,
  user,
  auth,
  restoring,
}: {
  tab: Tab;
  connection: Connection;
  user?: User;
  auth: () => void;
  restoring: boolean;
}) {
  return (
    <header className="border-b border-line bg-night">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-8">
        <a href="#match" className="flex min-h-11 items-center gap-2.5 font-black tracking-tight">
          <svg aria-hidden="true" viewBox="0 0 40 40" className="size-9 rounded-lg bg-gold">
            <path fill="#0b1919" d="m8 28 5-17h5l-5 17zm8 0 5-17h5l-5 17zm9 0 4-13h4l-4 13z" />
          </svg>
          <span className="text-xl">
            Krikbuzz <span className="text-gold">Live</span>
          </span>
        </a>
        <Nav tab={tab} admin={user?.role === 'admin'} />
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
          {user && (
            <span className="max-w-24 truncate text-sm" title={user.name}>
              {user.name}
            </span>
          )}
          {user?.role === 'admin' && (
            <span className="rounded border border-gold/40 px-1.5 py-0.5 text-xs text-gold">
              Admin
            </span>
          )}
          <button id="auth-action" className={secondary} disabled={restoring} onClick={auth}>
            {restoring ? 'Restoring…' : user ? 'Logout' : 'Sign in'}
          </button>
          <div
            role="status"
            className="flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-xs text-muted"
          >
            <span
              className={`size-1.5 rounded-full ${connection === 'Connected' ? 'bg-mint' : connection === 'Offline' ? 'bg-muted' : 'bg-gold'}`}
            />
            {connection}
          </div>
        </div>
      </div>
    </header>
  );
}
