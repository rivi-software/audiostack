import type { ReactNode } from 'react';
import { cx } from '../lib/cx.ts';
import type { Tone } from '../lib/state.ts';
import { IconBad, IconCritical, IconGood, IconInfo, IconOff, IconWarning } from './icons.ts';

const TINT: Record<Tone, string> = {
  good: 'tint-good',
  warning: 'tint-warning',
  critical: 'tint-critical',
  neutral: 'tint-neutral',
  info: 'tint-accent',
};
const ICON_COLOR: Record<Tone, string> = {
  good: 'text-good-ink',
  warning: 'text-warning-ink',
  critical: 'text-critical-ink',
  neutral: 'text-ink-3',
  info: 'text-accent-ink',
};

export function ToneIcon({ tone, className }: { tone: Tone; className?: string }) {
  const Icon = tone === 'good' ? IconGood : tone === 'warning' ? IconWarning : tone === 'critical' ? IconCritical : tone === 'info' ? IconInfo : IconOff;
  return <Icon aria-hidden className={cx('shrink-0', ICON_COLOR[tone], className)} />;
}

export interface StatusBadgeProps {
  tone: Tone;
  children: ReactNode;
  /** Replace the default icon of the tone. */
  icon?: ReactNode;
  size?: 'sm' | 'md';
  className?: string;
}

/** State as icon plus words on a tinted pill. Colour only supports what the label already says. */
export function StatusBadge({ tone, children, icon, size = 'md', className }: StatusBadgeProps) {
  return (
    <span
      className={cx(
        'inline-flex max-w-full items-center gap-1 rounded-full font-medium text-ink',
        TINT[tone],
        size === 'sm' ? 'h-5 px-1.5 text-xs' : 'h-6 px-2 text-[13px]',
        className,
      )}
    >
      {icon ? (
        <span aria-hidden className={cx('inline-flex shrink-0 [&>svg]:size-3.5', ICON_COLOR[tone])}>
          {icon}
        </span>
      ) : (
        <ToneIcon tone={tone} className="size-3.5" />
      )}
      <span className="truncate">{children}</span>
    </span>
  );
}

/** Yes/no fact with an icon, for dense rows ("Connected", "Not connected"). */
export function Fact({ ok, yes, no, warn }: { ok: boolean; yes: string; no: string; warn?: boolean }) {
  const tone: Tone = ok ? 'good' : warn ? 'warning' : 'critical';
  const Icon = ok ? IconGood : warn ? IconWarning : IconBad;
  return (
    <span className="inline-flex items-center gap-1 text-[13px] text-ink-2">
      <Icon aria-hidden className={cx('size-3.5 shrink-0', ICON_COLOR[tone])} />
      {ok ? yes : no}
    </span>
  );
}
