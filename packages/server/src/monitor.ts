import type { EngineStatus, LiveSnapshot, Station, StationRuntime, SystemInfo } from '@audiostack/shared';
import { FALLBACK_SOURCE, NO_SOURCE } from '@audiostack/shared';
import { listeners } from './analytics.ts';
import { applyAll, currentRevision, setReadyFallbackCopies } from './apply.ts';
import { config } from './config.ts';
import { engine } from './engineClient.ts';
import { recordEvent } from './events.ts';
import { listStations } from './stations.ts';

type Subscriber = (snapshot: LiveSnapshot) => void;

/** A full station is reported once, and again only after it had room for this long. */
const FULL_REPORT_QUIET_MS = 15 * 60_000;

/**
 * Watches the engine and Icecast once per second, turns changes into events
 * (failover, input lost, silence, recovery) and feeds the dashboard's live view.
 */
class Monitor {
  engineStatus: EngineStatus | null = null;
  engineError: string | null = 'Not checked yet';
  icecast: SystemInfo['icecast'] = { ok: false, version: null, error: 'Not checked yet' };

  private previous = new Map<string, StationRuntime>();
  private readonly subscribers = new Set<Subscriber>();
  private ticking = false;
  private engineWasOk: boolean | null = null;
  private icecastWasOk: boolean | null = null;
  private resyncing = false;
  /** When each station last turned a listener away, by station id. */
  private readonly turnedAwayAt = new Map<string, number>();
  /** The last RadioTools notice of each station that became an event, by station id. */
  private readonly noticeSeen = new Map<string, number>();

  start(): void {
    setInterval(() => void this.tick(), 1000);
    setInterval(() => void this.checkIcecast(), 5000);
    void this.checkIcecast();
  }

  subscribe(subscriber: Subscriber): () => void {
    this.subscribers.add(subscriber);
    return () => this.subscribers.delete(subscriber);
  }

