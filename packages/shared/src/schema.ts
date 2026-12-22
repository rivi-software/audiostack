import { z } from 'zod';
import { CODECS, CODEC_INFO, OUTPUT_KINDS, type Codec } from './codecs.ts';

/** Random lowercase id, safe to embed in Liquidsoap identifiers, file names and URLs. */
export function newId(length = 10): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

/** SRT passphrases must be 10 to 79 characters. URL-safe so they survive srt:// URLs unescaped. */
export function newPassphrase(length = 32): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

export const IdSchema = z.string().regex(/^[a-z0-9]{6,24}$/, 'Invalid id');

export const SlugSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/, 'Use lowercase letters, digits and dashes (max 40 characters)');

/** Paths the public stream host routes elsewhere, or that Icecast uses itself. */
const RESERVED_MOUNTS = new Set(['/admin', '/hls', '/api', '/status', '/favicon.ico', '/robots.txt']);

export const MountSchema = z
  .string()
  .regex(/^\/[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/, 'A mount looks like /station.mp3 (letters, digits, dot, dash, underscore)')
  .refine((m) => !RESERVED_MOUNTS.has(m.toLowerCase()) && !/\.xsl$/i.test(m), 'This mount name is reserved');

// Printable ASCII without characters that would need escaping in an srt:// URL or a shell.
export const PassphraseSchema = z
  .string()
  .min(10, 'SRT passphrases need at least 10 characters')
  .max(79, 'SRT passphrases can be at most 79 characters')
  .regex(/^[A-Za-z0-9._~!*+=,:@-]+$/, 'Use letters, digits and . _ ~ ! * + = , : @ -');

export const InputSchema = z.object({
  id: IdSchema,
  name: z.string().trim().min(1).max(60),
  /** UDP port the SRT listener binds to. Must be inside the published SRT port range. */
  port: z.number().int().min(1024).max(65535),
  passphrase: PassphraseSchema,
  enabled: z.boolean(),
});
export type Input = z.infer<typeof InputSchema>;

export const StreamSchema = z
  .object({
    id: IdSchema,
    name: z.string().trim().min(1).max(60),
    output: z.enum(OUTPUT_KINDS),
    codec: z.enum(CODECS),
    /** kbps. Ignored for lossless codecs. */
    bitrate: z.number().int().min(0).max(640),
    sampleRate: z.number().int(),
    channels: z.number().int().min(1).max(2),
    /** Icecast mount, for example "/station.mp3". Empty for HLS renditions. */
    mount: z.string(),
    /** Icecast listener cap for this mount alone, next to the station's own limit. 0 means unlimited. */
    maxListeners: z.number().int().min(0).max(1_000_000),
    enabled: z.boolean(),
  })
  .superRefine((s, ctx) => {
    const info = CODEC_INFO[s.codec];
    if (!info.outputs.includes(s.output)) {
      ctx.addIssue({ code: 'custom', path: ['codec'], message: `${info.label} is not available for ${s.output.toUpperCase()}` });
    }
    if (!info.lossless && !info.bitrates.includes(s.bitrate)) {
      ctx.addIssue({ code: 'custom', path: ['bitrate'], message: `Pick one of: ${info.bitrates.join(', ')} kbps` });
    }
    if (!info.sampleRates.includes(s.sampleRate)) {
      ctx.addIssue({ code: 'custom', path: ['sampleRate'], message: `Pick one of: ${info.sampleRates.join(', ')} Hz` });
    }
    if (!info.channels.includes(s.channels)) {
      ctx.addIssue({ code: 'custom', path: ['channels'], message: `${info.label} does not support ${s.channels} channel(s)` });
    }
    if (s.output === 'icecast') {
      const mount = MountSchema.safeParse(s.mount);
      if (!mount.success) {
        ctx.addIssue({ code: 'custom', path: ['mount'], message: mount.error.issues[0]?.message ?? 'Invalid mount' });
      }
    }
  });
export type Stream = z.infer<typeof StreamSchema>;

export const SilenceSchema = z.object({
  /** When off, only a lost SRT connection triggers the fallback chain. */
  enabled: z.boolean(),
  /** Audio below this level counts as silence (dBFS). */
  thresholdDb: z.number().min(-90).max(-10),
  /** Seconds of silence before an input is taken off air. */
  maxSilenceSec: z.number().min(2).max(600),
  /** Seconds of continuous audio before an input may return. */
  minAudioSec: z.number().min(0.5).max(600),
});
export type SilenceSettings = z.infer<typeof SilenceSchema>;

export const FallbackFileSchema = z.object({
  /** Original upload name, for display only. */
  name: z.string().max(255),
  /** Size of the normalized file on disk. */
  size: z.number().int().nonnegative(),
  durationSec: z.number().nonnegative(),
  uploadedAt: z.string(),
  /** Changes on every upload, used for cache busting and Icecast fallback file names. */
  version: z.string(),
});
export type FallbackFile = z.infer<typeof FallbackFileSchema>;

export const HlsSchema = z.object({
  /** Seconds per segment. */
  segmentDuration: z.number().min(2).max(10),
  /** Segments listed in each playlist. */
  segments: z.number().int().min(3).max(30),
});
export type HlsSettings = z.infer<typeof HlsSchema>;

/** Where one station sends its listener events. Every station can have its own PostHog project. */
export const PostHogSchema = z.object({
  enabled: z.boolean(),
  /** Ingestion host, for example "https://eu.i.posthog.com". */
  host: z.union([z.literal(''), z.url({ protocol: /^https?$/ }).max(200)]),
  /** Project API key ("phc_..."). Write-only for the public capture endpoint. */
  apiKey: z.string().trim().max(200),
  /** Send the listener IP so PostHog can add country and city. */
  sendIp: z.boolean(),
  /** Use a new anonymous id per listener every day instead of a stable one. */
  rotateIdsDaily: z.boolean(),
  /** Minutes between "listeners snapshot" events per stream. 0 turns them off. */
  snapshotIntervalMin: z.number().int().min(0).max(1440),
  /** Also send failover and input events. */
  operationalEvents: z.boolean(),
});
export type PostHogSettings = z.infer<typeof PostHogSchema>;

export const DEFAULT_POSTHOG: PostHogSettings = {
  enabled: false,
  host: 'https://eu.i.posthog.com',
  apiKey: '',
  sendIp: true,
  rotateIdsDaily: false,
  snapshotIntervalMin: 5,
  operationalEvents: true,
};

/** Formats the logger can record in. Each maps to a codec of the catalog and a file extension. */
export const LOGGER_FORMATS = ['mp3', 'aac', 'opus', 'flac'] as const;
export type LoggerFormat = (typeof LOGGER_FORMATS)[number];

/** S3-compatible object storage: AWS S3, Cloudflare R2, Backblaze B2, MinIO, Wasabi, ... */
export const ObjectStorageSchema = z.object({
  /** Empty for AWS S3 itself, otherwise for example "https://<account>.r2.cloudflarestorage.com". */
  endpoint: z.union([z.literal(''), z.url({ protocol: /^https?$/ }).max(300)]),
  /** "auto" suits R2; AWS needs the bucket's region. */
  region: z.string().trim().max(60),
  bucket: z.union([
    z.literal(''),
    z
      .string()
      .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'A bucket name has 3 to 63 lowercase letters, digits, dots and dashes'),
  ]),
  accessKeyId: z.string().trim().max(200),
  secretAccessKey: z.string().trim().max(200),
  /** Put in front of every object key, for example "archive/". */
  prefix: z
    .string()
    .trim()
    .max(200)
    .regex(/^[A-Za-z0-9!_.*'()\/-]*$/, 'Use letters, digits and / ! _ . * \' ( ) -'),
  /** bucket.endpoint/key instead of endpoint/bucket/key. AWS wants this; most others accept both. */
  virtualHostedStyle: z.boolean(),
});
export type ObjectStorage = z.infer<typeof ObjectStorageSchema>;

/**
 * Records what the station sends out, in one file per clock hour, and uploads
 * every finished file to object storage.
 */
export const LoggerSchema = z.object({
  /** Recording on or off. Applied live once storage is set up. */
  enabled: z.boolean(),
  format: z.enum(LOGGER_FORMATS),
  /** kbps. Ignored for FLAC. */
  bitrate: z.number().int().min(0).max(640),
  storage: ObjectStorageSchema,
});
export type LoggerSettings = z.infer<typeof LoggerSchema>;

export const DEFAULT_LOGGER: LoggerSettings = {
  enabled: false,
  format: 'mp3',
  bitrate: 128,
  storage: { endpoint: '', region: 'auto', bucket: '', accessKeyId: '', secretAccessKey: '', prefix: '', virtualHostedStyle: false },
};

/** The logger has somewhere to upload to. Only then does the station script carry a logger output. */
export function loggerConfigured(logger: LoggerSettings): boolean {
  return logger.storage.bucket !== '';
}

/**
 * A connection to RadioTools, RIVI's station workspace. With it, every aired
 * broadcast of a show that asks for it is cut out of the logger's hour files
 * and added to RadioTools as that broadcast's on-demand recording, unpublished.
 */
export const RadioToolsSchema = z.object({
  /** Add recordings to RadioTools. Needs a logger that records in MP3. */
  enabled: z.boolean(),
  /** Address of RadioTools, for example "https://app.radiotools.example". */
  url: z.union([z.literal(''), z.url({ protocol: /^https?$/ }).max(300)]),
  /** The station's id in RadioTools, a UUID. */
  stationId: z.union([z.literal(''), z.uuid()]),
  /**
   * A RadioTools credential with the scopes schedule:read, schedule:write,
   * content:read and content:write. A secret, like the logger's secretAccessKey.
   */
  token: z.string().trim().max(500),
});
export type RadioToolsSettings = z.infer<typeof RadioToolsSchema>;

export const DEFAULT_RADIOTOOLS: RadioToolsSettings = { enabled: false, url: '', stationId: '', token: '' };

/** The only logger format RadioTools' media library takes as it is recorded. */
export const RADIOTOOLS_LOGGER_FORMAT: LoggerFormat = 'mp3';

/**
 * The station adds recordings to RadioTools: the connection is switched on and
 * filled in, and the logger records in a format RadioTools takes. Tolerates a
 * station saved before the connection existed.
 */
export function radioToolsActive(station: { logger: LoggerSettings; radiotools?: RadioToolsSettings }): boolean {
  const rt = station.radiotools;
  if (!rt?.enabled || !rt.url || !rt.stationId || !rt.token) return false;
  return station.logger.enabled && loggerConfigured(station.logger) && station.logger.format === RADIOTOOLS_LOGGER_FORMAT;
}

const StationBase = z.object({
  id: IdSchema,
  slug: SlugSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300),
  genre: z.string().trim().max(60),
  website: z.union([z.literal(''), z.url({ protocol: /^https?$/ }).max(200)]),
  /** A disabled station keeps its configuration but runs no process. */
  enabled: z.boolean(),
  /** SRT inputs in priority order: the first healthy one is on air. */
  inputs: z.array(InputSchema).max(4),
  silence: SilenceSchema,
  streams: z.array(StreamSchema).max(16),
  /**
   * Most listeners the station accepts at the same time, over all its Icecast
   * mounts and HLS together. 0 means unlimited. Listeners who are already
   * connected stay when the limit is lowered.
   */
  maxListeners: z.number().int().min(0).max(1_000_000),
  hls: HlsSchema,
  /**
   * Keep Icecast listeners connected on a copy of the emergency file while the
   * station process itself is down (restart, crash, engine update).
   */
  icecastFallback: z.boolean(),
  posthog: PostHogSchema,
  logger: LoggerSchema,
  /** Left out by a client from before the connection existed: no connection. */
  radiotools: RadioToolsSchema.default(() => ({ ...DEFAULT_RADIOTOOLS })),
});

