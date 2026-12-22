import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FALLBACK_SOURCE,
  fallbackRelativePath,
  generateStationScript,
  runtimeSettings,
  type ApplyResult,
  type EngineState,
  type EngineStatus,
  type Station,
  type StationRuntime,
} from '@audiostack/shared';
import { config, VERSION } from './config.ts';
import { FallbackCopies } from './copies.ts';
import { LoggerUploader } from './logger.ts';
import { StationProcess } from './process.ts';

type Action = ApplyResult['results'][number]['action'];

interface Persisted {
  desired: EngineState;
  /** Local control port per station id. */
  ports: Record<string, number>;
  /** Operator-forced source per station id. */
  forced: Record<string, string>;
}

/** How long a freshly started station may take to answer its first status request. */
const START_TIMEOUT_MS = 30_000;
const CHECK_TIMEOUT_MS = 60_000;

const EMPTY_STATE: EngineState = { revision: 0, icecast: { host: 'icecast', port: 8000, sourcePassword: '' }, stations: [] };

function sha256(text: string): string {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex');
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const tmp = `${path}.tmp`;
  await Bun.write(tmp, content);
  await rename(tmp, path);
}

async function exists(path: string): Promise<boolean> {
  return Bun.file(path).exists();
}

/**
 * Keeps the running station processes equal to the desired state.
 *
 * A new configuration is type-checked first and then has to come up for real.
 * If it does not, the previous script is started again, so a bad change never
 * leaves a station off air.
 */
export class Engine {
  readonly startedAt = new Date();
  liquidsoapVersion: string | null = null;

  private desired: EngineState = EMPTY_STATE;
  private ports: Record<string, number> = {};
  private forced: Record<string, string> = {};
  private readonly procs = new Map<string, StationProcess>();
  private readonly desiredHash = new Map<string, string>();
  /** Latest configuration that was refused, per station: its hash and why. */
  private readonly rejected = new Map<string, { hash: string; error: string }>();
  private queue: Promise<unknown> = Promise.resolve();
  /** Set by the first state the controller sends: from then on, state.json is out of date. */
  private controllerSpoke = false;
  private polling = false;
  private readonly copies = new FallbackCopies();
  private readonly logger = new LoggerUploader(
    () => this.desired.stations,
    (id) => this.procs.get(id)?.live?.logger,
  );

  private get statePath(): string {
    return join(config.dataDir, 'state.json');
  }

  private stationDir(id: string): string {
    return join(config.dataDir, 'stations', id);
  }

  hlsDir(id: string): string {
    return join(config.hlsDir, id);
  }

  /** Run one state-changing operation at a time. */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Create directories and look up the Liquidsoap version. */
  async prepare(): Promise<void> {
    await mkdir(join(config.dataDir, 'stations'), { recursive: true });
    await mkdir(config.hlsDir, { recursive: true });
    await this.logger.prepare();
    this.liquidsoapVersion = await this.readLiquidsoapVersion();
    setInterval(() => void this.pollAll(), 1000);
    this.logger.start();
  }

  /**
   * Bring back the stations from the last known state. The engine does not
   * need the controller to be reachable for this.
   */
  async restore(): Promise<void> {
    const file = Bun.file(this.statePath);
    if (!(await file.exists())) {
      console.log('engine: no saved state, waiting for the controller');
      return;
    }
    try {
      const saved = (await file.json()) as Persisted;
      await this.exclusive(async () => {
        // A state that the controller sent while this waited in the queue is
        // newer than the saved one: the saved state may hold stations or
        // passphrases that were removed since.
        if (this.controllerSpoke) {
          console.log(`engine: not restoring revision ${saved.desired.revision}, the controller sent revision ${this.desired.revision}`);
          return;
        }
        this.ports = saved.ports ?? {};
        this.forced = saved.forced ?? {};
        console.log(`engine: restoring ${saved.desired.stations.length} station(s) from revision ${saved.desired.revision}`);
        await this.applyNow(saved.desired);
      });
    } catch (err) {
      console.error('engine: could not restore saved state:', err);
    }
  }

