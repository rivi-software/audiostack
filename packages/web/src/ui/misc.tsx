import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cx } from '../lib/cx.ts';
import { copyText } from '../lib/hooks.ts';
import type { Tone } from '../lib/state.ts';
import { ToneIcon } from './Badge.tsx';
import { Button, IconButton } from './Button.tsx';
import { IconCheck, IconCopy, IconEye, IconEyeOff, IconSpinner } from './icons.ts';

export function Card({ children, className, as: Tag = 'section' }: { children: ReactNode; className?: string; as?: 'section' | 'div' | 'article' | 'li' }) {
  return <Tag className={cx('rounded-lg border border-line bg-surface shadow-card', className)}>{children}</Tag>;
}

export function CardHeader({ title, description, actions, icon }: { title: string; description?: ReactNode; actions?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b border-line px-4 py-3">
      <div className="min-w-0">
        <h2 className="flex items-center gap-2 text-[15px]">
          {icon ? <span aria-hidden className="inline-flex text-ink-3 [&>svg]:size-4">{icon}</span> : null}
          {title}
        </h2>
        {description ? <p className="mt-0.5 text-[13px] text-ink-3">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

const ALERT_TINT: Record<Tone, string> = {
  good: 'tint-good border-good/40',
  warning: 'tint-warning border-warning/60',
  critical: 'tint-critical border-critical/50',
  neutral: 'tint-neutral border-line',
  info: 'tint-accent border-accent/40',
};

/** Inline message block. `critical` and `warning` announce themselves to screen readers. */
export function Alert({ tone, title, children, actions, className }: { tone: Tone; title?: string; children?: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <div
      role={tone === 'critical' ? 'alert' : tone === 'warning' ? 'status' : undefined}
      className={cx('flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-sm', ALERT_TINT[tone], className)}
    >
      <ToneIcon tone={tone} className="mt-0.5 size-4" />
      <div className="min-w-0 flex-1">
        {title ? <p className="font-semibold text-ink">{title}</p> : null}
        {children ? <div className={cx('break-words text-ink-2', title && 'mt-0.5')}>{children}</div> : null}
      </div>
      {actions ? <div className="shrink-0">{actions}</div> : null}
    </div>
  );
}

export function EmptyState({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-10 text-center">
      {icon ? <div aria-hidden className="mb-3 inline-flex rounded-full bg-sunken p-3 text-ink-3 [&>svg]:size-6">{icon}</div> : null}
      <p className="text-[15px] font-semibold text-ink">{title}</p>
      {children ? <p className="mt-1 max-w-md text-sm text-ink-3">{children}</p> : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

export function Spinner({ label = 'Loading' }: { label?: string }) {
  return (
    <div role="status" className="flex items-center justify-center gap-2 py-10 text-sm text-ink-3">
      <IconSpinner aria-hidden className="size-4 animate-spin" />
      {label}
    </div>
  );
}

export function PageHeader({ title, description, actions, children }: { title: string; description?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <header className="mb-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl">{title}</h1>
          {description ? <p className="mt-0.5 text-sm text-ink-3">{description}</p> : null}
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      {children}
    </header>
  );
}

/** Copy to clipboard with a visible, announced confirmation. */
export function CopyButton({ text, label = 'Copy', size = 'sm', iconOnly }: { text: string; label?: string; size?: 'sm' | 'md'; iconOnly?: boolean }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = async () => {
    const ok = await copyText(text);
    setState(ok ? 'copied' : 'failed');
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), 1800);
  };
  const shown = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : label;
  const icon = state === 'copied' ? <IconCheck /> : <IconCopy />;

  if (iconOnly) {
    return (
      <>
        <IconButton label={shown} size={size} onClick={copy}>
          {icon}
        </IconButton>
        <span className="sr-only" role="status">
          {state === 'idle' ? '' : shown}
        </span>
      </>
    );
  }
  return (
    <Button size={size} onClick={copy} icon={icon}>
      <span role="status">{shown}</span>
    </Button>
  );
}

/** A read-only value with copy, for URLs and connection details. */
export function CopyField({ label, value, mono = true, secret = false }: { label: string; value: string; mono?: boolean; secret?: boolean }) {
  const [shown, setShown] = useState(!secret);
  return (
    <div className="min-w-0">
      <div className="mb-1 text-[13px] font-medium text-ink-2">{label}</div>
      <div className="flex items-center gap-1 rounded-md border border-line bg-sunken py-0.5 pl-2.5 pr-0.5">
        <span className={cx('min-w-0 flex-1 truncate py-1 text-[13px] text-ink', mono && 'font-mono')} title={shown ? value : undefined}>
          {shown ? value || '-' : '•'.repeat(Math.min(24, Math.max(8, value.length)))}
        </span>
        {secret ? (
          <IconButton label={shown ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`} size="sm" onClick={() => setShown((v) => !v)} aria-pressed={shown}>
            {shown ? <IconEyeOff /> : <IconEye />}
          </IconButton>
        ) : null}
        <CopyButton text={value} label={`Copy ${label.toLowerCase()}`} iconOnly />
      </div>
    </div>
  );
}

/** Label/value pair for dense fact lists. */
export function Stat({ label, children, title, className }: { label: string; children: ReactNode; title?: string; className?: string }) {
  return (
    <div className={cx('min-w-0', className)} title={title}>
      <dt className="text-xs text-ink-3">{label}</dt>
      <dd className="nums truncate text-sm text-ink">{children}</dd>
    </div>
  );
}

/** Headline number with a label. Proportional figures: these do not align in a column. */
export function StatTile({ label, value, sub, hero }: { label: string; value: ReactNode; sub?: ReactNode; hero?: boolean }) {
  return (
    <div className="rounded-lg border border-line bg-surface px-4 py-3 shadow-card">
      <div className="text-[13px] text-ink-3">{label}</div>
      <div className={cx('mt-0.5 font-semibold leading-tight text-ink', hero ? 'text-5xl' : 'text-2xl')}>{value}</div>
      {sub ? <div className="mt-0.5 truncate text-[13px] text-ink-3">{sub}</div> : null}
    </div>
  );
}

/** Sticky bar shown while a form has unsaved changes. */
export function SaveBar({ dirty, saving, onSave, onDiscard, problems, note }: { dirty: boolean; saving: boolean; onSave: () => void; onDiscard: () => void; problems?: number; note?: string }) {
  if (!dirty) return null;
  return (
    <div className="sticky bottom-0 z-30 -mx-4 mt-6 border-t border-line bg-raised/95 px-4 py-3 shadow-pop backdrop-blur sm:-mx-6 sm:px-6" role="region" aria-label="Unsaved changes">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-ink-2">
          <span className="font-medium text-ink">Unsaved changes.</span>{' '}
          {problems ? `${problems} ${problems === 1 ? 'field needs' : 'fields need'} attention.` : (note ?? 'Nothing is applied until you save.')}
        </p>
        <div className="flex gap-2">
          <Button onClick={onDiscard} disabled={saving}>
            Discard
          </Button>
          <Button variant="primary" onClick={onSave} loading={saving}>
            Save changes
          </Button>
        </div>
      </div>
    </div>
  );
}
