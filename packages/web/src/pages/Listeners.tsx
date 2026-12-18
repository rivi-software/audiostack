import { CODEC_INFO, type CurrentListener, type HistoryRange, type ListenerHistory, type ListenerSummary, type Station } from '@audiostack/shared';
import { useMemo, useState } from 'react';
import { HistoryTable, LineChart, RankedBars, seriesColor, type ChartSeries } from '../components/Charts.tsx';
import { api } from '../lib/api.ts';
import { cx } from '../lib/cx.ts';
import { useData } from '../lib/data.tsx';
import { formatCount, formatDateTime, formatDecimal, formatDuration } from '../lib/format.ts';
import { useDocumentTitle, useQuery } from '../lib/hooks.ts';
import { useLive } from '../lib/live.tsx';
import { stationOrder } from '../lib/state.ts';
import { Button } from '../ui/Button.tsx';
import { Select } from '../ui/Field.tsx';
import { IconChart, IconListeners, IconTable } from '../ui/icons.ts';
import { Alert, Card, CardHeader, EmptyState, PageHeader, Spinner, StatTile } from '../ui/misc.tsx';

const RANGES: { id: HistoryRange; label: string }[] = [
  { id: '1h', label: 'Last hour' },
  { id: '24h', label: '24 hours' },
  { id: '7d', label: '7 days' },
  { id: '30d', label: '30 days' },
];

