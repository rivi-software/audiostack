import { readdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  describeRadioToolsError,
  hasAired,
  ON_DEMAND,
  parseLoggerFileName,
  RADIOTOOLS_LOGGER_FORMAT,
  RADIOTOOLS_MAX_BYTES,
  RADIOTOOLS_MAX_DURATION_SEC,
  RadioToolsClient,
  RadioToolsError,
  radioToolsActive,
  utcDate,
  wantedBroadcasts,
  type OnDemandNotice,
  type OnDemandStatus,
  type RadioToolsBroadcast,
  type Station,
} from '@audiostack/shared';
import { storageError, storedHourFiles } from './bucket.ts';
import { config } from './config.ts';
import { infoFrame, scanMp3, type RangeReader } from './mp3.ts';

/**
 * Recordings for RadioTools: after a broadcast has aired, it is cut out of
 * the logger's hour files, uploaded to RadioTools' media library and attached
 * to the broadcast as its on-demand recording, unpublished.
 *
 * Nothing is written for a cut: it is a list of byte ranges of the hour
 * files, read when a part is uploaded. Hour files that are gone from the
 * server are read from the logger's object storage.
 */

/** Hour files that are stored already, but that a broadcast still needs. */
export const KEPT_DIR = 'kept';
const STATE_FILE = 'ondemand.json';

/** Waits between attempts for one broadcast: 2, 4, 8 ... minutes, at most an hour. */
const RETRY_FIRST_MS = 2 * 60_000;
const RETRY_MAX_MS = 60 * 60_000;
/** Waits between planning reads that fail, growing with every failure. */
const READ_RETRY_STEP_MS = 60_000;
const READ_RETRY_MAX_MS = 15 * 60_000;
/** A file and a broadcast that are this close do not count as touching. */
const EDGE_MS = 5000;
const NOTICES_KEPT = 30;
/** Hour files stay this long after the connection is switched off: it may only be off while someone fills in another token. */
const OFF_KEEP_MS = 3600_000;
/** What is remembered about a broadcast goes this long after its end: past it, the broadcast is not looked at any more. */
const FORGET_MS = ON_DEMAND.giveUpMs + ON_DEMAND.afterGiveUpMs + 3600_000;
/** The planning read, among the things that can fail and work again. */
const PLANNING = 'planning';

/** An hour file of the logger, wherever it is on its way. */
export interface HourFile {
  name: string;
  /** The moment the file was opened: its name. */
  startMs: number;
  size: number;
  read: RangeReader;
}

export type Segment = { bytes: Uint8Array } | { name: string; offset: number; length: number };

export interface CutPlan {
  segments: Segment[];
  bytes: number;
  /** Seconds of audio in the cut. */
  durationSec: number;
  /** Seconds of the broadcast that no file holds. */
  missingSec: number;
}

function segmentLength(segment: Segment): number {
  return 'bytes' in segment ? segment.bytes.length : segment.length;
}

/**
 * Find the audio from `startMs` to `endMs` in the hour files. A file holds
 * the audio from the second in its name on, one frame after another, so a
 * frame's moment follows from its place in the file.
 */
export async function planCut(files: HourFile[], startMs: number, endMs: number): Promise<CutPlan> {
  const sorted = [...files].sort((a, b) => a.startMs - b.startMs);
  const segments: Segment[] = [];
  let frames = 0;
  let durationSec = 0;
  let header: Uint8Array | null = null;
  /** Up to where the files before this one reach. */
  let coveredUntil = startMs;
  for (const [i, file] of sorted.entries()) {
    if (file.startMs >= endMs) break;
    // A file ends before the next one starts.
    const next = sorted[i + 1];
    if (next && next.startMs <= startMs) continue;
    const scan = await scanMp3(file.read, file.size, (Math.max(startMs, coveredUntil) - file.startMs) / 1000, (endMs - file.startMs) / 1000);
    for (const run of scan.runs) segments.push({ name: file.name, offset: run.offset, length: run.length });
    frames += scan.selected;
    durationSec += scan.selected * scan.frameSec;
    header ??= scan.header;
    coveredUntil = Math.max(coveredUntil, file.startMs + scan.frames * scan.frameSec * 1000);
  }
  const audioBytes = segments.reduce((sum, s) => sum + segmentLength(s), 0);
  if (header && frames > 0) segments.unshift({ bytes: infoFrame(header, frames, audioBytes) });
  return {
    segments,
    bytes: segments.reduce((sum, s) => sum + segmentLength(s), 0),
    durationSec,
    missingSec: Math.max(0, (endMs - startMs) / 1000 - durationSec),
  };
}

