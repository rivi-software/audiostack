import type { StereoLevel } from '@audiostack/shared';
import { useEffect, useRef, useState } from 'react';
import { cx } from '../lib/cx.ts';
import { formatDb } from '../lib/format.ts';

/** Bottom of the scale. Anything quieter draws as an empty track. */
const FLOOR_DB = -60;
const HOLD_MS = 3000;
const SCALE_TICKS = [-60, -40, -20, -10, 0];

function position(db: number | null): number {
  if (db === null || !Number.isFinite(db)) return 0;
  return Math.min(100, Math.max(0, ((db - FLOOR_DB) / -FLOOR_DB) * 100));
}

function hasSignal(level: StereoLevel): level is [number, number] {
  return level !== null && (level[0] > -99.5 || level[1] > -99.5);
}

/** Highest peak of the last few seconds per channel, so short transients stay visible at one update per second. */
function usePeakHold(peak: StereoLevel): [number, number] | null {
  const history = useRef<{ at: number; left: number; right: number }[]>([]);
  const [hold, setHold] = useState<[number, number] | null>(null);
  const left = peak?.[0] ?? null;
  const right = peak?.[1] ?? null;
  useEffect(() => {
    const now = Date.now();
    if (left === null || right === null) {
      history.current = [];
      setHold(null);
      return;
    }
    history.current = [...history.current.filter((entry) => now - entry.at < HOLD_MS), { at: now, left, right }];
    setHold([Math.max(...history.current.map((e) => e.left)), Math.max(...history.current.map((e) => e.right))]);
    // `peak` is a new array on every snapshot, which is what re-runs this once per update.
  }, [peak, left, right]);
  return hold;
}

export interface LevelMeterProps {
  /** What is being measured, for example "Program" or "Studio A". */
  label: string;
  rms: StereoLevel;
  peak: StereoLevel;
  /** Draws a mark at the silence threshold and greys the bars below it. */
  thresholdDb?: number;
  size?: 'sm' | 'md';
  /** Show the dB scale under the bars. */
  scale?: boolean;
  /** Values are old (connection lost). */
  stale?: boolean;
}

/**
 * Stereo level meter. The solid bar is the average (RMS) level, the lighter
 * extension reaches the current peak, and the thin mark holds the highest peak
 * of the last three seconds. Bars turn grey while the signal is below the
 * silence threshold, and the numbers beside them say the same thing.
 */
export function LevelMeter({ label, rms, peak, thresholdDb, size = 'md', scale = false, stale = false }: LevelMeterProps) {
  const hold = usePeakHold(peak);
  const live = hasSignal(peak) || hasSignal(rms);
  const channels = [
    { name: 'L', rms: rms?.[0] ?? null, peak: peak?.[0] ?? null, hold: hold?.[0] ?? null },
    { name: 'R', rms: rms?.[1] ?? null, peak: peak?.[1] ?? null, hold: hold?.[1] ?? null },
  ];
  const loudest = live ? Math.max(peak?.[0] ?? -100, peak?.[1] ?? -100) : null;
  const belowThreshold = thresholdDb !== undefined && loudest !== null && loudest < thresholdDb;
  const summary = live
    ? `${label} level: left ${formatDb(peak?.[0])} dB, right ${formatDb(peak?.[1])} dB peak${belowThreshold ? ', below the silence threshold' : ''}`
    : `${label} level: no signal`;
  const barHeight = size === 'sm' ? 'h-1.5' : 'h-2.5';

  return (
    <div role="img" aria-label={summary} className={cx('min-w-0', stale && 'opacity-50')}>
      <div className="flex flex-col gap-0.5">
        {channels.map((channel) => {
          const rmsPos = position(channel.rms);
          const peakPos = Math.max(rmsPos, position(channel.peak));
          const holdPos = position(channel.hold);
          return (
            <div key={channel.name} className="flex items-center gap-2">
              {size === 'md' ? <span className="w-2.5 text-[11px] font-medium text-ink-3">{channel.name}</span> : null}
              <div className={cx('relative min-w-0 flex-1 overflow-hidden rounded-full bg-accent-track', barHeight)}>
                <div
                  className={cx('absolute inset-y-0 left-0 rounded-full opacity-45 transition-[width] duration-300 ease-out', belowThreshold ? 'bg-muted' : 'bg-accent')}
                  style={{ width: `${peakPos}%` }}
                />
                <div
                  className={cx('absolute inset-y-0 left-0 rounded-full transition-[width] duration-300 ease-out', belowThreshold ? 'bg-muted' : 'bg-accent')}
                  style={{ width: `${rmsPos}%` }}
                />
                {/* The threshold is a gap in the bar: visible on the filled and the empty part alike. */}
                {thresholdDb !== undefined ? <div className="absolute inset-y-0 w-0.5 bg-surface" style={{ left: `calc(${position(thresholdDb)}% - 1px)` }} /> : null}
                {channel.hold !== null && holdPos > 0 ? (
                  <div className="absolute inset-y-0 w-0.5 bg-ink transition-[left] duration-300 ease-out" style={{ left: `calc(${holdPos}% - 2px)` }} />
                ) : null}
              </div>
              {size === 'md' ? <span className="nums w-11 text-right text-xs text-ink-2">{formatDb(channel.peak)}</span> : null}
            </div>
          );
        })}
      </div>
      {scale ? (
        <div className={cx('relative mt-1 h-3.5', size === 'md' && 'ml-[1.125rem] mr-[3.25rem]')} aria-hidden>
          {SCALE_TICKS.map((tick) => (
            <span
              key={tick}
              className="nums absolute top-0 text-[10px] leading-none text-muted"
              style={{ left: `${position(tick)}%`, transform: tick === 0 ? 'translateX(-100%)' : tick === FLOOR_DB ? undefined : 'translateX(-50%)' }}
            >
              {tick}
            </span>
          ))}
        </div>
      ) : null}
      {size === 'sm' ? (
        <div className="nums mt-1 flex justify-between text-xs text-ink-3">
          <span>{live ? (belowThreshold ? 'Below silence threshold' : 'Peak') : 'No signal'}</span>
          <span className="text-ink-2">{live ? `${formatDb(loudest)} dB` : ''}</span>
        </div>
      ) : null}
    </div>
  );
}

/** Explains the three marks of the meter. Shown once per page, not per meter. */
export function MeterLegend({ threshold }: { threshold?: boolean }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-3">
      <li className="flex items-center gap-1.5">
        <span aria-hidden className="h-1.5 w-4 rounded-full bg-accent" /> Average level
      </li>
      <li className="flex items-center gap-1.5">
        <span aria-hidden className="h-1.5 w-4 rounded-full bg-accent opacity-45" /> Peak
      </li>
      <li className="flex items-center gap-1.5">
        <span aria-hidden className="h-2.5 w-0.5 bg-ink" /> Highest peak, last 3 s
      </li>
      {threshold ? (
        <li className="flex items-center gap-1.5">
          <span aria-hidden className="flex h-1.5 w-4 gap-0.5">
            <span className="flex-1 rounded-l-full bg-accent" />
            <span className="flex-1 rounded-r-full bg-accent" />
          </span>{' '}
          Gap: silence threshold
        </li>
      ) : null}
    </ul>
  );
}
