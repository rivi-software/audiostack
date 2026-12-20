import type { Subprocess } from 'bun';
import type { LiveStatus, ProcessState, StationRuntime, StereoLevel } from '@audiostack/shared';
import type { RuntimeSettings } from '@audiostack/shared';
import { config } from './config.ts';

const LOG_LINES = 600;
const STOP_TIMEOUT_MS = 6000;
const MAX_BACKOFF_MS = 15_000;

/** Shape of GET /status of a station process (see lib.liq). */
interface RawStatus {
  uptime: number;
  ready: boolean;
  forced: string;
  active: string;
  silence_enabled: boolean;
  fallback_file: boolean;
  inputs: {
    id: string;
    connected: boolean;
    silent: boolean;
    ready: boolean;
    buffer_seconds: number;
    drift_ppm: number;
    rms: RawLevel;
    peak: RawLevel;
    connections: { peer: string; latency_ms: number | null; receive_buffer_ms: number | null; rtt_ms: number | null; dropped_packets: number | null }[];
  }[];
  program: { rms: RawLevel; peak: RawLevel };
  icecast: { stream_id: string; mount: string; connected: boolean }[];
  hls: { enabled: boolean; error: string; last_update_age: number | null; variants: string[] };
  logger?: { enabled: boolean; recording: boolean; file: string; error: string };
  now_playing: { title: string; artist: string };
}

interface RawLevel {
  left: number;
  right: number;
  active: boolean;
}

function level(raw: RawLevel): StereoLevel {
  return raw.active ? [raw.left, raw.right] : null;
}

function toLive(raw: RawStatus): LiveStatus {
  return {
    uptimeSec: Math.round(raw.uptime),
    ready: raw.ready,
    mode: raw.forced === '' ? 'auto' : 'forced',
    forced: raw.forced,
    active: raw.active,
    silenceDetection: raw.silence_enabled,
    fallbackFile: raw.fallback_file,
    inputs: raw.inputs.map((input) => {
      const connection = input.connections[0];
      return {
        id: input.id,
        connected: input.connected,
        silent: input.silent,
        ready: input.ready,
        bufferSec: input.buffer_seconds,
        driftPpm: input.drift_ppm,
        rms: level(input.rms),
        peak: level(input.peak),
        srt: connection
          ? {
              peer: connection.peer,
              rttMs: connection.rtt_ms,
              latencyMs: connection.latency_ms,
              receiveBufferMs: connection.receive_buffer_ms,
              droppedPackets: connection.dropped_packets,
            }
          : null,
      };
    }),
    program: { rms: level(raw.program.rms), peak: level(raw.program.peak) },
    icecast: raw.icecast.map((o) => ({ streamId: o.stream_id, mount: o.mount, connected: o.connected })),
    hls: { enabled: raw.hls.enabled, lastUpdateAgeSec: raw.hls.last_update_age, variants: raw.hls.variants },
    ...(raw.logger?.enabled ? { logger: { recording: raw.logger.recording, file: raw.logger.file, error: raw.logger.error } } : {}),
    nowPlaying: raw.now_playing.title ? raw.now_playing : null,
  };
}

/** One supervised Liquidsoap process. */
export class StationProcess {
  state: ProcessState = 'stopped';
  startedAt: Date | null = null;
  restarts = 0;
  error: string | null = null;
  /** Hash of the script the process was started with. */
  runningHash: string | null = null;
  live: LiveStatus | null = null;

  private proc: Subprocess<'ignore', 'pipe', 'pipe'> | null = null;
  private wanted = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = 1000;
  private readonly lines: string[] = [];
  private exitWaiters: (() => void)[] = [];

  constructor(
    readonly stationId: string,
    /** Short name used as log prefix. */
    public label: string,
    readonly controlPort: number,
    readonly scriptPath: string,
  ) {}

  get pid(): number | null {
    return this.proc?.pid ?? null;
  }

  get alive(): boolean {
    return this.proc !== null;
  }

  logs(): string[] {
    return [...this.lines];
  }

  /** Start the process with the script currently at `scriptPath`. */
  start(hash: string): void {
    this.wanted = true;
    this.runningHash = hash;
    this.error = null;
    this.backoffMs = 1000;
    this.spawn();
  }

  private note(line: string): void {
    this.lines.push(line);
    if (this.lines.length > LOG_LINES) this.lines.splice(0, this.lines.length - LOG_LINES);
    console.log(`[${this.label}] ${line}`);
  }