  private async readLiquidsoapVersion(): Promise<string | null> {
    try {
      const proc = Bun.spawn([config.liquidsoapBin, '--version'], { stdout: 'pipe', stderr: 'ignore' });
      const text = await new Response(proc.stdout).text();
      await proc.exited;
      return /Liquidsoap\s+(\S+)/.exec(text)?.[1] ?? null;
    } catch {
      return null;
    }
  }

  private async persist(): Promise<void> {
    const data: Persisted = { desired: this.desired, ports: this.ports, forced: this.forced };
    await writeAtomic(this.statePath, JSON.stringify(data));
  }

  private portFor(id: string): number {
    const existing = this.ports[id];
    if (existing) return existing;
    const used = new Set(Object.values(this.ports));
    let port = config.controlPortBase;
    while (used.has(port)) port += 1;
    this.ports[id] = port;
    return port;
  }

  /** The forced source, unless it no longer exists in the station. */
  private forcedFor(station: Station): string {
    const forced = this.forced[station.id] ?? '';
    if (forced === '' || forced === FALLBACK_SOURCE) return forced;
    return station.inputs.some((i) => i.enabled && i.id === forced) ? forced : '';
  }

  private script(station: Station): string {
    return generateStationScript(station, {
      libPath: config.libPath,
      httpPort: this.portFor(station.id),
      runtimePath: join(this.stationDir(station.id), 'runtime.json'),
      hlsDir: this.hlsDir(station.id),
      fallbackPath: join(config.mediaDir, fallbackRelativePath(station.id)),
      loggerDir: this.logger.dir(station.id),
      icecast: this.desired.icecast,
    });
  }

  private async check(path: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const proc = Bun.spawn([config.liquidsoapBin, '--check', path], { stdout: 'pipe', stderr: 'pipe' });
    const timer = setTimeout(() => proc.kill('SIGKILL'), CHECK_TIMEOUT_MS);
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    if (code === 0) return { ok: true };
    const text = `${out}\n${err}`.trim();
    return { ok: false, error: text.slice(-1500) || `liquidsoap --check exited with code ${code}` };
  }

  private async resetHls(id: string): Promise<void> {
    await rm(this.hlsDir(id), { recursive: true, force: true });
    await mkdir(this.hlsDir(id), { recursive: true });
  }

  /**
   * Apply a state that the controller sent. The controller decides: its state
   * replaces whatever the engine restored, and a restore that has not run yet
   * no longer runs.
   */
  applyFromController(state: EngineState): Promise<ApplyResult> {
    this.controllerSpoke = true;
    return this.apply(state);
  }

  apply(state: EngineState): Promise<ApplyResult> {
    return this.exclusive(() => this.applyNow(state));
  }

  private async applyNow(state: EngineState): Promise<ApplyResult> {
    this.desired = state;
    const results: ApplyResult['results'] = [];
    const wanted = new Set(state.stations.map((s) => s.id));

    for (const [id, proc] of this.procs) {
      if (wanted.has(id)) continue;
      await proc.stop();
      this.procs.delete(id);
      this.desiredHash.delete(id);
      this.rejected.delete(id);
      delete this.ports[id];
      delete this.forced[id];
      await rm(this.stationDir(id), { recursive: true, force: true });
      await rm(this.hlsDir(id), { recursive: true, force: true });
      results.push({ stationId: id, action: 'stopped' });
    }

    // Stations are independent: one slow or broken change must not delay the others.
    const outcomes = await Promise.all(
      state.stations.map(async (station) => {
        try {
          return { stationId: station.id, ...(await this.applyStation(station)) };
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          console.error(`engine: applying ${station.slug} failed:`, err);
          return { stationId: station.id, action: 'rejected' as const, error };
        }
      }),
    );
    results.push(...outcomes);
    await this.logger.prune(wanted);
    await this.persist();
    this.copies.sync(state.stations);
    return { revision: state.revision, results };
  }