function checkStation(st: z.infer<typeof StationBase>, ctx: z.RefinementCtx): void {
  const seen = <T>(items: T[], key: (item: T) => string, path: (i: number) => (string | number)[], message: string) => {
    const set = new Set<string>();
    items.forEach((item, i) => {
      const k = key(item);
      if (k === '') return;
      if (set.has(k)) ctx.addIssue({ code: 'custom', path: path(i), message });
      set.add(k);
    });
  };
  seen(st.inputs, (i) => i.id, (i) => ['inputs', i, 'id'], 'Duplicate input id');
  seen(st.inputs, (i) => String(i.port), (i) => ['inputs', i, 'port'], 'Two inputs of this station use the same port');
  seen(st.streams, (s) => s.id, (i) => ['streams', i, 'id'], 'Duplicate stream id');
  seen(
    st.streams,
    (s) => (s.output === 'icecast' ? s.mount.toLowerCase() : ''),
    (i) => ['streams', i, 'mount'],
    'Two streams of this station use the same mount',
  );
}

/** Only asked of what the dashboard saves: a stored station must stay readable whatever its PostHog fields hold. */
function checkPostHog(st: z.infer<typeof StationBase>, ctx: z.RefinementCtx): void {
  if (!st.posthog.enabled) return;
  if (!st.posthog.host) ctx.addIssue({ code: 'custom', path: ['posthog', 'host'], message: 'Required when PostHog is on' });
  if (!st.posthog.apiKey) ctx.addIssue({ code: 'custom', path: ['posthog', 'apiKey'], message: 'Required when PostHog is on' });
}

