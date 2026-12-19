import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'wouter';
import { cx } from '../lib/cx.ts';
import { useData, useSession } from '../lib/data.tsx';
import { formatTime } from '../lib/format.ts';
import { useLive } from '../lib/live.tsx';
import { stationOrder, stationState } from '../lib/state.ts';
import { ToneIcon } from '../ui/Badge.tsx';
import { IconButton } from '../ui/Button.tsx';
import { IconClose, IconEvents, IconListeners, IconLogout, IconMenu, IconMoon, IconOverview, IconSettings, IconSun, IconSystemTheme } from '../ui/icons.ts';
import { Alert } from '../ui/misc.tsx';

type Theme = 'system' | 'light' | 'dark';
const THEME_KEY = 'audiostack.theme';

function readTheme(): Theme {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === 'light' || saved === 'dark' ? saved : 'system';
  } catch {
    return 'system';
  }
}

function applyTheme(theme: Theme): void {
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  try {
    if (theme === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Private mode: the choice lasts for this page only.
  }
}

function ThemeButton() {
  const [theme, setTheme] = useState<Theme>(readTheme);
  const next: Theme = theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';
  const Icon = theme === 'system' ? IconSystemTheme : theme === 'light' ? IconSun : IconMoon;
  const name = theme === 'system' ? 'Theme: follows the system' : theme === 'light' ? 'Theme: light' : 'Theme: dark';
  return (
    <IconButton
      label={`${name}. Switch to ${next === 'system' ? 'system' : next}.`}
      size="sm"
      onClick={() => {
        applyTheme(next);
        setTheme(next);
      }}
    >
      <Icon />
    </IconButton>
  );
}

function Brand() {
  return (
    <Link href="/" className="flex items-center gap-2 rounded-md px-1 py-0.5 text-[15px] font-semibold tracking-tight text-ink">
      <svg viewBox="0 0 32 32" aria-hidden className="size-6 shrink-0">
        <rect width="32" height="32" rx="7" fill="var(--accent)" />
        <g fill="#fff">
          <rect x="7" y="13" width="3" height="6" rx="1.5" />
          <rect x="12" y="8" width="3" height="16" rx="1.5" />
          <rect x="17" y="11" width="3" height="10" rx="1.5" />
          <rect x="22" y="14" width="3" height="4" rx="1.5" />
        </g>
      </svg>
      AudioStack
    </Link>
  );
}

const NAV = [
  { href: '/', label: 'Overview', icon: IconOverview, match: (path: string) => path === '/' },
  { href: '/listeners', label: 'Listeners', icon: IconListeners, match: (path: string) => path.startsWith('/listeners') },
  { href: '/events', label: 'Events', icon: IconEvents, match: (path: string) => path.startsWith('/events') },
  { href: '/settings', label: 'Settings', icon: IconSettings, match: (path: string) => path.startsWith('/settings') },
];

const NAV_ITEM = 'flex h-9 items-center gap-2.5 rounded-md px-2.5 text-sm transition-colors';

function Navigation() {
  const [location] = useLocation();
  const { stations } = useData();
  const { snapshot } = useLive();
  const { session, logout } = useSession();

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-14 shrink-0 items-center px-4">
        <Brand />
      </div>
      <nav aria-label="Main" className="scroll-thin flex-1 overflow-y-auto px-2 pb-3">
        <ul className="space-y-0.5">
          {NAV.map((item) => {
            const active = item.match(location);
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  aria-current={active ? 'page' : undefined}
                  className={cx(NAV_ITEM, active ? 'bg-hover font-medium text-ink' : 'text-ink-2 hover:bg-hover hover:text-ink')}
                >
                  <item.icon aria-hidden className="size-4 shrink-0" />
                  {item.label}
                </Link>
              </li>
            );
          })}
        </ul>
        <h2 className="mb-1 mt-5 px-2.5 text-xs font-medium uppercase tracking-wide text-ink-3">Stations</h2>
        {stations.length === 0 ? (
          <p className="px-2.5 text-[13px] text-ink-3">No stations yet.</p>
        ) : (
          <ul className="space-y-0.5">
            {stationOrder(stations).map((station) => {
              const state = stationState(station, snapshot?.stations[station.id] ?? null, snapshot?.engineOk ?? true, snapshot !== null);
              const active = location.startsWith(`/stations/${station.id}`);
              return (
                <li key={station.id}>
                  <Link
                    href={`/stations/${station.id}`}
                    aria-current={active ? 'page' : undefined}
                    title={state.label}
                    className={cx(NAV_ITEM, active ? 'bg-hover font-medium text-ink' : 'text-ink-2 hover:bg-hover hover:text-ink')}
                  >
                    <ToneIcon tone={state.tone} className="size-4" />
                    <span className="min-w-0 flex-1 truncate">{station.name}</span>
                    <span className="sr-only">{state.label}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </nav>
      <div className="flex shrink-0 items-center gap-1 border-t border-line px-3 py-2">
        <span className="min-w-0 flex-1 truncate text-[13px] text-ink-2" title={`Signed in as ${session.user?.username ?? ''}`}>
          {session.user?.username}
        </span>
        <ThemeButton />
        <IconButton label="Sign out" size="sm" onClick={() => void logout()}>
          <IconLogout />
        </IconButton>
      </div>
      <p className="shrink-0 px-4 pb-3 text-[11px] text-ink-3">AudioStack by RIVI Software</p>
    </div>
  );
}

function HealthBanners() {
  const { snapshot, connection, receivedAt } = useLive();
  if (connection === 'lost') {
    return (
      <Alert tone="warning" title="Live connection lost" className="mb-4">
        {receivedAt ? `Values on this page are from ${formatTime(receivedAt)}. ` : 'No live data received. '}
        Trying to reconnect. This does not affect what is on air.
      </Alert>
    );
  }
  if (!snapshot) return null;
  return (
    <>
      {!snapshot.engineOk ? (
        <Alert tone="critical" title="Audio engine unreachable" className="mb-4">
          The dashboard cannot reach the engine. Stations may still be on air, but status is missing and changes cannot be applied.
        </Alert>
      ) : null}
      {!snapshot.icecastOk ? (
        <Alert tone="critical" title="Icecast is not answering" className="mb-4">
          Listeners cannot reach the normal streams right now. HLS is served separately and may still work.
        </Alert>
      ) : null}
    </>
  );
}

export function Layout({ children }: { children: ReactNode }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [location] = useLocation();
  const drawer = useRef<HTMLDialogElement>(null);

  // Close the drawer after navigating.
  useEffect(() => setMenuOpen(false), [location]);
  useEffect(() => {
    const dialog = drawer.current;
    if (!dialog) return;
    if (menuOpen && !dialog.open) dialog.showModal();
    if (!menuOpen && dialog.open) dialog.close();
  }, [menuOpen]);

  return (
    <div className="lg:pl-60">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-raised focus:px-3 focus:py-2 focus:shadow-pop">
        Skip to content
      </a>
      <aside className="fixed inset-y-0 left-0 hidden w-60 border-r border-line bg-surface lg:block">
        <Navigation />
      </aside>
      <header className="sticky top-0 z-40 flex h-12 items-center justify-between border-b border-line bg-surface px-3 lg:hidden">
        <Brand />
        <IconButton label="Open menu" onClick={() => setMenuOpen(true)}>
          <IconMenu />
        </IconButton>
      </header>
      <dialog
        ref={drawer}
        onClose={() => setMenuOpen(false)}
        onMouseDown={(event) => {
          if (event.target === drawer.current) setMenuOpen(false);
        }}
        aria-label="Menu"
        className="m-0 h-dvh max-h-none w-72 max-w-[85vw] border-r border-line bg-surface p-0 text-ink backdrop:bg-black/55 lg:hidden"
      >
        {menuOpen ? (
          <div className="relative h-full">
            <div className="absolute right-2 top-3 z-10">
              <IconButton label="Close menu" size="sm" onClick={() => setMenuOpen(false)}>
                <IconClose />
              </IconButton>
            </div>
            <Navigation />
          </div>
        ) : null}
      </dialog>
      <main id="main" className="mx-auto max-w-6xl px-4 py-5 sm:px-6">
        <HealthBanners />
        {children}
      </main>
    </div>
  );
}