  private async applyStation(station: Station): Promise<{ action: Action; error?: string }> {
    const dir = this.stationDir(station.id);
    await mkdir(dir, { recursive: true });
    const runtime = runtimeSettings(station, this.forcedFor(station));
    await writeAtomic(join(dir, 'runtime.json'), JSON.stringify(runtime));

    let proc = this.procs.get(station.id);
    if (proc) proc.label = station.slug;

    if (!station.enabled) {
      this.desiredHash.delete(station.id);
      this.rejected.delete(station.id);
      if (!proc?.alive && proc?.state !== 'crashed') return { action: 'unchanged' };
      await proc.stop();
      await rm(this.hlsDir(station.id), { recursive: true, force: true });
      return { action: 'stopped' };
    }

    const script = this.script(station);
    const hash = sha256(script);
    this.desiredHash.set(station.id, hash);

    if (proc?.alive && proc.runningHash === hash) {
      this.rejected.delete(station.id);
      await proc.pushRuntime(runtime);
      return { action: 'unchanged' };
    }

    // Do not retry a configuration that already failed; wait for a different one.
    const refused = this.rejected.get(station.id);
    if (refused?.hash === hash) return { action: 'rejected', error: refused.error };

    const scriptPath = join(dir, 'station.liq');
    const candidatePath = join(dir, 'candidate.liq');
    const previousPath = join(dir, 'previous.liq');
    await Bun.write(candidatePath, script);
    const checked = await this.check(candidatePath);
    if (!checked.ok) {
      await rm(candidatePath, { force: true });
      this.rejected.set(station.id, { hash, error: checked.error });
      return { action: 'rejected', error: checked.error };
    }

    const wasRunning = proc?.alive === true;
    const previousHash = wasRunning ? (proc?.runningHash ?? null) : null;
    if (proc) await proc.stop();
    if (previousHash && (await exists(scriptPath))) await rename(scriptPath, previousPath);
    else await rm(previousPath, { force: true });
    await rename(candidatePath, scriptPath);

    if (!proc) {
      proc = new StationProcess(station.id, station.slug, this.portFor(station.id), scriptPath);
      this.procs.set(station.id, proc);
    }
    await this.resetHls(station.id);
    proc.start(hash);
    if (await proc.waitUntilUp(START_TIMEOUT_MS, config.startStableMs)) {
      this.rejected.delete(station.id);
      await rm(previousPath, { force: true });
      return { action: wasRunning ? 'restarted' : 'started' };
    }

    // It type-checked but does not run. Go back to what worked.
    const reason = proc.lastProblem() || 'The station did not start in time.';
    await proc.stop();
    let error = `The new configuration did not start: ${reason}`;
    if (previousHash && (await exists(previousPath))) {
      await rename(previousPath, scriptPath);
      await this.resetHls(station.id);
      proc.start(previousHash);
      await proc.waitUntilUp(START_TIMEOUT_MS, config.startStableMs);
      error += ' The previous configuration is back on air.';
    }
    this.rejected.set(station.id, { hash, error });
    return { action: 'rejected', error };
  }

