import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineStatus, LiveSnapshot, LiveStatus, Station, StationRuntime } from '@audiostack/shared';
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';

// Test files share one process and its modules, see users-and-login.test.ts.
const dataDir = process.env.DATA_DIR ?? mkdtempSync(join(tmpdir(), 'audiostack-telemetry-'));
Object.assign(process.env, { DATA_DIR: dataDir, ENGINE_TOKEN: 't', ICECAST_SOURCE_PASSWORD: 's', ICECAST_ADMIN_PASSWORD: 'a' });

const { observeStations, readable } = await import('../src/telemetry.ts');
type Source = import('../src/telemetry.ts').TelemetrySource;

const station = {
  id: 'st1',
  slug: 'breeze',
  enabled: true,
  inputs: [{ id: 'in1', name: 'Main studio' }],
  streams: [
    { id: 'mp3', name: 'MP3', output: 'icecast', codec: 'mp3' },
    { id: 'hls', name: 'HLS high', output: 'hls', codec: 'aac' },
  ],
} as unknown as Station;

const live = (change: Partial<LiveStatus> = {}): LiveStatus =>
  ({
    active: 'in1',
    program: { rms: [-20, -21], peak: [-6, -3] },
    inputs: [
      { id: 'in1', connected: true, silent: false, bufferSec: 1.5, srt: { peer: '192.0.2.7:4000', rttMs: 12, latencyMs: 300, receiveBufferMs: 200, droppedPackets: 4 } },
    ],
    icecast: [{ streamId: 'mp3', mount: '/breeze.mp3', connected: true }],
    hls: { enabled: true, lastUpdateAgeSec: 2, variants: [] },
    ...change,
  }) as LiveStatus;

function source(options: { live?: LiveStatus | null; engineOk?: boolean; icecastKnown?: boolean } = {}): Source {
  const engineOk = options.engineOk ?? true;
  const runtime = { stationId: 'st1', state: 'running', live: options.live === undefined ? live() : options.live } as StationRuntime;
  return {
    engineStatus: () => (engineOk ? ({ stations: [runtime] } as unknown as EngineStatus) : null),
    snapshot: () =>
      ({
        engineOk,
        icecastOk: true,
        stations: {},
        listeners: { st1: { total: 5, streams: [{ streamId: 'mp3', listeners: 3 }, { streamId: 'hls', listeners: 2 }] } },
      }) as unknown as LiveSnapshot,
    stations: () => [station, { ...station, id: 'st2', slug: 'switched-off', enabled: false }],
    icecastCountsKnown: () => options.icecastKnown ?? true,
  };
}

/** One export, as "name{tag=value,...}": value. */
async function collect(from: Source): Promise<Record<string, number>> {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
  const provider = new MeterProvider({ readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 })] });
  observeStations(provider.getMeter('test'), from);
  await provider.forceFlush();
  const out: Record<string, number> = {};
  for (const metric of exporter.getMetrics().flatMap((r) => r.scopeMetrics).flatMap((s) => s.metrics)) {
    for (const point of metric.dataPoints) {
      const tags = Object.entries(point.attributes).map(([k, v]) => `${k}=${v}`);
      out[`${metric.descriptor.name}{${tags.join(',')}}`] = point.value as number;
    }
  }
  await provider.shutdown();
  return out;
}

test('a station on air gives its source, levels, inputs, outputs and listeners', async () => {
  expect(await collect(source())).toEqual({
    'audiostack.engine.up{}': 1,
    'audiostack.icecast.up{}': 1,
    'audiostack.station.running{station=breeze}': 1,
    'audiostack.station.on_air{station=breeze,source=studio}': 1,
    'audiostack.station.on_air{station=breeze,source=emergency}': 0,
    'audiostack.station.on_air{station=breeze,source=none}': 0,
    'audiostack.station.program.peak{station=breeze}': -3,
    'audiostack.station.listeners{station=breeze,stream=MP3,protocol=icecast,codec=mp3}': 3,
    'audiostack.station.listeners{station=breeze,stream=HLS high,protocol=hls,codec=aac}': 2,
    'audiostack.input.connected{station=breeze,input=Main studio}': 1,
    'audiostack.input.silent{station=breeze,input=Main studio}': 0,
    'audiostack.input.buffer{station=breeze,input=Main studio}': 1.5,
    'audiostack.input.srt.rtt{station=breeze,input=Main studio}': 12,
    'audiostack.input.srt.dropped_packets{station=breeze,input=Main studio}': 4,
    'audiostack.output.connected{station=breeze,mount=/breeze.mp3}': 1,
    'audiostack.hls.update_age{station=breeze}': 2,
  });
});

test('dead air and the emergency file are told apart', async () => {
  const dead = await collect(source({ live: live({ active: 'none' }) }));
  expect(dead['audiostack.station.on_air{station=breeze,source=none}']).toBe(1);
  expect(dead['audiostack.station.on_air{station=breeze,source=studio}']).toBe(0);
  const emergency = await collect(source({ live: live({ active: 'fallback' }) }));
  expect(emergency['audiostack.station.on_air{station=breeze,source=emergency}']).toBe(1);
});

test('what is not known is left out, not reported as zero', async () => {
  const engineDown = await collect(source({ engineOk: false }));
  expect(engineDown).toEqual({
    'audiostack.engine.up{}': 0,
    'audiostack.icecast.up{}': 1,
    'audiostack.station.listeners{station=breeze,stream=MP3,protocol=icecast,codec=mp3}': 3,
  });
  const icecastDown = await collect(source({ icecastKnown: false }));
  expect(Object.keys(icecastDown).filter((k) => k.includes('listeners'))).toEqual(['audiostack.station.listeners{station=breeze,stream=HLS high,protocol=hls,codec=aac}']);
});

test('an export error is logged as one sentence', () => {
  expect(readable('{"message":"metrics export failed (ENOTFOUND)","stack":"Error: ..."}')).toBe('metrics export failed (ENOTFOUND)');
  expect(readable('plain')).toBe('plain');
});
