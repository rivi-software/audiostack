import { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api.ts';
import { cx } from '../../lib/cx.ts';
import { useQuery } from '../../lib/hooks.ts';
import { Button } from '../../ui/Button.tsx';
import { Toggle } from '../../ui/Field.tsx';
import { IconRefresh } from '../../ui/icons.ts';
import { Alert, Card, CardHeader, CopyButton, Spinner } from '../../ui/misc.tsx';
import { useDraft } from './draft.ts';

const BOX = 'scroll-thin h-[28rem] overflow-auto rounded-md border border-line bg-sunken p-3 font-mono text-xs leading-relaxed text-ink-2';

function LogView({ stationId }: { stationId: string }) {
  const [follow, setFollow] = useState(true);
  const query = useQuery((signal) => api.get<{ lines: string[] }>(`/stations/${stationId}/logs`, { signal }), [stationId], { refreshMs: follow ? 3000 : undefined });
  const box = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  const lines = query.data?.lines ?? [];

  // Stay at the newest line unless the reader scrolled up.
  useEffect(() => {
    const el = box.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [lines.length, query.data]);

  return (
    <Card>
      <CardHeader
        title="Station log"
        description="The newest lines from this station's audio process."
        actions={
          <>
            <Toggle compact label="Refresh automatically" checked={follow} onChange={setFollow} />
            <span className="text-[13px] text-ink-3">Auto-refresh</span>
            <Button size="sm" icon={<IconRefresh />} onClick={() => void query.reload()} loading={query.refreshing && !follow}>
              Refresh
            </Button>
            <CopyButton text={lines.join('\n')} label="Copy" />
          </>
        }
      />
      <div className="p-4">
        {query.error ? (
          <Alert tone="critical" className="mb-3">
            {query.error}
          </Alert>
        ) : null}
        {query.loading ? (
          <Spinner />
        ) : lines.length === 0 ? (
          <p className="py-6 text-center text-sm text-ink-3">No log lines yet. They appear once the station has started.</p>
        ) : (
          <pre
            ref={box}
            tabIndex={0}
            aria-label="Station log"
            onScroll={(event) => {
              const el = event.currentTarget;
              pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            }}
            className={cx(BOX, 'whitespace-pre-wrap break-words')}
          >
            {lines.join('\n')}
          </pre>
        )}
      </div>
    </Card>
  );
}

function ScriptView({ stationId }: { stationId: string }) {
  const query = useQuery((signal) => api.get<string>(`/stations/${stationId}/script`, { signal }), [stationId]);
  return (
    <Card>
      <CardHeader
        title="Generated script"
        description="The Liquidsoap script the engine runs for this station, made from the saved settings. For troubleshooting; it cannot be edited here."
        actions={query.data ? <CopyButton text={query.data} label="Copy" /> : null}
      />
      <div className="p-4">
        {query.error ? <Alert tone="critical">{query.error}</Alert> : query.loading ? <Spinner /> : (
          <pre tabIndex={0} aria-label="Generated script" className={cx(BOX, 'whitespace-pre')}>
            {query.data}
          </pre>
        )}
      </div>
    </Card>
  );
}

export function LogsTab() {
  const { station } = useDraft();
  const [view, setView] = useState<'log' | 'script'>('log');
  return (
    <div className="space-y-3">
      <div role="group" aria-label="What to show" className="inline-flex rounded-md border border-line-strong bg-raised p-0.5">
        {(
          [
            ['log', 'Log'],
            ['script', 'Generated script'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={view === id}
            onClick={() => setView(id)}
            className={cx('h-7 cursor-pointer rounded px-3 text-[13px] font-medium transition-colors', view === id ? 'bg-hover text-ink' : 'text-ink-3 hover:text-ink')}
          >
            {label}
          </button>
        ))}
      </div>
      {view === 'log' ? <LogView stationId={station.id} /> : <ScriptView stationId={station.id} />}
    </div>
  );
}
