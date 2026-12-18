import type { LiveSnapshot, StationRuntime } from '@audiostack/shared';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';

export type LiveConnection =
  /** No snapshot received yet. */
  | 'connecting'
  | 'live'
  /** The stream broke or went quiet; values on screen are old. */
  | 'lost';

interface LiveValue {
  snapshot: LiveSnapshot | null;
  connection: LiveConnection;
  /** When the last snapshot arrived (ms since epoch). */
  receivedAt: number | null;
}

const LiveContext = createContext<LiveValue>({ snapshot: null, connection: 'connecting', receivedAt: null });

/** Snapshots normally arrive every second. After this long without one the data counts as stale. */
const STALE_AFTER_MS = 5000;

/**
 * Keeps one EventSource open on /api/live and reconnects on its own with
 * backoff. EventSource gives up for good on HTTP errors, so this does not rely
 * on its built-in retry.
 */
export function LiveProvider({ children, onUnauthorized }: { children: ReactNode; onUnauthorized: () => void }) {
  const [value, setValue] = useState<LiveValue>({ snapshot: null, connection: 'connecting', receivedAt: null });
  const unauthorizedRef = useRef(onUnauthorized);
  unauthorizedRef.current = onUnauthorized;

  useEffect(() => {
    let source: EventSource | null = null;
    let retryTimer: number | undefined;
    let attempt = 0;
    let lastMessageAt = 0;
    let stopped = false;

    const connect = () => {
      if (stopped) return;
      source = new EventSource('/api/live', { withCredentials: true });
      source.onmessage = (event) => {
        try {
          const snapshot = JSON.parse(event.data as string) as LiveSnapshot;
          attempt = 0;
          lastMessageAt = Date.now();
          setValue({ snapshot, connection: 'live', receivedAt: lastMessageAt });
        } catch {
          // A malformed frame is skipped; the next one replaces it.
        }
      };
      source.onerror = () => {
        source?.close();
        source = null;
        if (stopped) return;
        setValue((prev) => (prev.connection === 'lost' ? prev : { ...prev, connection: prev.snapshot ? 'lost' : prev.connection }));
        // Find out whether the stream broke because the session ended.
        fetch('/api/session', { credentials: 'same-origin' })
          .then((res) => (res.ok ? res.json() : null))
          .then((session: { user: unknown } | null) => {
            if (session && !session.user) unauthorizedRef.current();
          })
          .catch(() => undefined);
        const delay = Math.min(10_000, 1000 * 2 ** Math.min(attempt, 4));
        attempt += 1;
        retryTimer = window.setTimeout(connect, delay);
      };
    };
    connect();

    const watchdog = window.setInterval(() => {
      if (lastMessageAt === 0) {
        // Never connected: say so after a grace period instead of spinning forever.
        setValue((prev) => (prev.snapshot === null && prev.connection === 'connecting' && attempt >= 2 ? { ...prev, connection: 'lost' } : prev));
        return;
      }
      if (Date.now() - lastMessageAt > STALE_AFTER_MS) {
        setValue((prev) => (prev.connection === 'lost' ? prev : { ...prev, connection: 'lost' }));
      }
    }, 1000);

    return () => {
      stopped = true;
      window.clearTimeout(retryTimer);
      window.clearInterval(watchdog);
      source?.close();
    };
  }, []);

  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

export function useLive(): LiveValue {
  return useContext(LiveContext);
}

export function useStationRuntime(stationId: string | undefined): StationRuntime | null {
  const { snapshot } = useLive();
  if (!stationId || !snapshot) return null;
  return snapshot.stations[stationId] ?? null;
}

export function useStationListeners(stationId: string | undefined): { total: number; byStream: Map<string, number> } {
  const { snapshot } = useLive();
  const entry = stationId ? snapshot?.listeners[stationId] : undefined;
  const byStream = new Map<string, number>();
  for (const item of entry?.streams ?? []) byStream.set(item.streamId, item.listeners);
  return { total: entry?.total ?? 0, byStream };
}