/** Series colours stop at eight. Everything after the seventh entity is summed into one "Other" line. */
function foldSeries(all: ChartSeries[]): ChartSeries[] {
  if (all.length <= 8) return all;
  const kept = all.slice(0, 7);
  const rest = all.slice(7);
  const length = Math.max(0, ...rest.map((s) => s.values.length));
  const values = Array.from({ length }, (_, i) => rest.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
  return [...kept, { id: 'other', name: `Other (${rest.length})`, color: seriesColor(-1), values }];
}

function sum(lists: number[][]): number[] {
  const length = Math.max(0, ...lists.map((l) => l.length));
  return Array.from({ length }, (_, i) => lists.reduce((total, l) => total + (l[i] ?? 0), 0));
}

/**
 * One line per station (all stations) or per stream (one station). The colour
 * slot is the entity's fixed position, so a filter never repaints a line.
 */
function buildSeries(history: ListenerHistory, stations: Station[], stationId: string): ChartSeries[] {
  const ordered = stationOrder(stations);
  if (!stationId) {
    const series: ChartSeries[] = [];
    ordered.forEach((station, slot) => {
      const own = history.series.filter((s) => s.stationId === station.id);
      if (own.length === 0) return;
      const total = own.find((s) => s.streamId === null);
      series.push({ id: station.id, name: station.name, color: seriesColor(slot), values: total ? total.values : sum(own.map((s) => s.values)) });
    });
    return foldSeries(series);
  }
  const station = ordered.find((s) => s.id === stationId);
  const own = history.series.filter((s) => s.stationId === stationId);
  const perStream = own.filter((s) => s.streamId !== null);
  if (perStream.length === 0) {
    const total = own.find((s) => s.streamId === null);
    return total ? [{ id: stationId, name: station?.name ?? 'Station', color: seriesColor(0), values: total.values }] : [];
  }
  const series: ChartSeries[] = [];
  (station?.streams ?? []).forEach((stream, slot) => {
    const match = perStream.find((s) => s.streamId === stream.id);
    if (match) series.push({ id: stream.id, name: stream.name, color: seriesColor(slot), values: match.values });
  });
  // Streams that were deleted since still have history.
  const known = new Set((station?.streams ?? []).map((s) => s.id));
  const removed = perStream.filter((s) => s.streamId !== null && !known.has(s.streamId));
  if (removed.length > 0) series.push({ id: 'removed', name: 'Removed streams', color: seriesColor(-1), values: sum(removed.map((s) => s.values)) });
  return foldSeries(series);
}

function CurrentTable({ listeners, stations }: { listeners: CurrentListener[]; stations: Station[] }) {
  const stationById = new Map(stations.map((s) => [s.id, s]));
  const rows = [...listeners].sort((a, b) => b.connectedSec - a.connectedSec);
  const shown = rows.slice(0, 200);
  return (
    <>
      <div className="scroll-thin max-h-[26rem] overflow-auto">
        <table className="min-w-[42rem] text-sm">
          <thead className="sticky top-0 z-10 bg-surface text-left text-xs text-ink-3">
            <tr className="border-b border-line">
              <th scope="col" className="px-4 py-2 font-medium">Station</th>
              <th scope="col" className="px-2 py-2 font-medium">Stream</th>
              <th scope="col" className="px-2 py-2 font-medium">Type</th>
              <th scope="col" className="px-2 py-2 font-medium">Player</th>
              <th scope="col" className="px-2 py-2 font-medium">Address</th>
              <th scope="col" className="px-4 py-2 text-right font-medium">Listening for</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((listener, index) => {
              const station = stationById.get(listener.stationId);
              const stream = station?.streams.find((s) => s.id === listener.streamId);
              return (
                <tr key={`${listener.stationId}-${listener.streamId}-${listener.ip}-${index}`} className="border-b border-line last:border-0 hover:bg-hover">
                  <td className="max-w-40 truncate px-4 py-1.5 text-ink">{station?.name ?? 'Deleted station'}</td>
                  <td className="max-w-40 truncate px-2 py-1.5 text-ink-2">{stream?.name ?? '-'}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-ink-2">
                    {listener.protocol === 'hls' ? 'HLS' : 'Icecast'} · {CODEC_INFO[listener.codec]?.label ?? listener.codec}
                  </td>
                  <td className="max-w-48 truncate px-2 py-1.5 text-ink-2" title={listener.userAgent}>
                    {listener.client || 'Unknown'}
                  </td>
                  <td className="nums whitespace-nowrap px-2 py-1.5 font-mono text-[13px] text-ink-2">{listener.ip}</td>
                  <td className="nums whitespace-nowrap px-4 py-1.5 text-right text-ink">{formatDuration(listener.connectedSec)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {rows.length > shown.length ? <p className="border-t border-line px-4 py-2 text-[13px] text-ink-3">Showing the {shown.length} longest sessions of {formatCount(rows.length)}.</p> : null}
    </>
  );
}

export function ListenersPage() {
  useDocumentTitle('Listeners');
  const { stations } = useData();
  const { snapshot } = useLive();
  const [range, setRange] = useState<HistoryRange>('24h');
  const [stationId, setStationId] = useState('');
  const [view, setView] = useState<'chart' | 'table'>('chart');

  const key = `?range=${range}${stationId ? `&stationId=${encodeURIComponent(stationId)}` : ''}`;
  const history = useQuery(async (signal) => ({ key, data: await api.get<ListenerHistory>(`/listeners/history${key}`, { signal }) }), [key], { refreshMs: 60_000 });
  const summary = useQuery(async (signal) => ({ key, data: await api.get<ListenerSummary>(`/listeners/summary${key}`, { signal }) }), [key], { refreshMs: 60_000 });
  const current = useQuery((signal) => api.get<CurrentListener[]>('/listeners/current', { signal }), [], { refreshMs: 10_000 });

  const ordered = stationOrder(stations);
  const station = ordered.find((s) => s.id === stationId);
  const series = useMemo(() => (history.data ? buildSeries(history.data.data, stations, stationId) : []), [history.data, stations, stationId]);
  // While another range or station loads, the previous numbers stay on screen, dimmed.
  const historyStale = history.data !== undefined && history.data.key !== key;
  const summaryStale = summary.data !== undefined && summary.data.key !== key;

  const now = stationId ? (snapshot?.listeners[stationId]?.total ?? 0) : Object.values(snapshot?.listeners ?? {}).reduce((total, entry) => total + entry.total, 0);
  const stats = summary.data?.data;
  const listeners = (current.data ?? []).filter((l) => !stationId || l.stationId === stationId);
  const rangeLabel = RANGES.find((r) => r.id === range)?.label.toLowerCase() ?? range;
  const stationById = new Map(stations.map((s) => [s.id, s]));
  const maxHours = Math.max(0.001, ...(stats?.byStream ?? []).map((row) => row.hours));

  return (
    <>
      <PageHeader title="Listeners" description="Who is listening now, and how that changed over time. Detailed analysis lives in PostHog." />

      {/* One filter row scopes everything below it. */}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div role="group" aria-label="Period" className="inline-flex rounded-md border border-line-strong bg-raised p-0.5">
          {RANGES.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={range === option.id}
              onClick={() => setRange(option.id)}
              className={cx('h-7 cursor-pointer whitespace-nowrap rounded px-2.5 text-[13px] font-medium transition-colors', range === option.id ? 'bg-hover text-ink' : 'text-ink-3 hover:text-ink')}
            >
              {option.label}
            </button>
          ))}
        </div>
        <Select
          aria-label="Station"
          value={stationId}
          onChange={setStationId}
          options={[{ value: '', label: 'All stations' }, ...ordered.map((s) => ({ value: s.id, label: s.name }))]}
          className="w-auto max-w-56"
        />
      </div>

      <div className={cx('mb-4 grid grid-cols-2 gap-3 transition-opacity md:grid-cols-3 xl:grid-cols-6', summaryStale && 'opacity-50')}>
        <StatTile label="Listening now" value={snapshot ? formatCount(now) : '-'} sub={station ? station.name : 'All stations'} />
        <StatTile label="Peak" value={stats ? formatCount(stats.peakListeners) : '-'} sub={stats?.peakAt ? formatDateTime(stats.peakAt) : `In the ${rangeLabel}`} />
        <StatTile label="Sessions" value={stats ? formatCount(stats.sessions) : '-'} sub="In this period" />
        <StatTile label="Unique listeners" value={stats ? formatCount(stats.uniqueListeners) : '-'} sub="Distinct devices" />
        <StatTile label="Listening hours" value={stats ? formatCount(stats.listeningHours) : '-'} sub="Total time" />
        <StatTile label="Average session" value={stats ? formatDuration(stats.avgSessionSec) : '-'} sub="Per session" />
      </div>
      {summary.error ? (
        <Alert tone="critical" className="mb-4">
          {summary.error}
        </Alert>
      ) : null}

      <Card className="mb-4">
        <CardHeader
          icon={<IconChart />}
          title="Listeners over time"
          description={station ? `${station.name}, one line per stream.` : ordered.length > 1 ? 'One line per station.' : 'All streams together.'}
          actions={
            <Button size="sm" icon={view === 'chart' ? <IconTable /> : <IconChart />} onClick={() => setView(view === 'chart' ? 'table' : 'chart')} aria-pressed={view === 'table'}>
              {view === 'chart' ? 'Show as table' : 'Show as chart'}
            </Button>
          }
        />
        <div className={cx('p-4 transition-opacity', historyStale && 'opacity-50')}>
          {history.error && !history.data ? (
            <Alert tone="critical">{history.error}</Alert>
          ) : history.loading ? (
            <Spinner />
          ) : !history.data || series.length === 0 || history.data.data.times.length === 0 ? (
            <EmptyState icon={<IconChart />} title="No listener history for this period">
              History builds up from the moment a station is on air.
            </EmptyState>
          ) : view === 'chart' ? (
            <LineChart times={history.data.data.times} series={series} range={history.data.data.range} unit="listeners" />
          ) : (
            <HistoryTable times={history.data.data.times} series={series} range={history.data.data.range} />
          )}
        </div>
      </Card>

      <div className="mb-4 grid gap-4 lg:grid-cols-2">
        <Card className={cx('transition-opacity', summaryStale && 'opacity-50')}>
          <CardHeader title="Top players" description={`Sessions by player or app, ${rangeLabel}.`} />
          <div className="p-4">
            {!stats ? (
              <Spinner />
            ) : stats.topClients.length === 0 ? (
              <p className="py-4 text-center text-sm text-ink-3">No sessions in this period.</p>
            ) : (
              <RankedBars
                unit="sessions"
                items={stats.topClients.slice(0, 10).map((row) => ({ id: row.client, label: row.client || 'Unknown', value: row.sessions, note: `${formatDecimal(row.hours, 1)} h` }))}
              />
            )}
          </div>
        </Card>

        <Card className={cx('transition-opacity', summaryStale && 'opacity-50')}>
          <CardHeader title="By stream" description={`Sessions and listening hours per stream, ${rangeLabel}.`} />
          {!stats ? (
            <Spinner />
          ) : stats.byStream.length === 0 ? (
            <p className="p-4 py-8 text-center text-sm text-ink-3">No sessions in this period.</p>
          ) : (
            <div className="scroll-thin overflow-x-auto">
              <table className="min-w-[26rem] text-sm">
                <thead className="text-left text-xs text-ink-3">
                  <tr className="border-b border-line">
                    <th scope="col" className="px-4 py-2 font-medium">Stream</th>
                    <th scope="col" className="px-2 py-2 text-right font-medium">Sessions</th>
                    <th scope="col" className="w-2/5 px-4 py-2 font-medium">Listening hours</th>
                  </tr>
                </thead>
                <tbody>
                  {[...stats.byStream]
                    .sort((a, b) => b.hours - a.hours)
                    .map((row) => {
                      const rowStation = stationById.get(row.stationId);
                      const stream = rowStation?.streams.find((s) => s.id === row.streamId);
                      return (
                        <tr key={`${row.stationId}-${row.streamId}`} className="border-b border-line last:border-0">
                          <th scope="row" className="max-w-52 px-4 py-1.5 text-left font-normal">
                            <span className="block truncate text-ink">{stream?.name ?? 'Removed stream'}</span>
                            <span className="block truncate text-xs text-ink-3">{rowStation?.name ?? 'Deleted station'}</span>
                          </th>
                          <td className="nums px-2 py-1.5 text-right text-ink">{formatCount(row.sessions)}</td>
                          <td className="px-4 py-1.5">
                            <span className="flex items-center gap-2">
                              <span aria-hidden className="h-2 shrink-0 rounded-r-[4px]" style={{ width: `calc((100% - 3.5rem) * ${row.hours / maxHours})`, minWidth: row.hours > 0 ? 2 : 0, background: 'var(--series-1)' }} />
                              <span className="nums whitespace-nowrap text-ink">{formatDecimal(row.hours, 1)}</span>
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      <Card>
        <CardHeader icon={<IconListeners />} title="Listening now" description={`${formatCount(listeners.length)} ${listeners.length === 1 ? 'connection' : 'connections'}${station ? ` on ${station.name}` : ''}. Updates every few seconds.`} />
        {current.error && !current.data ? (
          <div className="p-4">
            <Alert tone="critical">{current.error}</Alert>
          </div>
        ) : current.loading ? (
          <Spinner />
        ) : listeners.length === 0 ? (
          <EmptyState icon={<IconListeners />} title="Nobody is listening right now" />
        ) : (
          <CurrentTable listeners={listeners} stations={stations} />
        )}
      </Card>
    </>
  );
}