/** Only asked of what the dashboard saves, like checkPostHog. */
function checkLogger(st: z.infer<typeof StationBase>, ctx: z.RefinementCtx): void {
  const { format, bitrate, storage } = st.logger;
  const info = CODEC_INFO[LOGGER_CODEC[format]];
  if (!info.lossless && !info.bitrates.includes(bitrate)) {
    ctx.addIssue({ code: 'custom', path: ['logger', 'bitrate'], message: `Pick one of: ${info.bitrates.join(', ')} kbps` });
  }
  // Storage is all or nothing: a bucket without keys cannot upload.
  const required = st.logger.enabled || storage.bucket !== '' || storage.accessKeyId !== '' || storage.secretAccessKey !== '';
  if (!required) return;
  const why = st.logger.enabled ? 'Required when the logger is on' : 'Required for uploads';
  for (const field of ['bucket', 'accessKeyId', 'secretAccessKey'] as const) {
    if (storage[field] === '') ctx.addIssue({ code: 'custom', path: ['logger', 'storage', field], message: why });
  }
}

/** Only asked of what the dashboard saves, like checkPostHog. */
function checkRadioTools(st: z.infer<typeof StationBase>, ctx: z.RefinementCtx): void {
  const rt = st.radiotools;
  if (!rt.enabled) return;
  for (const field of ['url', 'stationId', 'token'] as const) {
    if (rt[field] === '') ctx.addIssue({ code: 'custom', path: ['radiotools', field], message: 'Required for the RadioTools connection' });
  }
  // The connection is an addition to a logger that is set up: it cuts the logger's hour files.
  if (!loggerConfigured(st.logger)) {
    ctx.addIssue({ code: 'custom', path: ['radiotools', 'enabled'], message: 'Set up the logger and its storage first' });
  } else if (st.logger.format !== RADIOTOOLS_LOGGER_FORMAT) {
    ctx.addIssue({ code: 'custom', path: ['radiotools', 'enabled'], message: 'RadioTools takes MP3 recordings: set the logger format to MP3, or switch this off' });
  }
}

