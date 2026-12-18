import type { EventLevel, EventRecord } from '@audiostack/shared';
import { useMemo, useState } from 'react';
import { Link } from 'wouter';
import { api } from '../lib/api.ts';
import { useData } from '../lib/data.tsx';
import { formatDateTime, formatFull } from '../lib/format.ts';
import { useDocumentTitle, useQuery } from '../lib/hooks.ts';
import { stationOrder, type Tone } from '../lib/state.ts';
import { StatusBadge } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';
import { Select, TextInput } from '../ui/Field.tsx';
import { IconEvents, IconRefresh, IconSearch } from '../ui/icons.ts';
import { Alert, Card, EmptyState, PageHeader, Spinner } from '../ui/misc.tsx';

const LEVEL_TONE: Record<EventLevel, Tone> = { info: 'info', warning: 'warning', error: 'critical' };
const LEVEL_LABEL: Record<EventLevel, string> = { info: 'Info', warning: 'Warning', error: 'Error' };
type LevelFilter = 'all' | EventLevel | 'problems';

export function EventsPage() {
  useDocumentTitle('Events');
  const { stations } = useData();
  const [stationId, setStationId] = useState('');
  const [level, setLevel] = useState<LevelFilter>('all');
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(200);

  const key = `?limit=${limit}${stationId ? `&stationId=${encodeURIComponent(stationId)}` : ''}`;
  const query = useQuery((signal) => api.get<EventRecord[]>(`/events${key}`, { signal }), [key], { refreshMs: 10_000 });
  const stationById = useMemo(() => new Map(stations.map((s) => [s.id, s])), [stations]);

  const events = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (query.data ?? []).filter((event) => {
      if (level === 'problems' ? event.level === 'info' : level !== 'all' && event.level !== level) return false;
      if (!needle) return true;
      return event.message.toLowerCase().includes(needle) || event.type.toLowerCase().includes(needle);
    });
  }, [query.data, level, search]);

  const filtered = level !== 'all' || search.trim() !== '';

  return (
    <>
      <PageHeader title="Events" description="What happened: failovers, studio connections, configuration changes." />

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Select
          aria-label="Station"
          value={stationId}
          onChange={setStationId}
          options={[{ value: '', label: 'All stations' }, ...stationOrder(stations).map((s) => ({ value: s.id, label: s.name }))]}
          className="w-auto max-w-56"
        />
        <Select<LevelFilter>
          aria-label="Level"
          value={level}
          onChange={setLevel}
          options={[
            { value: 'all', label: 'All levels' },
            { value: 'problems', label: 'Warnings and errors' },
            { value: 'error', label: 'Errors only' },
            { value: 'warning', label: 'Warnings only' },
            { value: 'info', label: 'Info only' },
          ]}
          className="w-auto"
        />
        <div className="relative min-w-40 flex-1 sm:max-w-64">
          <IconSearch aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
          <TextInput aria-label="Search events" value={search} onChange={setSearch} placeholder="Search" className="pl-8" type="search" />
        </div>
        <Button icon={<IconRefresh />} onClick={() => void query.reload()} className="ml-auto">
          Refresh
        </Button>
      </div>

      <Card>
        {query.error && !query.data ? (
          <div className="p-4">
            <Alert tone="critical">{query.error}</Alert>
          </div>
        ) : query.loading ? (
          <Spinner />
        ) : events.length === 0 ? (
          <EmptyState icon={<IconEvents />} title={filtered ? 'No events match these filters' : 'No events yet'}>
            {filtered ? 'Try another level or clear the search.' : 'Events appear here when a studio connects, a station fails over or a setting changes.'}
          </EmptyState>
        ) : (
          <div className="scroll-thin overflow-x-auto">
            <table className="min-w-[40rem] text-sm">
              <thead className="text-left text-xs text-ink-3">
                <tr className="border-b border-line">
                  <th scope="col" className="px-4 py-2 font-medium">Time</th>
                  <th scope="col" className="px-2 py-2 font-medium">Level</th>
                  <th scope="col" className="px-2 py-2 font-medium">Station</th>
                  <th scope="col" className="px-4 py-2 font-medium">What happened</th>
                </tr>
              </thead>
              <tbody>
                {events.map((event) => {
                  const station = event.stationId ? stationById.get(event.stationId) : undefined;
                  return (
                    <tr key={event.id} className="border-b border-line align-top last:border-0 hover:bg-hover">
                      <td className="nums whitespace-nowrap px-4 py-2 text-ink-2" title={formatFull(event.time)}>
                        {formatDateTime(event.time)}
                      </td>
                      <td className="px-2 py-2">
                        <StatusBadge tone={LEVEL_TONE[event.level]} size="sm">
                          {LEVEL_LABEL[event.level]}
                        </StatusBadge>
                      </td>
                      <td className="max-w-40 truncate px-2 py-2">
                        {station ? (
                          <Link href={`/stations/${station.id}`} className="text-ink hover:underline">
                            {station.name}
                          </Link>
                        ) : (
                          <span className="text-ink-3">{event.stationId ? 'Deleted station' : 'System'}</span>
                        )}
                      </td>
                      <td className="px-4 py-2">
                        <span className="text-ink">{event.message}</span>
                        <span className="ml-2 whitespace-nowrap font-mono text-xs text-ink-3">{event.type}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {query.data && query.data.length >= limit ? (
        <div className="mt-3 flex justify-center">
          <Button onClick={() => setLimit((n) => n + 300)}>Show older events</Button>
        </div>
      ) : null}
    </>
  );
}
