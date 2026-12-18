import type { HistoryRange } from '@audiostack/shared';
import { useMemo, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { cx } from '../lib/cx.ts';
import { formatCount, formatDateTime, formatDay, formatShortTime } from '../lib/format.ts';
import { useWidth } from '../lib/hooks.ts';

/**
 * Categorical colours in their fixed, validated order. A series keeps the slot
 * of its entity (station or stream position), never its current rank. Anything
 * past the eighth slot shares the neutral "other" colour; callers fold those
 * into one "Other" series before they get here.
 */
export function seriesColor(slot: number): string {
  return slot >= 0 && slot < 8 ? `var(--series-${slot + 1})` : 'var(--series-other)';
}

export interface ChartSeries {
  id: string;
  name: string;
  color: string;
  values: number[];
}

function niceMax(max: number): { top: number; step: number } {
  const target = Math.max(4, max);
  const rough = target / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= rough && Number.isInteger(s)) ?? Math.ceil(rough);
  return { top: Math.ceil(target / step) * step, step };
}

function timeLabel(iso: string, range: HistoryRange): string {
  return range === '7d' || range === '30d' ? formatDay(iso) : formatShortTime(iso);
}

export interface LineChartProps {
  times: string[];
  series: ChartSeries[];
  range: HistoryRange;
  /** Plot height in pixels, without the axis band. */
  height?: number;
  /** Noun for values, for example "listeners". */
  unit: string;
}

const MARGIN = { top: 10, right: 14, bottom: 22, left: 38 };

/**
 * Listeners over time. One y-axis, thin lines, a soft area under a single
 * series, and a crosshair that reads every series at the nearest time. Arrow
 * keys move the crosshair when the chart has focus.
 */