/** Bytes [start, end) of a cut. `read` reads from an hour file by name. */
export async function readCut(segments: Segment[], start: number, end: number, read: (name: string, start: number, end: number) => Promise<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const out = new Uint8Array(end - start);
  let at = 0;
  for (const segment of segments) {
    const length = segmentLength(segment);
    const from = Math.max(start, at);
    const to = Math.min(end, at + length);
    if (from < to) {
      const piece = 'bytes' in segment ? segment.bytes.subarray(from - at, to - at) : await read(segment.name, segment.offset + from - at, segment.offset + to - at);
      if (piece.length !== to - from) throw new Error(`An hour file of the logger changed while it was read (${'name' in segment ? segment.name : 'header'})`);
      out.set(piece, from - start);
    }
    at += length;
    if (at >= end) break;
  }
  return out;
}

interface Saved {
  /** Broadcasts that are dealt with (added, skipped or given up on): id -> end, in ms. */
  done: Record<string, number>;
  /** Audio that is uploaded but not attached yet, so a retry does not upload it twice. */
  uploaded: Record<string, { assetId: string; versionId: string; endsAt: number }>;
}

interface Retry {
  failures: number;
  retryAt: number;
  error: string | null;
}

interface Track {
  saved: Saved | null;
  /** When the connection was last seen switched on. 0 while it never was. */
  activeAt: number;
  /** From the last planning read that worked. */
  wanted: RadioToolsBroadcast[];
  /** Shows that asked for their recordings in that read. Null before one worked. */
  shows: number | null;
  readAt: number;
  readFailures: number;
  readRetryAt: number;
  readError: string | null;
  retries: Map<string, Retry>;
  /** What a reported failure that has not recovered is about: the planning read, or a broadcast by its id. */
  failing: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  attached: number;
  lastAttachedAt: string | null;
  lastAttachedTitle: string | null;
  notices: OnDemandNotice[];
}

function minutes(seconds: number): string {
  const m = Math.round(seconds / 60);
  return m < 1 ? `${Math.round(seconds)} seconds` : `${m} minute${m === 1 ? '' : 's'}`;
}

/** "2026-12-19 14:00", in the station's own time when RadioTools sent it. */
function startText(broadcast: RadioToolsBroadcast): string {
  if (broadcast.localDate && broadcast.startTime) return `${broadcast.localDate} ${broadcast.startTime}`;
  return `${broadcast.startsAt.slice(0, 16).replace('T', ' ')} UTC`;
}

/** "Ochtendshow" (2026-12-19 14:00) */
function label(broadcast: RadioToolsBroadcast): string {
  return `"${broadcast.title || 'Untitled broadcast'}" (${startText(broadcast)})`;
}

/** Why something failed, as the middle of a sentence: without the full stop RadioTools may end its reason with. */
function reasonOf(err: unknown): string {
  return describeRadioToolsError(err).slice(0, 500).replace(/\.+$/, '');
}

/** An answer that stays the same however often it is asked: the file or the request itself is refused. */
function refused(err: unknown): err is RadioToolsError {
  return err instanceof RadioToolsError && (err.status === 400 || err.status === 413 || err.status === 422);
}

export class OnDemand {
  private readonly tracks = new Map<string, Track>();
  private lastNoticeId = 0;

  constructor(
    private readonly clientFor: (station: Station) => RadioToolsClient = (station) => new RadioToolsClient(station.radiotools),
    private readonly now: () => number = Date.now,
  ) {}