/** Codec of the catalog each logger format records with. */
export const LOGGER_CODEC: Record<LoggerFormat, Codec> = { mp3: 'mp3', aac: 'aac', opus: 'opus', flac: 'flac' };

/** What the dashboard edits. `fallback` is managed by the upload endpoints, not by PUT. */
export const StationInputSchema = StationBase.superRefine(checkStation).superRefine(checkPostHog).superRefine(checkLogger).superRefine(checkRadioTools);
export type StationInput = z.infer<typeof StationInputSchema>;

export const StationSchema = StationBase.extend({
  fallback: FallbackFileSchema.nullable(),
  /** Bearer token for the public now-playing endpoint of this station. */
  metadataToken: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).superRefine(checkStation);
export type Station = z.infer<typeof StationSchema>;

export const DEFAULT_SILENCE: SilenceSettings = { enabled: true, thresholdDb: -45, maxSilenceSec: 15, minAudioSec: 5 };
export const DEFAULT_HLS: HlsSettings = { segmentDuration: 4, segments: 6 };

export function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'station';
}

export function newStream(partial: Partial<Stream> & Pick<Stream, 'output' | 'codec'>, slug: string): Stream {
  const info = CODEC_INFO[partial.codec];
  const bitrate = partial.bitrate ?? info.defaultBitrate;
  const defaultName = partial.output === 'hls' ? `HLS ${info.label}${info.lossless ? '' : ` ${bitrate}`}` : `${info.label}${info.lossless ? '' : ` ${bitrate}`}`;
  return {
    id: newId(),
    name: defaultName,
    bitrate,
    sampleRate: info.sampleRates.includes(48000) ? 48000 : (info.sampleRates[0] ?? 48000),
    channels: 2,
    mount: partial.output === 'icecast' ? `/${slug}.${info.ext}` : '',
    maxListeners: 0,
    enabled: true,
    ...partial,
  };
}

