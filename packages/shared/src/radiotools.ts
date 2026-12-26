import type { RadioToolsSettings } from './schema.ts';

/**
 * RadioTools, RIVI's station workspace: the client the engine uses to add a
 * broadcast's recording, and the rules for which broadcasts get one.
 *
 * RadioTools plans broadcasts, and holds one on-demand recording per aired
 * broadcast as an audio file in the station's media library. A machine
 * credential (a bearer token) reads the planning, uploads the audio and
 * attaches it. The recording arrives unpublished: staff publish it there.
 *
 * Kept free of Bun types so the dashboard can import this module.
 */

/** RadioTools' media library takes one file of at most this size ... */
export const RADIOTOOLS_MAX_BYTES = 500 * 1024 * 1024;
/** ... and of at most this length. */
export const RADIOTOOLS_MAX_DURATION_SEC = 6 * 3600;
/** Uploads go in parts of exactly this size; only the last one is smaller. */
export const RADIOTOOLS_PART_BYTES = 5 * 1024 * 1024;

export const ON_DEMAND = {
  /** A broadcast is cut once its end is this long ago, so the last audio is on disk. */
  settleMs: 90_000,
  /** Audio that is still missing this long after the end will not arrive any more. */
  graceMs: 10 * 60_000,
  /** A broadcast that could not be added this long after its end is given up on. */
  giveUpMs: 24 * 3600_000,
  /** How long after that a broadcast is still looked at, so that giving up on it is reported. */
  afterGiveUpMs: 2 * 3600_000,
  /** Most audio a recording may lack, in total. More than this and nothing is uploaded. */
  toleranceSec: 60,
} as const;

/** A broadcast, as much of it as the planning read carries and this needs. */
export interface RadioToolsBroadcast {
  id: string;
  programId: string;
  title: string;
  /** Instants, ISO 8601. */
  startsAt: string;
  endsAt: string;
  status: string;
  /** The start in the station's own time: "2026-12-19" and "14:00". "" when the read left them out. */
  localDate: string;
  startTime: string;
  /** The broadcast has an on-demand recording already. */
  hasRecording: boolean;
}

export interface RadioToolsPlanning {
  broadcasts: RadioToolsBroadcast[];
  /** Shows whose aired broadcasts get their recording by themselves. */
  autoOnDemandProgramIds: string[];
}

/** A refusal by RadioTools, or no answer at all (`status` 0). */
export class RadioToolsError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** RadioTools' error code, for example "REVISION_CONFLICT". "" when it sent none. */
    readonly code = '',
  ) {
    super(message);
    this.name = 'RadioToolsError';
  }
}

/** Reads bytes [start, end) of the audio to upload. */
export type ByteReader = (start: number, end: number) => Promise<Uint8Array<ArrayBuffer>>;

export interface RadioToolsClientOptions {
  /** For most requests. */
  timeoutMs?: number;
  /** For one part of an upload. */
  partTimeoutMs?: number;
  /** For finalize, which checks the whole file on RadioTools' side. */
  finalizeTimeoutMs?: number;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseBroadcast(raw: unknown): RadioToolsBroadcast | null {
  const b = record(raw);
  const id = text(b.id);
  const startsAt = text(b.startsAt);
  const endsAt = text(b.endsAt);
  if (!id || !Number.isFinite(Date.parse(startsAt)) || !Number.isFinite(Date.parse(endsAt))) return null;
  return {
    id,
    programId: text(b.programId),
    title: text(b.title),
    startsAt,
    endsAt,
    status: text(b.status),
    localDate: text(b.localDate),
    startTime: text(b.startTime),
    hasRecording: b.recording !== null && b.recording !== undefined,
  };
}

/** The part of a planning read this needs. A missing `autoOnDemandProgramIds` reads as no show. */
export function parsePlanning(raw: unknown): RadioToolsPlanning | null {
  const body = record(raw);
  if (!Array.isArray(body.broadcasts)) return null;
  const ids = Array.isArray(body.autoOnDemandProgramIds) ? body.autoOnDemandProgramIds.filter((id): id is string => typeof id === 'string') : [];
  return {
    broadcasts: body.broadcasts.map(parseBroadcast).filter((b): b is RadioToolsBroadcast => b !== null),
    autoOnDemandProgramIds: ids,
  };
}

/**
 * RadioTools' own rule for a broadcast that has aired (`aired` in its
 * on-demand.ts): it ended, was not cancelled and is not on air any more. A
 * broadcast nobody started in RadioTools keeps the status "scheduled" after
 * its time, and counts as aired too.
 */
export function hasAired(broadcast: Pick<RadioToolsBroadcast, 'status' | 'endsAt'>, now: number): boolean {
  return broadcast.status !== 'cancelled' && broadcast.status !== 'live' && Date.parse(broadcast.endsAt) <= now;
}

/**
 * The broadcasts that should get a recording from the logger: of a show that
 * asks for it, not cancelled, without a recording, and not ended long before
 * the time after which they are given up on. Includes broadcasts that are on
 * air or still to come: their audio must be kept. Oldest first.
 */
export function wantedBroadcasts(planning: RadioToolsPlanning, now: number): RadioToolsBroadcast[] {
  const shows = new Set(planning.autoOnDemandProgramIds);
  return planning.broadcasts
    .filter((b) => shows.has(b.programId) && b.status !== 'cancelled' && !b.hasRecording)
    .filter((b) => Date.parse(b.endsAt) > Date.parse(b.startsAt) && Date.parse(b.endsAt) + ON_DEMAND.giveUpMs + ON_DEMAND.afterGiveUpMs > now)
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
}

/** "2026-12-19", the UTC date of `ms` moved by `days`. */
export function utcDate(ms: number, days = 0): string {
  return new Date(ms + days * 86_400_000).toISOString().slice(0, 10);
}

/** What went wrong, for an operator: says what to check for the answers a wrong setting gives. */
export function describeRadioToolsError(err: unknown): string {
  if (!(err instanceof RadioToolsError)) return err instanceof Error ? err.message : String(err);
  switch (err.status) {
    case 0:
      return `RadioTools cannot be reached: ${err.message}. Check the address`;
    case 401:
      return 'RadioTools did not accept the token (401). Check the token, and that it has not expired or been revoked';
    case 403:
      return 'RadioTools refused the token for this station (403). Check the token, its scopes (schedule:read, schedule:write, content:read, content:write) and the station id';
    case 404:
      return `RadioTools did not find this (404): ${err.message}. Check the address and the station id`;
    default:
      return `RadioTools answered HTTP ${err.status}: ${err.message}`;
  }
}

/** The address without the slashes at its end, read from the end so a long run of them costs one pass. */
function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
}

