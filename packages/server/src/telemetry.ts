import { FALLBACK_SOURCE, NO_SOURCE, type EngineStatus, type LiveSnapshot, type Station, type StereoLevel } from '@audiostack/shared';
import {
  context,
  diag,
  DiagLogLevel,
  metrics,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type BatchObservableResult,
  type Meter,
  type ObservableGauge,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { detectResources, resourceAttributesEnvDetector, resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { VERSION } from './config.ts';
import { onEvent } from './events.ts';

/**
 * Metrics and traces over OpenTelemetry (OTLP), for example to a Datadog
 * Agent: see deploy/datadog. Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set;
 * every call here then does nothing.
 *
 * All of it comes from the controller, which already follows the engine and
 * Icecast. The engine sends nothing itself, so telemetry stays off the audio
 * path. Addresses and names of listeners and users are never attached.
 */

const SCOPE = 'audiostack';
const EXPORT_INTERVAL_MS = 15_000;
/** An unreachable collector is logged once, and then at most this often. */
const COMPLAINT_INTERVAL_MS = 3_600_000;

/** What the station metrics are read from, at every export. */
export interface TelemetrySource {
  engineStatus(): EngineStatus | null;
  snapshot(): LiveSnapshot;
  stations(): Station[];
  /** False when Icecast's listener counts are not known. */
  icecastCountsKnown(): boolean;
}

/** OpenTelemetry reports errors as JSON with a stack trace; only its message belongs in the log. */
export function readable(message: string): string {
  try {
    const parsed = JSON.parse(message) as { message?: unknown };
    if (typeof parsed.message === 'string') return parsed.message.slice(0, 300);
  } catch {
    // Plain text already.
  }
  return message.slice(0, 300);
}

let shutdownProviders: (() => Promise<unknown>) | null = null;

export function startTelemetry(source: TelemetrySource): void {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT) return;

  let complainedAt = 0;
  const quiet = () => {};
  diag.setLogger(
    {
      error: (message) => {
        if (Date.now() - complainedAt < COMPLAINT_INTERVAL_MS) return;
        complainedAt = Date.now();
        console.warn(`telemetry: ${readable(message)}`);
      },
      warn: quiet,
      info: quiet,
      debug: quiet,
      verbose: quiet,
    },
    DiagLogLevel.ERROR,
  );

  const resource = resourceFromAttributes({
    'service.name': process.env.OTEL_SERVICE_NAME || 'audiostack-server',
    'service.version': VERSION,
  }).merge(detectResources({ detectors: [resourceAttributesEnvDetector] }));

  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  const tracerProvider = new TracerProvider({
    resource,
    spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })],
  });
  trace.setGlobalTracerProvider(tracerProvider);

  const meterProvider = new MeterProvider({
    resource,
    readers: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter(), exportIntervalMillis: EXPORT_INTERVAL_MS, exportTimeoutMillis: 10_000 })],
  });
  metrics.setGlobalMeterProvider(meterProvider);
  const meter = meterProvider.getMeter(SCOPE, VERSION);
  observeStations(meter, source);
  countEvents(meter, source);

  shutdownProviders = () => Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown()]);
  console.log(`telemetry: sending metrics and traces to ${process.env.OTEL_EXPORTER_OTLP_ENDPOINT}`);
}