  snapshot(): LiveSnapshot {
    const stations: Record<string, StationRuntime> = {};
    for (const runtime of this.engineStatus?.stations ?? []) stations[runtime.stationId] = runtime;
    return {
      time: new Date().toISOString(),
      engineOk: this.engineError === null,
      icecastOk: this.icecast.ok,
      stations,
      listeners: listeners.liveCounts(),
    };
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      try {
        this.engineStatus = await engine.status();
        this.engineError = null;
      } catch (err) {
        this.engineStatus = null;
        this.engineError = err instanceof Error ? err.message : String(err);
      }

      const ok = this.engineError === null;
      if (this.engineWasOk !== null && ok !== this.engineWasOk) {
        if (ok) recordEvent(null, 'info', 'engine_up', 'The engine is reachable again');
        else recordEvent(null, 'error', 'engine_down', `The engine cannot be reached: ${this.engineError}`);
      }
      this.engineWasOk = ok;

      if (this.engineStatus) {
        setReadyFallbackCopies(this.engineStatus.fallbackCopies ?? []);
        this.detect(this.engineStatus);
        // An engine that lost its state, or missed a push while it was away, gets the current one.
        if (this.engineStatus.revision !== currentRevision() && !this.resyncing) {
          this.resyncing = true;
          console.log(`monitor: engine is at revision ${this.engineStatus.revision}, pushing ${currentRevision() + 1}`);
          void applyAll().finally(() => {
            this.resyncing = false;
          });
        }
      }

      const snapshot = this.snapshot();
      for (const subscriber of this.subscribers) subscriber(snapshot);
    } finally {
      this.ticking = false;
    }
  }

  private detect(status: EngineStatus): void {
    const stations = new Map(listStations().map((s) => [s.id, s]));
    const next = new Map<string, StationRuntime>();
    for (const current of status.stations) {
      next.set(current.stationId, current);
      const station = stations.get(current.stationId);
      if (station) this.compare(station, this.previous.get(current.stationId), current);
    }
    this.previous = next;
  }

  private compare(station: Station, before: StationRuntime | undefined, now: StationRuntime): void {
    const id = station.id;
    const nameOf = (source: string) =>
      source === FALLBACK_SOURCE ? 'the emergency file' : source === NO_SOURCE ? 'silence' : `"${station.inputs.find((i) => i.id === source)?.name ?? source}"`;

    // The engine counts the listeners a full station turns away. The count starts again when the engine restarts.
    if (before && station.maxListeners > 0 && (now.refusedListeners ?? 0) > (before.refusedListeners ?? 0)) {
      const last = this.turnedAwayAt.get(id);
      this.turnedAwayAt.set(id, Date.now());
      if (last === undefined || Date.now() - last > FULL_REPORT_QUIET_MS) {
        recordEvent(id, 'warning', 'listener_limit', `The station is full: it has reached its limit of ${station.maxListeners} listeners. New listeners are turned away until others leave.`);
      }
    }

    if (before && before.state !== now.state && now.state === 'crashed') {
      recordEvent(id, 'error', 'station_crashed', `The station process stopped unexpectedly and is being restarted. ${now.error ?? ''}`.trim().slice(0, 1000));
    }

    const la = before?.logger;
    const lb = now.logger;
    if (la && lb) {
      if (!la.lastError && lb.lastError) recordEvent(id, 'warning', 'logger_upload_failed', `Logger: ${lb.lastError}. The files stay on the server and are retried.`);
      if (la.lastError && !lb.lastError && lb.lastUploadAt) recordEvent(id, 'info', 'logger_upload_recovered', 'Logger: uploads work again');
      if (lb.droppedFiles > la.droppedFiles) {
        recordEvent(id, 'error', 'logger_dropped', `Logger: ${lb.droppedFiles - la.droppedFiles} hour file(s) deleted without upload, because too many were waiting on the server`);
      }
      if (!la.writeError && lb.writeError) recordEvent(id, 'error', 'logger_write_failed', `Logger cannot write its file: ${lb.writeError}`.slice(0, 1000));
    }

    // What the RadioTools connection reports: recordings added and skipped, failures and recovery.
    const notices = now.onDemand?.notices ?? [];
    const newest = notices.at(-1)?.id ?? 0;
    // Nothing known from before: do not report the past as news.
    const seen = this.noticeSeen.get(id) ?? (before ? 0 : newest);
    for (const notice of notices) {
      if (notice.id > seen) recordEvent(id, notice.level, notice.type, notice.message.slice(0, 1000));
    }
    this.noticeSeen.set(id, Math.max(seen, newest));

    const a = before?.live ?? null;
    const b = now.live;
    if (!b) return;

    // First status after a start (or after this controller started).
    if (!a) {
      if (!before) return; // Nothing known from before: do not report the present as news.
      if (b.active === NO_SOURCE) recordEvent(id, 'error', 'dead_air', 'Station is up, but nothing is on air: no input and no emergency file');
      else if (b.active === FALLBACK_SOURCE) recordEvent(id, 'warning', 'failover', 'Station is up and playing the emergency file: no studio input yet');
      else recordEvent(id, 'info', 'on_air', `Station is up. On air: ${nameOf(b.active)}`);
      return;
    }

    if (a.active !== b.active) {
      if (b.active === FALLBACK_SOURCE) recordEvent(id, 'warning', 'failover', `Switched to the emergency file (was ${nameOf(a.active)})`);
      else if (b.active === NO_SOURCE) recordEvent(id, 'error', 'dead_air', `Silence on air: no input and no emergency file (was ${nameOf(a.active)})`);
      else recordEvent(id, 'info', 'on_air', `${nameOf(b.active)} is on air (was ${nameOf(a.active)})`);
    }

    for (const input of b.inputs) {
      const prev = a.inputs.find((i) => i.id === input.id);
      if (!prev) continue;
      const name = nameOf(input.id);
      if (!prev.connected && input.connected) recordEvent(id, 'info', 'input_connected', `${name} connected${input.srt?.peer ? ` from ${input.srt.peer}` : ''}`);
      if (prev.connected && !input.connected) recordEvent(id, 'warning', 'input_disconnected', `${name} disconnected`);
      if (!prev.silent && input.silent) recordEvent(id, 'warning', 'input_silent', `${name} is silent`);
      if (prev.silent && !input.silent && input.connected) recordEvent(id, 'info', 'input_audio', `${name} has audio again`);
    }

    for (const output of b.icecast) {
      const prev = a.icecast.find((o) => o.streamId === output.streamId);
      if (!prev) continue;
      if (prev.connected && !output.connected) recordEvent(id, 'warning', 'output_down', `Icecast mount ${output.mount} lost its connection`);
      if (!prev.connected && output.connected) recordEvent(id, 'info', 'output_up', `Icecast mount ${output.mount} is connected again`);
    }
  }

  private async checkIcecast(): Promise<void> {
    try {
      const res = await fetch(`${config.icecast.url}/admin/stats`, {
        headers: { Authorization: `Basic ${btoa(`admin:${config.icecast.adminPassword}`)}` },
        signal: AbortSignal.timeout(4000),
      });
      if (res.status === 401) {
        this.icecast = { ok: false, version: null, error: 'Icecast rejected the admin password (ICECAST_ADMIN_PASSWORD differs between the containers)' };
      } else if (!res.ok) {
        this.icecast = { ok: false, version: null, error: `Icecast answered HTTP ${res.status}` };
      } else {
        const version = /<server_id>([^<]+)<\/server_id>/.exec(await res.text())?.[1] ?? null;
        this.icecast = { ok: true, version, error: null };
      }
    } catch (err) {
      this.icecast = { ok: false, version: null, error: `Icecast cannot be reached (${err instanceof Error ? err.message : String(err)})` };
    }
    if (this.icecastWasOk !== null && this.icecast.ok !== this.icecastWasOk) {
      if (this.icecast.ok) recordEvent(null, 'info', 'icecast_up', 'Icecast is reachable again');
      else recordEvent(null, 'error', 'icecast_down', this.icecast.error ?? 'Icecast cannot be reached');
    }
    this.icecastWasOk = this.icecast.ok;
  }
}

export const monitor = new Monitor();