  private track(stationId: string): Track {
    let track = this.tracks.get(stationId);
    if (!track) {
      track = {
        saved: null,
        activeAt: 0,
        wanted: [],
        shows: null,
        readAt: 0,
        readFailures: 0,
        readRetryAt: 0,
        readError: null,
        retries: new Map(),
        failing: null,
        lastError: null,
        lastErrorAt: null,
        attached: 0,
        lastAttachedAt: null,
        lastAttachedTitle: null,
        notices: [],
      };
      this.tracks.set(stationId, track);
    }
    return track;
  }

  forget(stationId: string): void {
    this.tracks.delete(stationId);
  }

  private notice(track: Track, level: OnDemandNotice['level'], type: string, message: string): void {
    // Ids keep increasing over a restart of the engine, so the controller never takes a new notice for an old one.
    this.lastNoticeId = Math.max(this.lastNoticeId + 1, this.now());
    track.notices.push({ id: this.lastNoticeId, level, type, message: message.slice(0, 1000) });
    if (track.notices.length > NOTICES_KEPT) track.notices.splice(0, track.notices.length - NOTICES_KEPT);
  }

  /** Broadcasts that still have to get their recording, as far as the last planning read knows. */
  private open(track: Track): RadioToolsBroadcast[] {
    const done = track.saved?.done ?? {};
    return track.wanted.filter((b) => done[b.id] === undefined);
  }

  /**
   * Whether an hour file that is stored already must stay on the server: a
   * broadcast that has not got its recording yet overlaps it. While the
   * planning is not known, or for audio from after it was last read, every
   * file may be needed, as long as a broadcast in it could still be added.
   * The same goes for a while after the connection is switched off.
   */
  needs(station: Station, fileStartMs: number, fileEndMs: number): boolean {
    const track = this.track(station.id);
    if (!radioToolsActive(station) && (track.activeAt === 0 || track.activeAt + OFF_KEEP_MS < this.now())) return false;
    if (fileEndMs + ON_DEMAND.giveUpMs + RADIOTOOLS_MAX_DURATION_SEC * 1000 < this.now()) return false;
    if (track.readAt === 0 || fileEndMs > track.readAt) return true;
    return this.open(track).some((b) => Date.parse(b.startsAt) < fileEndMs - EDGE_MS && Date.parse(b.endsAt) > fileStartMs + EDGE_MS);
  }

  status(station: Station, kept: { files: number; bytes: number }): OnDemandStatus | undefined {
    if (!radioToolsActive(station)) return undefined;
    const track = this.track(station.id);
    const now = this.now();
    return {
      scheduleReadAt: track.readAt ? new Date(track.readAt).toISOString() : null,
      shows: track.shows,
      lastError: track.lastError,
      lastErrorAt: track.lastErrorAt,
      attached: track.attached,
      lastAttachedAt: track.lastAttachedAt,
      lastAttachedTitle: track.lastAttachedTitle,
      waiting: this.open(track).filter((b) => Date.parse(b.startsAt) <= now).length,
      keptFiles: kept.files,
      keptBytes: kept.bytes,
      notices: track.notices,
    };
  }