/**
 * Talks to one station in RadioTools with a machine credential.
 *
 *   GET  {url}/api/v1/management/stations/{station}/planning?fromDate=&throughDate=
 *   GET  {url}/api/v1/management/stations/{station}/planning/broadcasts/{id}/recording
 *   PUT  {url}/api/v1/management/stations/{station}/planning/broadcasts/{id}/recording
 *   POST {url}/api/media/stations/{station}/uploads
 *   PUT  {url}/api/media/stations/{station}/uploads/{upload}/parts/{n}
 *   POST {url}/api/media/stations/{station}/uploads/{upload}/finalize
 *   GET, DELETE {url}/api/media/stations/{station}/uploads/{upload}
 */
export class RadioToolsClient {
  private readonly base: string;
  private readonly stationId: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly partTimeoutMs: number;
  private readonly finalizeTimeoutMs: number;

  constructor(settings: Pick<RadioToolsSettings, 'url' | 'stationId' | 'token'>, options: RadioToolsClientOptions = {}) {
    this.base = withoutTrailingSlashes(settings.url);
    this.stationId = encodeURIComponent(settings.stationId);
    this.token = settings.token;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.partTimeoutMs = options.partTimeoutMs ?? 120_000;
    this.finalizeTimeoutMs = options.finalizeTimeoutMs ?? 300_000;
  }

  private get planningUrl(): string {
    return `${this.base}/api/v1/management/stations/${this.stationId}/planning`;
  }

  private get uploadsUrl(): string {
    return `${this.base}/api/media/stations/${this.stationId}/uploads`;
  }

