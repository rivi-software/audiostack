import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  LOGGER_FILE_INFO,
  loggerConfigured,
  loggerObjectKey,
  parseLoggerFileName,
  s3Options,
  type LoggerOutputStatus,
  type LoggerStatus,
  type OnDemandStatus,
  type Station,
} from '@audiostack/shared';
import { S3Client } from 'bun';
import { config } from './config.ts';
import { KEPT_DIR, OnDemand } from './ondemand.ts';

/**
 * A file left in recording/ that has not been written to for this long has no
 * process behind it any more (the station crashed or was killed), so it counts
 * as finished.
 */
const ORPHAN_AGE_MS = 120_000;
/** Waits between upload attempts after a failure, growing with every failure. */
const RETRY_STEP_MS = 60_000;
const RETRY_MAX_MS = 15 * 60_000;

interface Track {
  busy: boolean;
  pendingFiles: number;
  pendingBytes: number;
  uploadedFiles: number;
  lastUploadAt: string | null;
  lastUploadKey: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  droppedFiles: number;
  failures: number;
  retryAt: number;
  /** Stored files that stay on the server for a broadcast RadioTools still has to get. */
  keptFiles: number;
  keptBytes: number;
}

interface Finished {
  name: string;
  path: string;
  size: number;
  /** When the file was last written to: the end of its audio. */
  endMs: number;
  /** Stored in the bucket already, and kept for RadioTools. */
  stored: boolean;
}

function message(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as Error & { code?: string }).code;
    return code && !err.message.includes(code) ? `${code}: ${err.message}` : err.message;
  }
  return String(err);
}

/**
 * Uploads the hourly files of the audio logger to each station's object
 * storage, oldest first, and deletes them once they are stored.
 *
 * Files stay on disk while uploads fail, up to a limit per station. Each
 * station uploads on its own, so one slow or broken bucket holds up no other
 * station.
 *
 * A station with a RadioTools connection keeps a stored file (in kept/) for
 * as long as a broadcast that still has to get its recording needs it, within
 * the same limit. Without the connection a stored file is deleted at once.
 */
export class LoggerUploader {
  private readonly tracks = new Map<string, Track>();

  constructor(
    /** All stations the engine knows, running or not. */
    private readonly stations: () => Station[],
    /** What the station process reports about its recorder, if it runs. */
    private readonly live: (stationId: string) => LoggerOutputStatus | undefined,
    /** Adds the recordings of aired broadcasts to RadioTools, from the files this keeps. */
    private readonly onDemand: OnDemand = new OnDemand(),
  ) {}

  start(): void {
    setInterval(() => this.scan(), config.loggerScanMs);
    setTimeout(() => this.scan(), 2000);
  }

  dir(stationId: string): string {
    return join(config.loggerDir, stationId);
  }

  private track(stationId: string): Track {
    let track = this.tracks.get(stationId);
    if (!track) {
      track = {
        busy: false,
        pendingFiles: 0,
        pendingBytes: 0,
        uploadedFiles: 0,
        lastUploadAt: null,
        lastUploadKey: null,
        lastError: null,
        lastErrorAt: null,
        droppedFiles: 0,
        failures: 0,
        retryAt: 0,
        keptFiles: 0,
        keptBytes: 0,
      };
      this.tracks.set(stationId, track);
    }
    return track;
  }

  /** Look at every station once. Stations still busy with an upload are skipped. */
  scan(): void {
    for (const station of this.stations()) {
      const track = this.track(station.id);
      if (track.busy) continue;
      track.busy = true;
      void this.runStation(station, track)
        .catch((err) => console.error(`logger: ${station.slug}:`, err))
        .finally(() => {
          track.busy = false;
        });
    }
  }

  /** A station was deleted: its files go with it. */
  async remove(stationId: string): Promise<void> {
    this.tracks.delete(stationId);
    this.onDemand.forget(stationId);
    await rm(this.dir(stationId), { recursive: true, force: true });
  }

  /** Remove the files of stations that no longer exist, also those deleted while the engine was down. */
  async prune(wanted: Set<string>): Promise<void> {
    for (const name of await list(config.loggerDir)) {
      if (!wanted.has(name)) await this.remove(name);
    }
  }

  private async runStation(station: Station, track: Track): Promise<void> {
    const dir = this.dir(station.id);
    if (!(await exists(dir))) {
      track.pendingFiles = 0;
      track.pendingBytes = 0;
      return;
    }
    await this.collectOrphans(station, dir);
    const kept = await this.release(station, await this.finished(join(dir, KEPT_DIR), true));
    const all = await this.trim(station, track, [...kept, ...(await this.finished(dir))]);
    const files = all.filter((f) => !f.stored);
    track.pendingFiles = files.length;
    track.pendingBytes = files.reduce((sum, f) => sum + f.size, 0);
    track.keptFiles = all.length - files.length;
    track.keptBytes = all.reduce((sum, f) => sum + (f.stored ? f.size : 0), 0);

    await this.upload(station, track, dir, files);
    // After the uploads, in the same turn: no file moves while a broadcast is cut from it.
    await this.onDemand.run(station, dir, this.live(station.id)?.file ?? '');
  }