export function LineChart({ times, series, range, height = 220, unit }: LineChartProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [cursor, setCursor] = useState<number | null>(null);

  const count = times.length;
  const plotWidth = Math.max(0, width - MARGIN.left - MARGIN.right);
  const { top, step } = useMemo(() => niceMax(Math.max(0, ...series.flatMap((s) => s.values))), [series]);
  const x = (index: number) => MARGIN.left + (count <= 1 ? plotWidth / 2 : (index / (count - 1)) * plotWidth);
  const y = (value: number) => MARGIN.top + height - (value / top) * height;

  const yTicks: number[] = [];
  for (let value = 0; value <= top + 1e-9; value += step) yTicks.push(value);

  const xTickCount = Math.max(2, Math.min(count, Math.floor(plotWidth / 84)));
  const xTicks = count === 0 ? [] : Array.from(new Set(Array.from({ length: xTickCount }, (_, i) => Math.round((i / Math.max(1, xTickCount - 1)) * (count - 1)))));

  const paths = useMemo(
    () =>
      series.map((s) => {
        const points = s.values.slice(0, count).map((value, index) => `${x(index).toFixed(1)},${y(value).toFixed(1)}`);
        return { id: s.id, line: points.length ? `M${points.join('L')}` : '' };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [series, count, plotWidth, top, height],
  );

  const indexAt = (clientX: number, rect: DOMRect): number => {
    if (count <= 1) return 0;
    const ratio = (clientX - rect.left - MARGIN.left) / Math.max(1, plotWidth);
    return Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
  };
  const onPointer = (event: PointerEvent<HTMLDivElement>) => setCursor(indexAt(event.clientX, event.currentTarget.getBoundingClientRect()));
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (count === 0) return;
    const current = cursor ?? count - 1;
    let next: number | null = null;
    if (event.key === 'ArrowLeft') next = Math.max(0, current - 1);
    else if (event.key === 'ArrowRight') next = Math.min(count - 1, current + 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = count - 1;
    else if (event.key === 'Escape') {
      setCursor(null);
      return;
    }
    if (next === null) return;
    event.preventDefault();
    setCursor(next);
  };

  const single = series.length === 1;
  const cursorTime = cursor !== null ? times[cursor] : undefined;
  const tooltipLeft = cursor !== null ? x(cursor) : 0;
  const flip = tooltipLeft > width * 0.6;
  const svgHeight = MARGIN.top + height + MARGIN.bottom;

  return (
    <div>
      {series.length > 1 ? (
        <ul className="mb-2 flex flex-wrap gap-x-4 gap-y-1" aria-label="Series">
          {series.map((s) => (
            <li key={s.id} className="flex min-w-0 items-center gap-1.5 text-[13px] text-ink-2">
              <span aria-hidden className="h-0.5 w-4 shrink-0 rounded-full" style={{ background: s.color }} />
              <span className="truncate">{s.name}</span>
              <span className="nums text-ink-3">{formatCount(s.values[count - 1] ?? 0)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <div
        ref={ref}
        role="group"
        tabIndex={0}
        aria-label={`Chart of ${unit} over time. Use the left and right arrow keys to read values.`}
        onPointerMove={onPointer}
        onPointerDown={onPointer}
        onPointerLeave={() => setCursor(null)}
        onFocus={() => setCursor((c) => c ?? (count > 0 ? count - 1 : null))}
        onBlur={() => setCursor(null)}
        onKeyDown={onKeyDown}
        className="relative touch-pan-y select-none rounded-md"
        style={{ height: svgHeight }}
      >
        {width > 0 ? (
          <svg width={width} height={svgHeight} aria-hidden className="block overflow-visible">
            {yTicks.map((tick) => (
              <g key={tick}>
                <line x1={MARGIN.left} x2={width - MARGIN.right} y1={y(tick)} y2={y(tick)} stroke={tick === 0 ? 'var(--axis)' : 'var(--grid)'} strokeWidth={1} />
                <text x={MARGIN.left - 8} y={y(tick)} dy="0.32em" textAnchor="end" fontSize={11} fill="var(--muted)" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {formatCount(tick)}
                </text>
              </g>
            ))}
            {xTicks.map((index, i) => (
              <text
                key={index}
                x={x(index)}
                y={MARGIN.top + height + 15}
                textAnchor={i === 0 ? 'start' : i === xTicks.length - 1 ? 'end' : 'middle'}
                fontSize={11}
                fill="var(--muted)"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {timeLabel(times[index] ?? '', range)}
              </text>
            ))}
            {single && paths[0]?.line ? (
              <path d={`${paths[0].line}L${x(count - 1).toFixed(1)},${y(0)}L${x(0).toFixed(1)},${y(0)}Z`} fill={series[0]?.color} opacity={0.1} />
            ) : null}
            {paths.map((path, i) => (
              <path key={path.id} d={path.line} fill="none" stroke={series[i]?.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            ))}
            {cursor === null
              ? series.map((s) =>
                  count > 0 ? <circle key={s.id} cx={x(count - 1)} cy={y(s.values[count - 1] ?? 0)} r={4} fill={s.color} stroke="var(--surface)" strokeWidth={2} /> : null,
                )
              : null}
            {cursor !== null ? (
              <g>
                <line x1={x(cursor)} x2={x(cursor)} y1={MARGIN.top} y2={MARGIN.top + height} stroke="var(--line-strong)" strokeWidth={1} />
                {series.map((s) => (
                  <circle key={s.id} cx={x(cursor)} cy={y(s.values[cursor] ?? 0)} r={4} fill={s.color} stroke="var(--surface)" strokeWidth={2} />
                ))}
              </g>
            ) : null}
          </svg>
        ) : null}
        {cursor !== null && cursorTime ? (
          <div
            role="status"
            className="pointer-events-none absolute top-1 z-10 min-w-36 max-w-64 rounded-md border border-line bg-raised px-2.5 py-2 shadow-pop"
            style={flip ? { right: width - tooltipLeft + 10 } : { left: tooltipLeft + 10 }}
          >
            <div className="nums mb-1 text-xs text-ink-3">{formatDateTime(cursorTime)}</div>
            <ul className="space-y-0.5">
              {series.map((s) => (
                <li key={s.id} className="flex items-center gap-1.5 text-[13px]">
                  <span aria-hidden className="h-0.5 w-3 shrink-0 rounded-full" style={{ background: s.color }} />
                  <span className="nums font-semibold text-ink">{formatCount(s.values[cursor] ?? 0)}</span>
                  <span className="truncate text-ink-3">{single ? unit : s.name}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** The same numbers as the chart, as a table: the accessible twin, newest first. */
export function HistoryTable({ times, series, range }: { times: string[]; series: ChartSeries[]; range: HistoryRange }) {
  const rows = times.map((time, index) => ({ time, index })).reverse();
  return (
    <div className="scroll-thin max-h-72 overflow-auto rounded-md border border-line">
      <table className="text-[13px]">
        <thead className="sticky top-0 bg-sunken text-left text-xs text-ink-3">
          <tr>
            <th scope="col" className="px-3 py-1.5 font-medium">
              Time
            </th>
            {series.map((s) => (
              <th key={s.id} scope="col" className="px-3 py-1.5 text-right font-medium">
                {s.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ time, index }) => (
            <tr key={time} className="border-t border-line">
              <th scope="row" className="nums whitespace-nowrap px-3 py-1 text-left font-normal text-ink-2">
                {range === '1h' || range === '24h' ? formatDateTime(time) : `${formatDay(time)}, ${formatShortTime(time)}`}
              </th>
              {series.map((s) => (
                <td key={s.id} className="nums px-3 py-1 text-right text-ink">
                  {formatCount(s.values[index] ?? 0)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface RankedItem {
  id: string;
  label: string;
  value: number;
  /** Shown after the value in secondary ink, for example "12.4 h". */
  note?: string;
}

/**
 * Ranked horizontal bars, largest first. One series, so one colour: the bar
 * length carries the value and the number sits at the tip.
 */
export function RankedBars({ items, unit, className }: { items: RankedItem[]; unit: string; className?: string }) {
  const max = Math.max(1, ...items.map((item) => item.value));
  return (
    <ol className={cx('space-y-1.5', className)}>
      {items.map((item) => (
        <li key={item.id} className="group grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] items-center gap-3 rounded px-1 py-0.5 hover:bg-hover sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
          <span className="truncate text-[13px] text-ink-2" title={item.label}>
            {item.label}
          </span>
          <span className="flex min-w-0 items-center gap-2" title={`${item.label}: ${formatCount(item.value)} ${unit}${item.note ? `, ${item.note}` : ''}`}>
            <span
              aria-hidden
              className="h-2.5 shrink-0 rounded-r-[4px]"
              style={{ width: `calc((100% - 7rem) * ${item.value / max})`, minWidth: item.value > 0 ? 2 : 0, background: 'var(--series-1)' }}
            />
            <span className="nums whitespace-nowrap text-[13px] font-medium text-ink">{formatCount(item.value)}</span>
            {item.note ? <span className="nums whitespace-nowrap text-xs text-ink-3">{item.note}</span> : null}
          </span>
        </li>
      ))}
    </ol>
  );
}
