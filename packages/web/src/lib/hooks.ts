import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage } from './api.ts';

export interface Query<T> {
  data: T | undefined;
  error: string | null;
  /** First load, nothing to show yet. */
  loading: boolean;
  /** Reloading while the previous result stays on screen. */
  refreshing: boolean;
  reload: () => Promise<void>;
  setData: (value: T) => void;
}

interface QueryOptions {
  /** Reload on this interval while the tab is visible. */
  refreshMs?: number;
  enabled?: boolean;
}

/**
 * Load data, keep the previous result on screen while reloading, and ignore
 * answers that arrive after a newer request was started.
 */
export function useQuery<T>(fetcher: (signal: AbortSignal) => Promise<T>, deps: unknown[], options: QueryOptions = {}): Query<T> {
  const { refreshMs, enabled = true } = options;
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [refreshing, setRefreshing] = useState(false);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const generation = useRef(0);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    const controller = new AbortController();
    setRefreshing(true);
    try {
      const result = await fetcherRef.current(controller.signal);
      if (mine !== generation.current) return;
      setData(result);
      setError(null);
    } catch (cause) {
      if (mine !== generation.current) return;
      if (cause instanceof DOMException && cause.name === 'AbortError') return;
      setError(errorMessage(cause));
    } finally {
      if (mine === generation.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    void load();
    if (!refreshMs) return () => void generation.current++;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, refreshMs);
    return () => {
      window.clearInterval(timer);
      generation.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, refreshMs, load, ...deps]);

  return { data, error, loading, refreshing, reload: load, setData };
}

/** A ticking clock for "x seconds ago" labels. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** Width of an element, for charts that draw in pixels. */
export function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title ? `${title} · AudioStack` : 'AudioStack';
  }, [title]);
}

/** Copy text; resolves false when the browser refuses (insecure origin, no permission). */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}