/** Send what is still waiting, without holding up the exit for long. */
export async function stopTelemetry(timeoutMs = 2000): Promise<void> {
  if (shutdownProviders) await Promise.race([shutdownProviders(), Bun.sleep(timeoutMs)]);
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

const loudest = (level: StereoLevel): number | null => (level ? Math.max(...level) : null);

/** Gauges of what is on air, read at the moment of every export. */
export function observeStations(meter: Meter, source: TelemetrySource): void {
  const gauges: ObservableGauge[] = [];
  const gauge = (name: string, description: string, unit = '1') => {
    const created = meter.createObservableGauge(`audiostack.${name}`, { description, unit });
    gauges.push(created);
    return created;
  };

  const engineUp = gauge('engine.up', 'The controller reaches the engine');
  const icecastUp = gauge('icecast.up', 'The controller reaches Icecast');
  const running = gauge('station.running', 'The station process runs and answers');
  const onAir = gauge('station.on_air', '1 for the kind of source that is on air: studio, emergency or none');
  const programPeak = gauge('station.program.peak', 'Peak level of what the station sends out, loudest channel', 'dBFS');
  const listening = gauge('station.listeners', 'Current listeners per stream');
  const inputConnected = gauge('input.connected', 'A studio is connected to the input');
  const inputSilent = gauge('input.silent', 'The input is connected, but silent');
  const inputBuffer = gauge('input.buffer', 'Audio buffered for the input', 's');
  const inputRtt = gauge('input.srt.rtt', 'SRT round trip time to the studio', 'ms');
  const inputDropped = gauge('input.srt.dropped_packets', 'Packets the SRT connection lost since it was made');
  const outputConnected = gauge('output.connected', 'The Icecast mount has its connection');
  const hlsAge = gauge('hls.update_age', 'Time since an HLS playlist was last written', 's');
  const recording = gauge('logger.recording', 'The audio logger is recording');
  const pendingFiles = gauge('logger.pending_files', 'Logger files waiting for their upload');
  const pendingBytes = gauge('logger.pending_bytes', 'Size of the logger files waiting for their upload', 'By');

  const observe = (result: BatchObservableResult) => {
    const set = (instrument: ObservableGauge, value: number | boolean | null | undefined, attributes?: Attributes) => {
      if (value !== null && value !== undefined) result.observe(instrument, Number(value), attributes);
    };
    const snapshot = source.snapshot();
    set(engineUp, snapshot.engineOk);
    set(icecastUp, snapshot.icecastOk);

    const runtimes = new Map(source.engineStatus()?.stations.map((s) => [s.stationId, s]));
    for (const station of source.stations()) {
      if (!station.enabled) continue;
      const tags = { station: station.slug };

      for (const { streamId, listeners } of snapshot.listeners[station.id]?.streams ?? []) {
        const stream = station.streams.find((s) => s.id === streamId);
        // Listeners that could not be counted are unknown, not zero.
        if (!stream || !(stream.output === 'icecast' ? source.icecastCountsKnown() : snapshot.engineOk)) continue;
        set(listening, listeners, { ...tags, stream: stream.name, protocol: stream.output, codec: stream.codec });
      }

      // Without the engine nothing is known about a station: engine.up tells that.
      const runtime = runtimes.get(station.id);
      if (!runtime) continue;
      set(running, runtime.state === 'running', tags);
      if (runtime.logger?.configured) {
        set(recording, runtime.logger.recording, tags);
        set(pendingFiles, runtime.logger.pendingFiles, tags);
        set(pendingBytes, runtime.logger.pendingBytes, tags);
      }

      const live = runtime.live;
      if (!live) continue;
      const kind = live.active === FALLBACK_SOURCE ? 'emergency' : live.active === NO_SOURCE ? 'none' : 'studio';
      for (const candidate of ['studio', 'emergency', 'none']) set(onAir, candidate === kind, { ...tags, source: candidate });
      set(programPeak, loudest(live.program.peak), tags);
      for (const input of live.inputs) {
        const inputTags = { ...tags, input: station.inputs.find((i) => i.id === input.id)?.name ?? input.id };
        set(inputConnected, input.connected, inputTags);
        set(inputSilent, input.silent, inputTags);
        if (!input.connected) continue;
        set(inputBuffer, input.bufferSec, inputTags);
        set(inputRtt, input.srt?.rttMs, inputTags);
        set(inputDropped, input.srt?.droppedPackets, inputTags);
      }
      for (const output of live.icecast) set(outputConnected, output.connected, { ...tags, mount: output.mount });
      if (live.hls.enabled) set(hlsAge, live.hls.lastUpdateAgeSec, tags);
    }
  };
  meter.addBatchObservableCallback(observe, gauges);
}

/** Every recorded event: failover, silence, crashes, updates and so on. */
function countEvents(meter: Meter, source: TelemetrySource): void {
  const events = meter.createCounter('audiostack.events', { description: 'Events, as on the Events page of the dashboard' });
  onEvent((event) => {
    const slug = event.stationId ? source.stations().find((s) => s.id === event.stationId)?.slug : undefined;
    events.add(1, { type: event.type, level: event.level, ...(slug ? { station: slug } : {}) });
  });
}

// ---------------------------------------------------------------------------
// Traces
// ---------------------------------------------------------------------------

/** A span for one API request. `route` is the pattern ("/api/stations/:id"), so requests group well. */
export function traceRequest(method: string, route: string, answer: () => Promise<Response>): Promise<Response> {
  const attributes = { 'http.request.method': method, 'http.route': route };
  return trace.getTracer(SCOPE).startActiveSpan(`${method} ${route}`, { kind: SpanKind.SERVER, attributes }, async (span) => {
    try {
      const res = await answer();
      span.setAttribute('http.response.status_code', res.status);
      if (res.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      return res;
    } finally {
      span.end();
    }
  });
}

/** Attach an unexpected error to the request being answered. */
export function traceError(err: unknown): void {
  trace.getActiveSpan()?.recordException(err instanceof Error ? err : String(err));
}

/**
 * A span for a call to another service, only as part of a request. The
 * monitor asks the engine for its status every second; a trace for each of
 * those would say nothing and cost a lot.
 */
export function traceCall(peer: string, method: string, path: string, call: () => Promise<Response>): Promise<Response> {
  if (!trace.getActiveSpan()) return call();
  const route = path.replace(/^\/stations\/[^/]+/, '/stations/:id');
  const attributes = { 'http.request.method': method, 'url.template': route, 'peer.service': `audiostack-${peer}` };
  return trace.getTracer(SCOPE).startActiveSpan(`${method} ${route}`, { kind: SpanKind.CLIENT, attributes }, async (span) => {
    try {
      const res = await call();
      span.setAttribute('http.response.status_code', res.status);
      if (res.status >= 400) span.setStatus({ code: SpanStatusCode.ERROR });
      return res;
    } catch (err) {
      span.recordException(err instanceof Error ? err : String(err));
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
}