export function newInput(name: string, port: number): Input {
  return { id: newId(), name, port, passphrase: newPassphrase(), enabled: true };
}

/** A sensible starting point: one studio input, MP3 and AAC mounts, and a three-step HLS ladder. */
export function newStationInput(name: string, slug: string, firstPort: number): StationInput {
  return {
    id: newId(),
    slug,
    name,
    description: '',
    genre: '',
    website: '',
    enabled: true,
    inputs: [newInput('Studio', firstPort)],
    silence: { ...DEFAULT_SILENCE },
    streams: [
      newStream({ output: 'icecast', codec: 'mp3', bitrate: 192 }, slug),
      newStream({ output: 'icecast', codec: 'aac', bitrate: 128 }, slug),
      newStream({ output: 'hls', codec: 'he-aac', bitrate: 48 }, slug),
      newStream({ output: 'hls', codec: 'aac', bitrate: 96 }, slug),
      newStream({ output: 'hls', codec: 'aac', bitrate: 192 }, slug),
    ],
    maxListeners: 0,
    hls: { ...DEFAULT_HLS },
    icecastFallback: true,
    posthog: { ...DEFAULT_POSTHOG },
    logger: { ...DEFAULT_LOGGER, storage: { ...DEFAULT_LOGGER.storage } },
    radiotools: { ...DEFAULT_RADIOTOOLS },
  };
}

// ---------------------------------------------------------------------------
// Global settings (stored in the controller database, edited in the dashboard)
// ---------------------------------------------------------------------------

export const SettingsSchema = z.object({
  /** Public base URL of the stream host, for example "https://stream.example.com". Used to build listen URLs. */
  publicStreamUrl: z.union([z.literal(''), z.url({ protocol: /^https?$/ }).max(200)]),
  /** Host name or IP studios connect to over SRT. Shown in the client connection details. */
  srtHost: z.string().trim().max(200),
  analytics: z.object({
    /** Seconds between listener polls of Icecast and the HLS server. */
    pollIntervalSec: z.number().int().min(5).max(120),
    /** Days of listener sessions and history kept in the local database. */
    retentionDays: z.number().int().min(1).max(3650),
    /** Sessions shorter than this are dropped as noise (pre-loaders, crawlers). */
    minSessionSec: z.number().int().min(0).max(120),
  }),
  alerts: z.object({
    /** Receives a JSON POST when a station fails over, loses an input or recovers. */
    webhookUrl: z.union([z.literal(''), z.url({ protocol: /^https?$/ }).max(500)]),
  }),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = {
  publicStreamUrl: '',
  srtHost: '',
  analytics: { pollIntervalSec: 15, retentionDays: 90, minSessionSec: 5 },
  alerts: { webhookUrl: '' },
};
