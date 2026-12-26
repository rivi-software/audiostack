import { LOGGER_FORMATS, type LoggerFormat, type ObjectStorage } from './schema.ts';

/**
 * The audio logger: one file per clock hour, uploaded to object storage.
 *
 * Liquidsoap names each file after the second it was opened (`1797687871.mp3`),
 * so names never collide, not even in the hour that repeats when daylight
 * saving time ends. The engine turns that into a readable object key when it
 * uploads the file.
 */

export const LOGGER_FILE_INFO: Record<LoggerFormat, { ext: string; contentType: string; label: string }> = {
  mp3: { ext: 'mp3', contentType: 'audio/mpeg', label: 'MP3' },
  aac: { ext: 'aac', contentType: 'audio/aac', label: 'AAC-LC' },
  opus: { ext: 'opus', contentType: 'audio/ogg', label: 'Opus' },
  flac: { ext: 'flac', contentType: 'audio/flac', label: 'FLAC (lossless)' },
};

/** A finished logger file on disk: when it started, and its format. Null for anything else. */
export function parseLoggerFileName(name: string): { startedAt: Date; format: LoggerFormat } | null {
  const match = /^(\d{9,11})\.([a-z0-9]+)$/.exec(name);
  if (!match) return null;
  const format = LOGGER_FORMATS.find((f) => LOGGER_FILE_INFO[f].ext === match[2]);
  if (!format) return null;
  return { startedAt: new Date(Number(match[1]) * 1000), format };
}

const pad = (value: number, width = 2) => String(value).padStart(width, '0');

/** "+0100" for the local time zone at `date` (the TZ of the container). */
function utcOffset(date: Date): string {
  const minutes = -date.getTimezoneOffset();
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
}

/** "archive" -> "archive/", "" stays "". Reads the slashes from both ends, so a long run of them costs one pass. */
export function normalizePrefix(prefix: string): string {
  let start = 0;
  let end = prefix.length;
  while (start < end && prefix[start] === '/') start += 1;
  while (end > start && prefix[end - 1] === '/') end -= 1;
  const trimmed = prefix.slice(start, end);
  return trimmed === '' ? '' : `${trimmed}/`;
}

/** Folder of the files that started on the local day of `date`: `<prefix><station>/2026/12/19/`. */
function dayPrefix(prefix: string, slug: string, date: Date): string {
  return `${normalizePrefix(prefix)}${slug}/${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())}/`;
}

/**
 * Object key of a logger file, in local time:
 * `<prefix><station>/2026/12/19/<station>_2026-12-19_14-00-00+0100.mp3`.
 * The offset keeps the two files of the hour that repeats in autumn apart.
 */
export function loggerObjectKey(prefix: string, slug: string, startedAt: Date, format: LoggerFormat): string {
  const d = startedAt;
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  return `${dayPrefix(prefix, slug, d)}${slug}_${day}_${time}${utcOffset(d)}.${LOGGER_FILE_INFO[format].ext}`;
}

/** What `loggerObjectKey` put in a key: when the file started, and its format. Null for anything else in the bucket. */
export function parseLoggerObjectKey(key: string): { startedAt: Date; format: LoggerFormat } | null {
  const match = /_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})([+-]\d{2})(\d{2})\.([a-z0-9]+)$/.exec(key);
  if (!match) return null;
  const [, day, hours, minutes, seconds, offsetHours, offsetMinutes, ext] = match;
  const startedAt = new Date(`${day}T${hours}:${minutes}:${seconds}${offsetHours}:${offsetMinutes}`);
  const format = LOGGER_FORMATS.find((f) => LOGGER_FILE_INFO[f].ext === ext);
  if (!format || Number.isNaN(startedAt.getTime())) return null;
  return { startedAt, format };
}

/**
 * The folders of the files that can hold audio from `startMs` to `endMs`: one
 * per local day, from an hour before the start, because the file that holds
 * the start may have been opened that long before it.
 */
export function loggerDayPrefixes(prefix: string, slug: string, startMs: number, endMs: number): string[] {
  const hour = 3600_000;
  const prefixes = new Set<string>();
  for (let at = startMs - hour; at < endMs; at += hour) prefixes.add(dayPrefix(prefix, slug, new Date(at)));
  prefixes.add(dayPrefix(prefix, slug, new Date(endMs)));
  return [...prefixes];
}

/** Options for Bun's S3 client. Kept free of Bun types so the dashboard can import this module. */
export function s3Options(storage: ObjectStorage): {
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  region?: string;
  endpoint?: string;
  virtualHostedStyle: boolean;
} {
  return {
    accessKeyId: storage.accessKeyId,
    secretAccessKey: storage.secretAccessKey,
    bucket: storage.bucket,
    ...(storage.region ? { region: storage.region } : {}),
    ...(storage.endpoint ? { endpoint: storage.endpoint } : {}),
    virtualHostedStyle: storage.virtualHostedStyle,
  };
}