  /**
   * One round for one station: read the planning when it is time to, and
   * deal with one broadcast that is due. `dir` is the station's logger
   * directory, `liveFile` the name of the file being recorded now.
   */
  async run(station: Station, dir: string, liveFile: string): Promise<void> {
    const track = this.track(station.id);
    if (!radioToolsActive(station)) {
      // Switched off: what is known about the planning is out of date when it comes back.
      track.wanted = [];
      track.shows = null;
      track.readAt = 0;
      track.readError = null;
      track.retries.clear();
      track.failing = null;
      track.lastError = null;
      return;
    }
    const now = this.now();
    track.activeAt = now;
    track.saved ??= await this.load(dir);
    const saved = track.saved;
    const client = this.clientFor(station);
    /** What worked in this round: the planning read, or the broadcast with this id. */
    const worked = new Set<string>();

    // Read again when it is time to, and before a broadcast that ended since is dealt with: it may have been cancelled.
    const ended = this.open(track).some((b) => Date.parse(b.endsAt) > track.readAt && Date.parse(b.endsAt) + ON_DEMAND.settleMs <= now);
    if (now >= track.readRetryAt && (track.readAt === 0 || now - track.readAt >= config.onDemandPollMs || ended || track.readError)) {
      try {
        // Dates are the station's own, in a time zone this does not know: a day to spare on both sides.
        const planning = await client.planning(utcDate(now, -2), utcDate(now, 1));
        track.wanted = wantedBroadcasts(planning, now);
        track.shows = planning.autoOnDemandProgramIds.length;
        track.readAt = now;
        track.readFailures = 0;
        track.readRetryAt = 0;
        track.readError = null;
        worked.add(PLANNING);
      } catch (err) {
        track.readFailures += 1;
        track.readRetryAt = now + Math.min(track.readFailures * READ_RETRY_STEP_MS, READ_RETRY_MAX_MS);
        track.readError = `The planning could not be read: ${reasonOf(err)}`;
        console.warn(`ondemand: ${station.slug}: ${track.readError}`);
      }
    }

    let changed = false;
    for (const [id, endsAt] of Object.entries(saved.done)) {
      // Past this, the broadcast is no longer looked at.
      if (endsAt + FORGET_MS < now) {
        delete saved.done[id];
        changed = true;
      }
    }
    for (const [id, upload] of Object.entries(saved.uploaded)) {
      if (upload.endsAt + FORGET_MS < now) {
        delete saved.uploaded[id];
        changed = true;
      }
    }

    for (const broadcast of this.open(track)) {
      const endsAt = Date.parse(broadcast.endsAt);
      if (endsAt + ON_DEMAND.giveUpMs > now) continue;
      const reason = track.retries.get(broadcast.id)?.error;
      this.settle(track, broadcast, 'warning', `${label(broadcast)} was not added to RadioTools: it did not work within ${ON_DEMAND.giveUpMs / 3600_000} hours of its end${reason ? ` (${reason})` : ''}`);
      changed = true;
    }

    // The planning tells whether a broadcast has aired, so nothing is cut on a planning that is out of date.
    const fresh = track.readAt > 0 && now - track.readAt < Math.max(2 * config.onDemandPollMs, 60_000);
    const due = fresh
      ? this.open(track).find((b) => hasAired(b, now) && Date.parse(b.endsAt) + ON_DEMAND.settleMs <= now && Date.parse(b.endsAt) <= track.readAt && (track.retries.get(b.id)?.retryAt ?? 0) <= now)
      : undefined;
    if (due) {
      const retry = track.retries.get(due.id) ?? { failures: 0, retryAt: 0, error: null };
      track.retries.set(due.id, retry);
      try {
        const outcome = await this.attempt(station, track, due, client, dir, liveFile, retry);
        if (outcome !== 'wait') changed = true;
        if (outcome === 'added' || outcome === 'left') worked.add(due.id);
      } catch (err) {
        retry.failures += 1;
        retry.retryAt = now + Math.min(RETRY_FIRST_MS * 2 ** (retry.failures - 1), RETRY_MAX_MS);
        retry.error = reasonOf(err);
        console.warn(`ondemand: ${station.slug}: ${label(due)}: ${retry.error}`);
      }
    }
    if (changed) await this.save(dir, saved);

    const failingBroadcast = this.open(track).find((b) => track.retries.get(b.id)?.error);
    const error = track.readError ?? (failingBroadcast ? `${label(failingBroadcast)} could not be added: ${track.retries.get(failingBroadcast.id)?.error}` : null);
    if (error && error !== track.lastError) track.lastErrorAt = new Date(now).toISOString();
    track.lastError = error;
    const source = track.readError ? PLANNING : (failingBroadcast?.id ?? null);
    if (source && !track.failing) this.notice(track, 'warning', 'ondemand_failed', `RadioTools: ${error}. It is tried again.`);
    // What failed works again. Not when the broadcast that failed was given up on: that is no recovery.
    if (!source && track.failing && worked.has(track.failing)) this.notice(track, 'info', 'ondemand_recovered', 'RadioTools: recordings are added again');
    track.failing = source;
  }

