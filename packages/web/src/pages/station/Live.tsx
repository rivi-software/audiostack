import { FALLBACK_SOURCE, describeStreamFormat, type Input, type InputStatus, type LiveStatus, type Station, type StationRuntime } from '@audiostack/shared';
import { useState } from 'react';
import { Link } from 'wouter';
import { LevelMeter, MeterLegend } from '../../components/LevelMeter.tsx';
import { api, errorMessage } from '../../lib/api.ts';
import { cx } from '../../lib/cx.ts';
import { formatAgo, formatCount, formatDecimal, formatDuration } from '../../lib/format.ts';
import { useLive, useStationListeners, useStationRuntime } from '../../lib/live.tsx';
import { sourceName, stationState } from '../../lib/state.ts';
import { Fact, StatusBadge, ToneIcon } from '../../ui/Badge.tsx';
import { Button } from '../../ui/Button.tsx';
import { ConfirmDialog } from '../../ui/Dialog.tsx';
import { IconAuto, IconCable, IconCheck, IconEmergency, IconRestart } from '../../ui/icons.ts';
import { Alert, Card, CardHeader, Stat } from '../../ui/misc.tsx';
import { useToast } from '../../ui/Toast.tsx';
import { useDraft } from './draft.ts';

function SourceControl({ station, live }: { station: Station; live: LiveStatus | null }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const selected = live ? (live.mode === 'forced' && live.forced ? live.forced : 'auto') : null;

  const choose = async (source: string, label: string) => {
    setBusy(source);
    try {
      await api.post(`/stations/${station.id}/source`, { source });
      toast({
        tone: 'good',
        title: source === 'auto' ? 'Automatic selection is on' : `Preferring ${label}`,
        body: source === 'auto' ? 'The first healthy input is on air.' : 'Applied live. If it is not available, automatic selection continues.',
      });
    } catch (cause) {
      toast({ tone: 'critical', title: 'Could not change the source', body: errorMessage(cause) });
    } finally {
      setBusy(null);
    }
  };

  const options = [
    { id: 'auto', label: 'Automatic', note: 'First healthy input', icon: <IconAuto /> },
    ...station.inputs
      .filter((input) => input.enabled)
      .map((input) => {
        const status = live?.inputs.find((i) => i.id === input.id);
        return { id: input.id, label: input.name, note: !status ? 'No data' : status.ready ? 'Ready' : status.connected ? 'Not ready' : 'Not connected', icon: <IconCable /> };
      }),
    { id: FALLBACK_SOURCE, label: 'Emergency file', note: station.fallback ? 'Ready' : 'No file uploaded', icon: <IconEmergency /> },
  ];

  const forcedUnavailable = live && live.mode === 'forced' && live.forced && live.active !== live.forced;

  return (
    <Card>
      <CardHeader title="Source" description="Pick what goes on air. A choice here applies at once and survives a restart." />
      <div className="p-4">
        <div role="group" aria-label="Source selection" className="flex flex-wrap gap-2">
          {options.map((option) => {
            const isSelected = selected === option.id;
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={isSelected}
                disabled={!live || busy !== null}
                onClick={() => void choose(option.id, option.label)}
                className={cx(
                  'flex min-w-36 flex-1 cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors sm:flex-none',
                  'disabled:cursor-not-allowed disabled:opacity-60',
                  isSelected ? 'tint-accent border-accent' : 'border-line-strong bg-raised hover:bg-hover',
                )}
              >
                <span aria-hidden className="inline-flex text-ink-3 [&>svg]:size-4">
                  {isSelected ? <IconCheck className="text-accent-ink" /> : option.icon}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-ink">{option.label}</span>
                  <span className="block truncate text-xs text-ink-3">{isSelected ? (option.id === 'auto' ? 'Selected' : 'Preferred') : option.note}</span>
                </span>
              </button>
            );
          })}
        </div>
        {!live ? (
          <p className="mt-3 text-[13px] text-ink-3">The station is not running, so the source cannot be changed.</p>
        ) : forcedUnavailable ? (
          <Alert tone="warning" className="mt-3">
            {sourceName(station, live.forced)} is preferred but not available, so {sourceName(station, live.active).toLowerCase()} is on air. It takes over as soon as it is ready.
          </Alert>
        ) : (
          <p className="mt-3 text-[13px] text-ink-3">
            A preferred source stays on air while it is available. If it fails, the station falls back automatically: inputs in order, then the emergency file.
          </p>
        )}
      </div>
    </Card>
  );
}