  private spawn(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const proc = Bun.spawn([config.liquidsoapBin, this.scriptPath], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    this.proc = proc;
    this.state = 'starting';
    this.startedAt = new Date();
    this.live = null;
    void this.pump(proc.stdout);
    void this.pump(proc.stderr);
    void proc.exited.then((code) => this.onExit(proc, code));
  }

  private async pump(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let pending = '';
    try {
      for await (const chunk of stream) {
        pending += decoder.decode(chunk, { stream: true });
        const parts = pending.split('\n');
        pending = parts.pop() ?? '';
        for (const line of parts) {
          // The module inventory is one enormous line of no operational value.
          if (line.includes('[main:3] Using: ')) continue;
          if (line.trim() !== '') this.note(line.length > 600 ? `${line.slice(0, 600)}...` : line);
        }
      }
    } catch {
      // The stream closes with the process.
    }
    if (pending.trim() !== '') this.note(pending);
  }

  private onExit(proc: Subprocess, code: number): void {
    if (this.proc !== proc) return;
    this.proc = null;
    this.live = null;
    const waiters = this.exitWaiters;
    this.exitWaiters = [];
    for (const resolve of waiters) resolve();
    if (!this.wanted) {
      this.state = 'stopped';
      return;
    }
    const ranMs = this.startedAt ? Date.now() - this.startedAt.getTime() : 0;
    if (ranMs > 60_000) this.backoffMs = 1000;
    this.state = 'crashed';
    this.restarts += 1;
    this.error = `Liquidsoap exited with code ${code}. ${this.lastProblem()}`.trim();
    this.note(`process exited with code ${code}, restarting in ${this.backoffMs / 1000}s`);
    this.restartTimer = setTimeout(() => this.spawn(), this.backoffMs);
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
  }

  /** Most recent lines that look like the reason for a failure. */
  lastProblem(): string {
    const interesting = this.lines.filter((l) => /error|invalid|failed|exception|:1\]|:2\]/i.test(l) && !l.includes('process exited'));
    return interesting.slice(-4).join(' | ').slice(0, 900);
  }

  async stop(): Promise<void> {
    this.wanted = false;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const proc = this.proc;
    if (!proc) {
      this.state = 'stopped';
      this.live = null;
      return;
    }
    const exited = new Promise<void>((resolve) => this.exitWaiters.push(resolve));
    proc.kill('SIGTERM');
    const timeout = setTimeout(() => {
      this.note('did not stop in time, killing');
      proc.kill('SIGKILL');
    }, STOP_TIMEOUT_MS);
    await exited;
    clearTimeout(timeout);
    this.state = 'stopped';
  }

  private url(path: string): string {
    return `http://127.0.0.1:${this.controlPort}${path}`;
  }

  /** Refresh `live` from the process. Returns true when it answered. */
  async poll(): Promise<boolean> {
    if (!this.proc) return false;
    try {
      const res = await fetch(this.url('/status'), { signal: AbortSignal.timeout(900) });
      if (!res.ok) return false;
      this.live = toLive((await res.json()) as RawStatus);
      if (this.state === 'starting') {
        this.state = 'running';
        this.error = null;
      }
      return true;
    } catch {
      // Not listening yet, or busy. A stale snapshot is worse than none.
      if (this.startedAt && Date.now() - this.startedAt.getTime() > 5000) this.live = null;
      return false;
    }
  }

  /**
   * Wait until the process is really up: it answers status requests and then
   * keeps doing so for `stableMs`. A script can pass the type check, answer
   * once and die a second later (a port that cannot be bound, for example);
   * that must count as a failed start.
   */
  async waitUntilUp(timeoutMs: number, stableMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const started = this.startedAt;
    let firstAnswer = 0;
    while (Date.now() < deadline) {
      // A crash and restart behind our back counts as a failed start.
      if (!this.proc || this.startedAt !== started) return false;
      if (await this.poll()) {
        if (firstAnswer === 0) firstAnswer = Date.now();
        if (Date.now() - firstAnswer >= stableMs) return true;
      }
      await Bun.sleep(200);
    }
    return false;
  }

  private async post(path: string, body: unknown): Promise<{ ok: boolean; message: string }> {
    if (!this.proc) return { ok: false, message: 'Station is not running' };
    try {
      const res = await fetch(this.url(path), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? '' : JSON.stringify(body),
        signal: AbortSignal.timeout(3000),
      });
      const reply = (await res.json().catch(() => null)) as { ok?: boolean; message?: string } | null;
      return { ok: res.ok && reply?.ok !== false, message: reply?.message ?? `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }

  pushRuntime(runtime: RuntimeSettings): Promise<{ ok: boolean; message: string }> {
    return this.post('/runtime', runtime);
  }

  setMetadata(title: string, artist: string): Promise<{ ok: boolean; message: string }> {
    return this.post('/metadata', { title, artist });
  }

  reloadFallback(): Promise<{ ok: boolean; message: string }> {
    return this.post('/reload-fallback', undefined);
  }

  snapshot(desiredHash: string | null): StationRuntime {
    return {
      stationId: this.stationId,
      state: this.state,
      pid: this.pid,
      startedAt: this.startedAt?.toISOString() ?? null,
      restarts: this.restarts,
      error: this.error,
      runningHash: this.alive ? this.runningHash : null,
      desiredHash,
      live: this.live,
    };
  }
}
