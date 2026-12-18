import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { cx } from '../lib/cx.ts';
import type { Tone } from '../lib/state.ts';
import { ToneIcon } from './Badge.tsx';
import { IconButton } from './Button.tsx';
import { IconClose } from './icons.ts';

interface ToastItem {
  id: number;
  tone: Tone;
  title: string;
  body?: string;
}

type ToastInput = Omit<ToastItem, 'id'> & { durationMs?: number };

const ToastContext = createContext<(toast: ToastInput) => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, number>());

  const dismiss = useCallback((id: number) => {
    setItems((list) => list.filter((item) => item.id !== id));
    const timer = timers.current.get(id);
    if (timer) window.clearTimeout(timer);
    timers.current.delete(id);
  }, []);

  const push = useCallback(
    ({ durationMs, ...toast }: ToastInput) => {
      const id = nextId.current++;
      setItems((list) => [...list.slice(-3), { id, ...toast }]);
      // Problems stay longer than confirmations.
      const duration = durationMs ?? (toast.tone === 'critical' || toast.tone === 'warning' ? 12_000 : 5000);
      timers.current.set(id, window.setTimeout(() => dismiss(id), duration));
    },
    [dismiss],
  );

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach((timer) => window.clearTimeout(timer));
  }, []);

  const value = useMemo(() => push, [push]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      {/* Top of the screen: the bottom edge belongs to the save bar and its buttons. */}
      <div className="toast-stack pointer-events-none fixed inset-x-0 top-12 z-50 flex flex-col items-center gap-2 p-3 sm:items-end sm:p-4 lg:top-0" aria-live="polite">
        {items.map((item) => (
          <div
            key={item.id}
            role={item.tone === 'critical' ? 'alert' : 'status'}
            className={cx(
              'pointer-events-auto flex w-full max-w-sm items-start gap-2.5 rounded-lg border border-line bg-raised p-3 shadow-pop',
              'animate-[pop-in_160ms_ease-out]',
            )}
          >
            <ToneIcon tone={item.tone} className="mt-0.5 size-4" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-ink">{item.title}</p>
              {item.body ? <p className="mt-0.5 break-words text-[13px] text-ink-2">{item.body}</p> : null}
            </div>
            <IconButton label="Dismiss" size="sm" onClick={() => dismiss(item.id)}>
              <IconClose />
            </IconButton>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): (toast: ToastInput) => void {
  return useContext(ToastContext);
}