  private async pollAll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await Promise.all([...this.procs.values()].filter((p) => p.alive).map((p) => p.poll()));
    } finally {
      this.polling = false;
    }
  }

  status(): EngineStatus {
    const stations: StationRuntime[] = this.desired.stations.map((station) => {
      const proc = this.procs.get(station.id);
      const desiredHash = this.desiredHash.get(station.id) ?? null;
      const snapshot: StationRuntime = proc
        ? proc.snapshot(desiredHash)
        : { stationId: station.id, state: 'stopped', pid: null, startedAt: null, restarts: 0, error: null, runningHash: null, desiredHash, live: null };
      const refused = this.rejected.get(station.id);
      if (refused && station.enabled) {
        snapshot.state = 'invalid';
        snapshot.error = refused.error;
      }
      snapshot.logger = this.logger.status(station);
      const onDemand = this.logger.onDemandStatus(station);
      if (onDemand) snapshot.onDemand = onDemand;
      return snapshot;
    });
    return {
      version: VERSION,
      startedAt: this.startedAt.toISOString(),
      revision: this.desired.revision,
      liquidsoapVersion: this.liquidsoapVersion,
      stations,
      fallbackCopies: this.copies.list(),
    };
  }

  station(id: string): Station | undefined {
    return this.desired.stations.find((s) => s.id === id);
  }

  stationBySlug(slug: string): Station | undefined {
    return this.desired.stations.find((s) => s.slug === slug && s.enabled);
  }

  /** The station that sends to an Icecast mount. */
  stationByMount(mount: string): Station | undefined {
    return this.desired.stations.find((s) => s.enabled && s.streams.some((x) => x.output === 'icecast' && x.mount === mount));
  }

  /** How to reach Icecast, as the controller last described it. */
  get icecast(): EngineState['icecast'] {
    return this.desired.icecast;
  }

  /** What Icecast presents when it asks whether a station has room for a listener. */
  get listenerCheck(): EngineState['listenerCheck'] {
    return this.desired.listenerCheck;
  }

  process(id: string): StationProcess | undefined {
    return this.procs.get(id);
  }

  /** Stop and start a station with the script it is already running. */
  restart(id: string): Promise<{ ok: boolean; message: string }> {
    return this.exclusive(async () => {
      const station = this.station(id);
      if (!station) return { ok: false, message: 'Unknown station' };
      // A manual restart is also the way to retry a refused configuration.
      this.rejected.delete(id);
      const proc = this.procs.get(id);
      if (proc?.alive && proc.runningHash && proc.runningHash === this.desiredHash.get(id)) {
        const hash = proc.runningHash;
        await proc.stop();
        await this.resetHls(id);
        proc.start(hash);
        const up = await proc.waitUntilUp(START_TIMEOUT_MS, config.startStableMs);
        return up ? { ok: true, message: 'Restarted' } : { ok: false, message: proc.lastProblem() || 'The station did not start in time.' };
      }
      if (proc) await proc.stop();
      const result = await this.applyStation(station);
      await this.persist();
      return { ok: result.action !== 'rejected', message: result.error ?? result.action };
    });
  }

  /** "auto", "fallback" or an input id. Applied live. */
  setSource(id: string, source: string): Promise<{ ok: boolean; message: string }> {
    return this.exclusive(async () => {
      const station = this.station(id);
      if (!station) return { ok: false, message: 'Unknown station' };
      const forced = source === 'auto' ? '' : source;
      if (forced !== '' && forced !== FALLBACK_SOURCE && !station.inputs.some((i) => i.enabled && i.id === forced)) {
        return { ok: false, message: 'Unknown source' };
      }
      this.forced[id] = forced;
      await this.persist();
      const runtime = runtimeSettings(station, forced);
      await writeAtomic(join(this.stationDir(id), 'runtime.json'), JSON.stringify(runtime));
      const proc = this.procs.get(id);
      if (!proc?.alive) return { ok: true, message: 'Saved; the station is not running' };
      return proc.pushRuntime(runtime);
    });
  }

  /** The emergency file of a station was replaced: play the new one and redo its copies. */
  async fallbackChanged(id: string): Promise<{ ok: boolean; message: string }> {
    this.copies.sync(this.desired.stations);
    const proc = this.procs.get(id);
    if (!proc?.alive) return { ok: true, message: 'Station is not running' };
    return proc.reloadFallback();
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.procs.values()].map((p) => p.stop()));
  }
}