  /** The broadcast is dealt with: it is not looked at again. */
  private settle(track: Track, broadcast: RadioToolsBroadcast, level: OnDemandNotice['level'] | null, message: string): void {
    if (track.saved) {
      track.saved.done[broadcast.id] = Date.parse(broadcast.endsAt);
      delete track.saved.uploaded[broadcast.id];
    }
    track.retries.delete(broadcast.id);
    if (level) this.notice(track, level, level === 'info' ? 'ondemand_attached' : 'ondemand_skipped', message);
  }

  /**
   * Cut, upload and attach one broadcast. "added": it has its recording.
   * "left": it had one already. "skipped": it gets none, and a notice says
   * why. "wait": not yet. Throws what may be tried again.
   */
  private async attempt(station: Station, track: Track, broadcast: RadioToolsBroadcast, client: RadioToolsClient, dir: string, liveFile: string, retry: Retry): Promise<'added' | 'left' | 'skipped' | 'wait'> {
    const now = this.now();
    const startMs = Date.parse(broadcast.startsAt);
    const endMs = Date.parse(broadcast.endsAt);
    const saved = track.saved;
    if (!saved) return 'wait';

    let audio = saved.uploaded[broadcast.id];
    if (!audio) {
      const lengthSec = (endMs - startMs) / 1000;
      // Too long, also without the most that may be missing: known before a day of audio is read.
      if (lengthSec - ON_DEMAND.toleranceSec > RADIOTOOLS_MAX_DURATION_SEC) {
        this.settle(track, broadcast, 'warning', `${label(broadcast)} was not added to RadioTools: it lasts ${minutes(lengthSec)}, and RadioTools takes recordings of at most ${RADIOTOOLS_MAX_DURATION_SEC / 3600} hours`);
        return 'skipped';
      }
      let files = await hourFiles(dir, liveFile);
      let plan = await planCut(files, startMs, endMs);
      if (plan.missingSec > ON_DEMAND.toleranceSec) {
        // The file of the last hour may still be on its way.
        if (now < endMs + ON_DEMAND.graceMs) {
          retry.retryAt = now + 30_000;
          return 'wait';
        }
        // Gone from the server, for example because the show asked for its recordings only after they were stored.
        try {
          const local = new Set(files.map((f) => f.name));
          files = [...files, ...(await storedHourFiles(station, startMs, endMs)).filter((f) => !local.has(f.name))];
          plan = await planCut(files, startMs, endMs);
        } catch (err) {
          throw new Error(
            `${minutes(plan.missingSec)} of its ${minutes(lengthSec)} are not on the server any more, and the object storage of the logger could not be read: ${storageError(err).replace(/\.+$/, '')}. Check that the key may list and read the bucket`,
          );
        }
      }
      if (plan.missingSec > ON_DEMAND.toleranceSec) {
        this.settle(track, broadcast, 'warning', `${label(broadcast)} was not added to RadioTools: ${minutes(plan.missingSec)} of its ${minutes(lengthSec)} are missing from the logger's recordings`);
        return 'skipped';
      }
      if (plan.bytes > RADIOTOOLS_MAX_BYTES || plan.durationSec > RADIOTOOLS_MAX_DURATION_SEC) {
        this.settle(track, broadcast, 'warning', `${label(broadcast)} was not added to RadioTools: its recording (${minutes(plan.durationSec)}, ${Math.round(plan.bytes / 1048576)} MiB) is over RadioTools' limit of 6 hours and 500 MiB. A lower logger bitrate makes smaller files.`);
        return 'skipped';
      }
      if (await client.hasRecording(broadcast.id)) {
        console.log(`ondemand: ${station.slug}: ${label(broadcast)} has a recording already`);
        this.settle(track, broadcast, null, '');
        return 'left';
      }
      const title = `${broadcast.title || 'Recording'} ${startText(broadcast)}`;
      try {
        audio = {
          ...(await client.uploadAudio(title, plan.bytes, (start, end) => readCut(plan.segments, start, end, (name, from, to) => readHourFile(files, name, from, to)))),
          endsAt: endMs,
        };
      } catch (err) {
        if (!refused(err)) throw err;
        this.settle(track, broadcast, 'warning', `${label(broadcast)} was not added to RadioTools, which refused its recording: ${err.message.replace(/\.+$/, '')}`);
        return 'skipped';
      }
      saved.uploaded[broadcast.id] = audio;
      await this.save(dir, saved);
    }

    let outcome: 'attached' | 'conflict';
    try {
      outcome = await client.attachRecording(broadcast.id, audio);
    } catch (err) {
      // 404: the broadcast was removed from the planning.
      if (!refused(err) && !(err instanceof RadioToolsError && err.status === 404)) throw err;
      this.settle(track, broadcast, 'warning', `${label(broadcast)} was not added to RadioTools, which refused the recording for this broadcast: ${err.message.replace(/\.+$/, '')}. The audio is in RadioTools' media library, not used.`);
      return 'skipped';
    }
    if (outcome === 'conflict') {
      // Staff added a recording in the meantime: theirs stays. The upload remains in the media library, unused.
      console.log(`ondemand: ${station.slug}: ${label(broadcast)} got a recording in the meantime, left as it is`);
      this.settle(track, broadcast, null, '');
      return 'left';
    }
    track.attached += 1;
    track.lastAttachedAt = new Date(now).toISOString();
    track.lastAttachedTitle = broadcast.title;
    console.log(`ondemand: ${station.slug}: added ${label(broadcast)} to RadioTools`);
    this.settle(track, broadcast, 'info', `${label(broadcast)} was added to RadioTools as an unpublished on-demand recording`);
    return 'added';
  }