function InputCard({ input, status, onAir, station, stale, position }: { input: Input; status: InputStatus | undefined; onAir: boolean; station: Station; stale: boolean; position: number }) {
  const connected = status?.connected ?? false;
  return (
    <Card as="article" className={cx(onAir && 'border-good/60')}>
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h3 className="truncate text-[15px]">{input.name}</h3>
          <p className="nums text-[13px] text-ink-3">
            Priority {position} · UDP port {input.port}
          </p>
        </div>
        {onAir ? (
          <StatusBadge tone="good">On air</StatusBadge>
        ) : (
          <StatusBadge tone={!status ? 'neutral' : status.ready ? 'info' : connected ? 'warning' : 'critical'}>
            {!status ? 'No data' : status.ready ? 'Standby' : connected ? 'Not ready' : 'Not connected'}
          </StatusBadge>
        )}
      </div>
      <div className={cx('space-y-3 p-4', stale && 'opacity-60')}>
        {status ? (
          <>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              <Fact ok={status.connected} yes="Studio connected" no="Studio not connected" />
              {status.connected ? <Fact ok={!status.silent} yes="Audio present" no="Silent" warn /> : null}
              {status.connected ? <Fact ok={status.ready} yes="Ready for air" no={status.silent ? 'Held back: silent' : 'Filling buffer'} warn /> : null}
            </div>
            <LevelMeter
              label={input.name}
              rms={status.rms}
              peak={status.peak}
              thresholdDb={station.silence.enabled ? station.silence.thresholdDb : undefined}
              scale
              stale={stale}
            />
            {status.connected ? (
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
                <Stat label="Sender" className="col-span-2" title="Address the studio encoder connects from">
                  {status.srt?.peer || '-'}
                </Stat>
                <Stat label="Round trip" title="SRT round-trip time between the studio and this server">
                  {status.srt?.rttMs != null ? `${formatDecimal(status.srt.rttMs, 1)} ms` : '-'}
                </Stat>
                <Stat label="SRT latency" title="Latency agreed between sender and server">
                  {status.srt?.latencyMs != null ? `${Math.round(status.srt.latencyMs)} ms` : '-'}
                </Stat>
                <Stat label="Dropped packets" title="Packets that arrived too late to be played, since this connection started">
                  {status.srt?.droppedPackets != null ? formatCount(status.srt.droppedPackets) : '-'}
                </Stat>
                <Stat label="SRT buffer" title="Audio waiting in the SRT receive buffer">
                  {status.srt?.receiveBufferMs != null ? `${Math.round(status.srt.receiveBufferMs)} ms` : '-'}
                </Stat>
                <Stat label="Input buffer" title="Audio held in the station's input buffer">
                  {formatDecimal(status.bufferSec, 2)} s
                </Stat>
                <Stat label="Clock correction" title="Playback speed adjustment that follows the studio clock, in parts per million">
                  {status.driftPpm > 0 ? '+' : ''}
                  {formatDecimal(status.driftPpm, 0)} ppm
                </Stat>
              </dl>
            ) : (
              <p className="text-[13px] text-ink-3">Waiting for the studio encoder to connect on UDP port {input.port}.</p>
            )}
          </>
        ) : (
          <p className="text-[13px] text-ink-3">No status for this input. It appears once the station is running with this input saved.</p>
        )}
      </div>
    </Card>
  );
}

