import { normalizePrefix, ObjectStorageSchema, s3Options, type ObjectStorage, type Station, type TestResult } from '@audiostack/shared';
import { S3Client } from 'bun';

const TEST_TIMEOUT_MS = 20_000;

function describe(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as Error & { code?: string }).code;
    return code && !err.message.includes(code) ? `${code}: ${err.message}` : err.message;
  }
  return String(err);
}

/**
 * Write a small object where the station's logger files go, then remove it
 * again. Removing may be forbidden (a write-only key is a good idea for a
 * logger), so only the write has to work.
 */
export async function testObjectStorage(station: Station, storage: ObjectStorage): Promise<TestResult> {
  const parsed = ObjectStorageSchema.safeParse(storage);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid storage settings' };
  if (!storage.bucket || !storage.accessKeyId || !storage.secretAccessKey) {
    return { ok: false, error: 'Fill in the bucket, the access key ID and the secret access key first' };
  }
  const client = new S3Client(s3Options(storage));
  const key = `${normalizePrefix(storage.prefix)}${station.slug}/.audiostack-test-${Date.now()}.txt`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer within ${TEST_TIMEOUT_MS / 1000} seconds`)), TEST_TIMEOUT_MS);
  });
  try {
    await Promise.race([client.write(key, `AudioStack logger test for ${station.slug}\n`, { type: 'text/plain' }), timeout]);
  } catch (err) {
    return { ok: false, error: describe(err) };
  } finally {
    clearTimeout(timer);
  }
  await client.delete(key).catch(() => undefined);
  return { ok: true };
}