  /** One request. Returns the JSON of a 2xx answer; throws RadioToolsError for anything else. */
  private async request(method: string, url: string, body?: { json: unknown } | { bytes: Uint8Array<ArrayBuffer> }, timeoutMs = this.timeoutMs): Promise<unknown> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}`, Accept: 'application/json', 'User-Agent': 'AudioStack' };
    // RadioTools refuses a write that does not name its own origin with a 403, before it looks at the token.
    if (method !== 'GET') headers.Origin = new URL(url).origin;
    let payload: string | Uint8Array<ArrayBuffer> | undefined;
    if (body && 'json' in body) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body.json);
    } else if (body) {
      headers['Content-Type'] = 'application/octet-stream';
      payload = body.bytes;
    }
    let res: Response;
    try {
      // A redirect is not followed: the token must not travel to another address than the one filled in.
      res = await fetch(url, { method, headers, body: payload, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const reason = err instanceof Error ? (err.name === 'TimeoutError' ? `no answer within ${Math.round(timeoutMs / 1000)} seconds` : err.message) : String(err);
      throw new RadioToolsError(reason, 0);
    }
    const raw = await res.text().catch(() => '');
    let parsed: unknown = null;
    try {
      parsed = raw === '' ? null : JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    if (res.status >= 300 && res.status < 400) {
      throw new RadioToolsError(`the address redirects to ${res.headers.get('location') ?? 'another address'}; fill in that address`, res.status);
    }
    if (!res.ok) {
      const error = record(record(parsed).error);
      const issues = Array.isArray(error.issues) ? error.issues.map((issue) => text(record(issue).message)).filter(Boolean) : [];
      const message = [text(error.message), ...issues].filter(Boolean).join(': ') || res.statusText || 'no reason given';
      throw new RadioToolsError(message.slice(0, 400), res.status, text(error.code));
    }
    if (parsed === undefined) throw new RadioToolsError('the address answered, but not as RadioTools does. Check the address', res.status);
    return parsed;
  }

  /** The planning of the station's local dates `fromDate` to `throughDate` ("2026-12-19"), at most 42 days. */
  async planning(fromDate: string, throughDate: string): Promise<RadioToolsPlanning> {
    const raw = await this.request('GET', `${this.planningUrl}?fromDate=${fromDate}&throughDate=${throughDate}`);
    const planning = parsePlanning(raw);
    if (!planning) throw new RadioToolsError('the address answered, but not with a planning. Check the address', 200);
    return planning;
  }

  /** Whether the broadcast has a recording now. Asked right before an upload, so staff's own recording is not doubled. */
  async hasRecording(broadcastId: string): Promise<boolean> {
    try {
      await this.request('GET', `${this.planningUrl}/broadcasts/${encodeURIComponent(broadcastId)}/recording`);
      return true;
    } catch (err) {
      if (err instanceof RadioToolsError && err.status === 404) return false;
      throw err;
    }
  }

  /**
   * Upload one audio file to the station's media library, in parts, and have
   * RadioTools check and store it. An upload that fails is cancelled, so it
   * does not keep its place in the station's storage.
   */
  async uploadAudio(title: string, size: number, read: ByteReader): Promise<{ assetId: string; versionId: string }> {
    const started = record(await this.request('POST', this.uploadsUrl, { json: { size, title: title.slice(0, 200) } }));
    const uploadId = text(started.id);
    if (!uploadId) throw new RadioToolsError('RadioTools started no upload', 200);
    const upload = `${this.uploadsUrl}/${encodeURIComponent(uploadId)}`;
    try {
      const parts = Math.ceil(size / RADIOTOOLS_PART_BYTES);
      for (let part = 1; part <= parts; part++) {
        const start = (part - 1) * RADIOTOOLS_PART_BYTES;
        const bytes = await read(start, Math.min(start + RADIOTOOLS_PART_BYTES, size));
        await this.putPart(`${upload}/parts/${part}`, bytes);
      }
      const stored = await this.finalize(upload);
      if (!stored.assetId || !stored.versionId) throw new RadioToolsError('RadioTools stored the file but named no asset', 200);
      return stored;
    } catch (err) {
      await this.request('DELETE', upload).catch(() => undefined);
      throw err;
    }
  }

  /** A part that was lost on the way is safe to send again. */
  private async putPart(url: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.request('PUT', url, { bytes }, this.partTimeoutMs);
        return;
      } catch (err) {
        const again = err instanceof RadioToolsError && (err.status === 0 || err.status >= 500) && attempt < 3;
        if (!again) throw err;
      }
    }
  }

  /**
   * Finalize, and when that fails, look at the upload: it may be stored after
   * all (the answer was lost), or carry the reason RadioTools refused the file.
   */
  private async finalize(upload: string): Promise<{ assetId: string; versionId: string }> {
    try {
      // The answer is the asset: its `id` is the asset's.
      const asset = record(await this.request('POST', `${upload}/finalize`, undefined, this.finalizeTimeoutMs));
      return { assetId: text(asset.id), versionId: text(asset.versionId) };
    } catch (err) {
      // The answer is the upload: its `id` is the upload's own.
      const state = record(await this.request('GET', upload).catch(() => null));
      if (state.state === 'ready') return { assetId: text(state.assetId), versionId: text(state.versionId) };
      const reason = text(state.error);
      if (reason && err instanceof RadioToolsError) throw new RadioToolsError(`RadioTools refused the file: ${reason}`, err.status, err.code);
      throw err;
    }
  }

  /**
   * Attach an uploaded file to a broadcast as its on-demand recording,
   * unpublished. Only a first recording: when the broadcast got one in the
   * meantime, that one stays and this answers "conflict".
   */
  async attachRecording(broadcastId: string, audio: { assetId: string; versionId: string }): Promise<'attached' | 'conflict'> {
    try {
      await this.request('PUT', `${this.planningUrl}/broadcasts/${encodeURIComponent(broadcastId)}/recording`, {
        json: { assetId: audio.assetId, versionId: audio.versionId, published: false, description: '', expectedRevision: 0 },
      });
      return 'attached';
    } catch (err) {
      if (err instanceof RadioToolsError && err.status === 409) return 'conflict';
      throw err;
    }
  }
}