function Outputs({ station, live, byStream }: { station: Station; live: LiveStatus | null; byStream: Map<string, number> }) {
  const streams = station.streams.filter((s) => s.enabled);
  const hlsAge = live?.hls.lastUpdateAgeSec ?? null;
  const hlsWriting = Boolean(live?.hls.enabled) && hlsAge !== null && hlsAge < station.hls.segmentDuration * 3 + 2;
  return (
    <Card>
      <CardHeader title="Outputs" description="Where the program goes, and how many are listening." />
      {streams.length === 0 ? (
        <p className="p-4 text-sm text-ink-3">
          This station has no enabled streams. Add one on the{' '}
          <Link href={`/stations/${station.id}/streams`} className="text-accent-ink underline">
            Streams
          </Link>{' '}
          tab.
        </p>
      ) : (
        <div className="scroll-thin overflow-x-auto">
          <table className="min-w-[34rem] text-sm">
            <thead className="text-left text-xs text-ink-3">
              <tr className="border-b border-line">
                <th scope="col" className="px-4 py-2 font-medium">Stream</th>
                <th scope="col" className="px-2 py-2 font-medium">Format</th>
                <th scope="col" className="px-2 py-2 font-medium">Output</th>
                <th scope="col" className="px-2 py-2 font-medium">State</th>
                <th scope="col" className="px-4 py-2 text-right font-medium">Listeners</th>
              </tr>
            </thead>
            <tbody>
              {streams.map((stream) => {
                const icecast = live?.icecast.find((o) => o.streamId === stream.id);
                const running = stream.output === 'icecast' ? icecast?.connected === true : hlsWriting && (live?.hls.variants.length ?? 0) > 0;
                return (
                  <tr key={stream.id} className="border-b border-line last:border-0">
                    <th scope="row" className="max-w-48 truncate px-4 py-2 text-left font-medium text-ink">{stream.name}</th>
                    <td className="whitespace-nowrap px-2 py-2 text-ink-2">{describeStreamFormat(stream.codec, stream.bitrate)}</td>
                    <td className="whitespace-nowrap px-2 py-2 font-mono text-[13px] text-ink-2">{stream.output === 'icecast' ? stream.mount : 'HLS'}</td>
                    <td className="whitespace-nowrap px-2 py-2">
                      {!live ? (
                        <span className="text-[13px] text-ink-3">No data</span>
                      ) : stream.output === 'icecast' ? (
                        <Fact ok={running} yes="Connected to Icecast" no={icecast ? 'Not connected to Icecast' : 'Not running yet'} />
                      ) : (
                        <Fact ok={running} yes="Writing segments" no={live.hls.enabled ? 'Stalled' : 'Not running yet'} />
                      )}
                    </td>
                    <td className="nums px-4 py-2 text-right text-ink">{formatCount(byStream.get(stream.id) ?? 0)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function ProcessCard({ station, runtime }: { station: Station; runtime: StationRuntime | null }) {
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const inSync = runtime ? runtime.runningHash !== null && runtime.runningHash === runtime.desiredHash : null;
  const stateText: Record<string, string> = { running: 'Running', starting: 'Starting', crashed: 'Stopped unexpectedly, restarting', invalid: 'Configuration rejected', stopped: 'Stopped' };

  const restart = async () => {
    try {
      await api.post(`/stations/${station.id}/restart`);
      toast({ tone: 'good', title: 'Restarting', body: 'The station is back in a few seconds.' });
      setConfirm(false);
    } catch (cause) {
      toast({ tone: 'critical', title: 'Could not restart', body: errorMessage(cause) });
    }
  };

  return (
    <Card>
      <CardHeader
        title="Station process"
        description="One audio process runs this station."
        actions={
          <Button size="sm" icon={<IconRestart />} onClick={() => setConfirm(true)} disabled={!station.enabled}>
            Restart
          </Button>
        }
      />
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 p-4 sm:grid-cols-4">
        <Stat label="State">{runtime ? (stateText[runtime.state] ?? runtime.state) : 'No data'}</Stat>
        <Stat label="Running for">{runtime?.live ? formatDuration(runtime.live.uptimeSec) : '-'}</Stat>
        <Stat label="Unplanned restarts" title="Since the engine itself started">{runtime ? formatCount(runtime.restarts) : '-'}</Stat>
        <Stat label="Started">{runtime?.startedAt ? formatAgo(runtime.startedAt) : '-'}</Stat>
      </dl>
      {inSync === false && runtime?.state !== 'invalid' ? (
        <p className="border-t border-line px-4 py-2.5 text-[13px] text-ink-2">The saved configuration is newer than the one running. It is applied on the next restart.</p>
      ) : null}
      <ConfirmDialog open={confirm} onClose={() => setConfirm(false)} onConfirm={restart} title={`Restart ${station.name}?`} confirmLabel="Restart station">
        <p>The station process stops and starts again. This takes a few seconds.</p>
        <p>
          {station.icecastFallback && station.fallback
            ? 'Icecast listeners stay connected and hear the emergency file meanwhile. HLS listeners hear a short gap.'
            : 'Listeners are disconnected or hear a gap until it is back.'}
        </p>
      </ConfirmDialog>
    </Card>
  );
}

export function LiveTab() {
  const { station } = useDraft();
  const { snapshot, connection } = useLive();
  const runtime = useStationRuntime(station.id);
  const listeners = useStationListeners(station.id);
  const live = runtime?.live ?? null;
  const stale = connection === 'lost';
  const state = stationState(station, runtime, snapshot?.engineOk ?? true, snapshot !== null);
  const enabledInputs = station.inputs.filter((input) => input.enabled);
  const showError = runtime?.error && (runtime.state === 'invalid' || runtime.state === 'crashed');

  return (
    <div className="space-y-4">
      <Card className={cx(stale && 'opacity-70')}>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3 p-4">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <ToneIcon tone={state.tone} className="size-9" />
            <div className="min-w-0">
              <p className="text-lg font-semibold leading-tight text-ink">{state.label}</p>
              <p className="text-sm text-ink-2">{state.detail}</p>
            </div>
          </div>
          {live?.nowPlaying && (live.nowPlaying.title || live.nowPlaying.artist) ? (
            <div className="w-full min-w-0 sm:w-auto sm:max-w-[50%]">
              <p className="text-xs text-ink-3">Now playing</p>
              <p className="truncate text-sm text-ink">{[live.nowPlaying.artist, live.nowPlaying.title].filter(Boolean).join(' - ')}</p>
            </div>
          ) : null}
        </div>
      </Card>

      {state.notice ? <Alert tone="warning" title="Last change not applied">{state.notice}</Alert> : null}
      {showError ? (
        <Alert tone="critical" title={runtime?.state === 'invalid' ? 'The engine rejected the configuration' : 'The station process stopped'}>
          <pre className="scroll-thin mt-1 max-h-40 overflow-auto whitespace-pre-wrap font-mono text-xs">{runtime?.error}</pre>
        </Alert>
      ) : null}
      {station.fallback === null ? (
        <Alert
          tone="critical"
          title="No emergency file"
          actions={
            <Link href={`/stations/${station.id}/emergency`} className="inline-flex h-7 items-center rounded-md border border-line-strong bg-raised px-2.5 text-[13px] font-medium text-ink hover:bg-hover">
              Upload a file
            </Link>
          }
        >
          If every input fails, this station broadcasts silence. Upload an emergency file so listeners hear something instead.
        </Alert>
      ) : null}

      {station.enabled ? (
        <>
          <SourceControl station={station} live={live} />

          <Card>
            <CardHeader title="Program" description="The signal that goes to every output." />
            <div className="space-y-3 p-4">
              <LevelMeter
                label="Program"
                rms={live?.program.rms ?? null}
                peak={live?.program.peak ?? null}
                thresholdDb={station.silence.enabled ? station.silence.thresholdDb : undefined}
                scale
                stale={stale}
              />
              <MeterLegend threshold={station.silence.enabled} />
            </div>
          </Card>

          <section aria-labelledby="inputs-heading">
            <h2 id="inputs-heading" className="mb-2 text-[15px]">
              Inputs
            </h2>
            {enabledInputs.length === 0 ? (
              <Alert tone="warning">
                This station has no enabled input, so only the emergency file can be on air. Add one on the{' '}
                <Link href={`/stations/${station.id}/inputs`} className="underline">
                  Inputs
                </Link>{' '}
                tab.
              </Alert>
            ) : (
              <div className="grid gap-3 lg:grid-cols-2">
                {enabledInputs.map((input, index) => (
                  <InputCard
                    key={input.id}
                    input={input}
                    status={live?.inputs.find((i) => i.id === input.id)}
                    onAir={live?.active === input.id}
                    station={station}
                    stale={stale}
                    position={index + 1}
                  />
                ))}
              </div>
            )}
          </section>

          <Outputs station={station} live={live} byStream={listeners.byStream} />
        </>
      ) : null}

      <ProcessCard station={station} runtime={runtime} />
    </div>
  );
}