  private async load(dir: string): Promise<Saved> {
    try {
      const stored = (await Bun.file(join(dir, STATE_FILE)).json()) as Partial<Saved>;
      return { done: stored.done ?? {}, uploaded: stored.uploaded ?? {} };
    } catch {
      return { done: {}, uploaded: {} };
    }
  }

  private async save(dir: string, saved: Saved): Promise<void> {
    const path = join(dir, STATE_FILE);
    await Bun.write(`${path}.tmp`, JSON.stringify(saved));
    await rename(`${path}.tmp`, path);
  }
}

/** Where an hour file can be: kept after its upload, waiting for it, or still being recorded. */
function places(dir: string): string[] {
  return [join(dir, KEPT_DIR), dir, join(dir, 'recording')];
}

/** The hour files a cut can use: the finished ones, and the one being recorded now. */
export async function hourFiles(dir: string, liveFile: string): Promise<HourFile[]> {
  const files = new Map<string, HourFile>();
  for (const place of places(dir)) {
    const recording = place.endsWith('recording');
    for (const name of await readdir(place).catch(() => [])) {
      const parsed = parseLoggerFileName(name);
      if (!parsed || parsed.format !== RADIOTOOLS_LOGGER_FORMAT || files.has(name)) continue;
      // A file in recording/ that nothing writes to is finished by the uploader first.
      if (recording && name !== liveFile) continue;
      const path = join(place, name);
      const info = await stat(path).catch(() => null);
      if (info?.isFile()) files.set(name, { name, startMs: parsed.startedAt.getTime(), size: info.size, read: (start, end) => readLocal(dir, name, start, end) });
    }
  }
  return [...files.values()];
}

async function readHourFile(files: HourFile[], name: string, start: number, end: number): Promise<Uint8Array> {
  const file = files.find((f) => f.name === name);
  if (!file) throw new Error(`The hour file ${name} of the logger is gone`);
  return file.read(start, end);
}

/** A file moves when its hour ends and when it is stored: look for it where it is now. */
async function readLocal(dir: string, name: string, start: number, end: number): Promise<Uint8Array> {
  for (const place of places(dir)) {
    const file = Bun.file(join(place, name));
    if (await file.exists()) return new Uint8Array(await file.slice(start, end).arrayBuffer());
  }
  throw new Error(`The hour file ${name} of the logger is gone`);
}
