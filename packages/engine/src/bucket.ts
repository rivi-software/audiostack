import { loggerDayPrefixes, parseLoggerObjectKey, RADIOTOOLS_LOGGER_FORMAT, s3Options, type Station } from '@audiostack/shared';
import { S3Client } from 'bun';
import type { HourFile } from './ondemand.ts';

/** An error of the object storage, with its code when the message leaves it out. */
export function storageError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as Error & { code?: string }).code;
    return code && !err.message.includes(code) ? `${code}: ${err.message}` : err.message;
  }
  return String(err);
}

/**
 * The hour files in the logger's object storage of the days that `startMs` to
 * `endMs` touches. They are read where they are, a piece at a time: nothing
 * is written to the server. Needs a key that may list and read the bucket.
 */
export async function storedHourFiles(station: Station, startMs: number, endMs: number): Promise<HourFile[]> {
  const client = new S3Client(s3Options(station.logger.storage));
  const files: HourFile[] = [];
  for (const prefix of loggerDayPrefixes(station.logger.storage.prefix, station.slug, startMs, endMs)) {
    let continuationToken: string | undefined;
    do {
      const page = await client.list({ prefix, ...(continuationToken ? { continuationToken } : {}) });
      for (const { key, size } of page.contents ?? []) {
        const parsed = parseLoggerObjectKey(key);
        if (!parsed || parsed.format !== RADIOTOOLS_LOGGER_FORMAT || !size) continue;
        const start = parsed.startedAt.getTime();
        files.push({
          name: `${start / 1000}.mp3`,
          startMs: start,
          size,
          read: async (from, to) => {
            const bytes = new Uint8Array(await client.file(key).slice(from, to).arrayBuffer());
            // A storage that ignores the range, or a file that was replaced: an error, not other audio.
            if (bytes.length !== to - from) throw new Error(`the object storage answered with ${bytes.length} bytes of ${key} instead of ${to - from}`);
            return bytes;
          },
        });
      }
      continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
    } while (continuationToken);
  }
  return files;
}