  private async upload(station: Station, track: Track, dir: string, files: Finished[]): Promise<void> {
    if (!loggerConfigured(station.logger) || files.length === 0) return;
    if (Date.now() < track.retryAt) return;

    const client = new S3Client(s3Options(station.logger.storage));
    for (const file of files) {
      const parsed = parseLoggerFileName(file.name);
      if (!parsed) continue;
      const key = loggerObjectKey(station.logger.storage.prefix, station.slug, parsed.startedAt, parsed.format);
      try {
        await client.write(key, Bun.file(file.path), { type: LOGGER_FILE_INFO[parsed.format].contentType });
      } catch (err) {
        track.failures += 1;
        track.retryAt = Date.now() + Math.min(track.failures * RETRY_STEP_MS, RETRY_MAX_MS);
        track.lastError = `Upload of ${file.name} failed: ${message(err)}`.slice(0, 500);
        track.lastErrorAt = new Date().toISOString();
        console.warn(`logger: ${station.slug}: ${track.lastError}`);
        return;
      }
      if (this.onDemand.needs(station, parsed.startedAt.getTime(), file.endMs)) {
        await mkdir(join(dir, KEPT_DIR), { recursive: true });
        await rename(file.path, join(dir, KEPT_DIR, file.name));
        track.keptFiles += 1;
        track.keptBytes += file.size;
      } else {
        await rm(file.path, { force: true });
      }
      track.failures = 0;
      track.retryAt = 0;
      track.lastError = null;
      track.uploadedFiles += 1;
      track.lastUploadAt = new Date().toISOString();
      track.lastUploadKey = key;
      track.pendingFiles -= 1;
      track.pendingBytes -= file.size;
      console.log(`logger: ${station.slug}: uploaded ${key} (${Math.round(file.size / 1024)} KiB)`);
    }
  }

  /** Files in recording/ that nothing writes to any more: finished if they hold audio, deleted if empty. */
  private async collectOrphans(station: Station, dir: string): Promise<void> {
    const recording = join(dir, 'recording');
    const current = this.live(station.id)?.file ?? '';
    for (const name of await list(recording)) {
      if (name === current || !parseLoggerFileName(name)) continue;
      const path = join(recording, name);
      const info = await stat(path).catch(() => null);
      if (!info || Date.now() - info.mtimeMs < ORPHAN_AGE_MS) continue;
      if (info.size === 0) await rm(path, { force: true });
      else await rename(path, join(dir, name)).catch(() => undefined);
    }
  }

  /** Finished files, oldest first: those waiting for upload in `dir`, or the stored ones in kept/. */
  private async finished(dir: string, stored = false): Promise<Finished[]> {
    const files: Finished[] = [];
    for (const name of await list(dir)) {
      if (!parseLoggerFileName(name)) continue;
      const path = join(dir, name);
      const info = await stat(path).catch(() => null);
      if (info?.isFile()) files.push({ name, path, size: info.size, endMs: info.mtimeMs, stored });
    }
    return files.sort(oldestFirst);
  }

  /** Delete the stored files that no broadcast needs any more. All of them, once the RadioTools connection is off. */
  private async release(station: Station, kept: Finished[]): Promise<Finished[]> {
    const needed: Finished[] = [];
    for (const file of kept) {
      if (this.onDemand.needs(station, parseInt(file.name, 10) * 1000, file.endMs)) needed.push(file);
      else await rm(file.path, { force: true });
    }
    return needed;
  }

  /** Keep what is on disk under its limit by deleting the oldest files, stored or not. */
  private async trim(station: Station, track: Track, files: Finished[]): Promise<Finished[]> {
    let total = files.reduce((sum, f) => sum + f.size, 0);
    const kept = [...files].sort(oldestFirst);
    while (kept.length > 0 && total > config.loggerBacklogBytes) {
      const oldest = kept.shift();
      if (!oldest) break;
      await rm(oldest.path, { force: true });
      total -= oldest.size;
      const limit = `${Math.round(config.loggerBacklogBytes / 1048576)} MiB`;
      if (oldest.stored) {
        // It is in the bucket: only the broadcast that needed it loses its recording, and says so itself.
        console.warn(`logger: ${station.slug}: backlog over ${limit}, deleted ${oldest.name}, which was kept for RadioTools`);
      } else {
        track.droppedFiles += 1;
        console.warn(`logger: ${station.slug}: backlog over ${limit}, deleted ${oldest.name} without upload`);
      }
    }
    return kept;
  }

  status(station: Station): LoggerStatus {
    const track = this.track(station.id);
    const live = this.live(station.id);
    return {
      configured: loggerConfigured(station.logger),
      recording: live?.recording ?? false,
      writeError: live?.error ?? '',
      pendingFiles: track.pendingFiles,
      pendingBytes: track.pendingBytes,
      uploadedFiles: track.uploadedFiles,
      lastUploadAt: track.lastUploadAt,
      lastUploadKey: track.lastUploadKey,
      lastError: track.lastError,
      lastErrorAt: track.lastErrorAt,
      droppedFiles: track.droppedFiles,
    };
  }

  /** The RadioTools connection of a station, undefined while it has none. */
  onDemandStatus(station: Station): OnDemandStatus | undefined {
    const track = this.track(station.id);
    return this.onDemand.status(station, { files: track.keptFiles, bytes: track.keptBytes });
  }

  /** Make sure the base directory exists. */
  async prepare(): Promise<void> {
    await mkdir(config.loggerDir, { recursive: true });
  }
}

function oldestFirst(a: Finished, b: Finished): number {
  return parseInt(a.name, 10) - parseInt(b.name, 10);
}

async function exists(path: string): Promise<boolean> {
  return stat(path)
    .then(() => true)
    .catch(() => false);
}

async function list(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}
