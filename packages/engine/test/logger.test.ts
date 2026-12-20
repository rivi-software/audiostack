import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loggerObjectKey, newStationInput, StationSchema, type LoggerOutputStatus, type Station } from '@audiostack/shared';

// The engine reads its configuration from the environment when imported.
const root = mkdtempSync(join(tmpdir(), 'audiostack-logger-'));
process.env.ENGINE_TOKEN ??= 'test-token';

const { config } = await import('../src/config.ts');
const { LoggerUploader } = await import('../src/logger.ts');
// Other test files may have loaded the configuration already, so set it here rather than in the environment.
config.loggerDir = join(root, 'logger');
config.loggerBacklogBytes = 1024 * 1024;

/** A stand-in for S3: stores what is PUT, or refuses everything while `refuse` is set. */
const stored = new Map<string, { body: Uint8Array; type: string | null }>();
let refuse = false;
const s3 = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = decodeURIComponent(new URL(req.url).pathname);
    if (refuse) {
      return new Response('<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>', {
        status: 403,
        headers: { 'Content-Type': 'application/xml' },
      });
    }
    if (req.method === 'PUT') {
      stored.set(path, { body: new Uint8Array(await req.arrayBuffer()), type: req.headers.get('content-type') });
      return new Response(null, { headers: { ETag: '"etag"' } });
    }
    return new Response(null, { status: 404 });
  },
});

function station(configured = true): Station {
  const now = new Date().toISOString();
  const input = newStationInput('Noord', 'noord', 9000);
  input.logger = {
    enabled: true,
    format: 'mp3',
    bitrate: 128,
    storage: {
      endpoint: `http://127.0.0.1:${s3.port}`,
      region: 'auto',
      bucket: configured ? 'logger' : '',
      accessKeyId: 'key',
      secretAccessKey: 'secret',
      prefix: 'archive',
      virtualHostedStyle: false,
    },
  };
  return StationSchema.parse({ ...input, id: 'noord1', slug: 'noord', fallback: null, metadataToken: 't', createdAt: now, updatedAt: now });
}

let current: Station = station();
let live: LoggerOutputStatus | undefined;
const uploader = new LoggerUploader(
  () => [current],
  () => live,
);
const dir = uploader.dir('noord1');

/** Run one scan and wait until the station is done with it. */
async function scanOnce(): Promise<void> {
  uploader.scan();
  for (let i = 0; i < 200; i++) {
    await Bun.sleep(10);
    // A second scan is skipped while the first one is busy; it returns at once when idle.
    if (!(uploader as unknown as { tracks: Map<string, { busy: boolean }> }).tracks.get('noord1')?.busy) return;
  }
  throw new Error('scan did not finish');
}

function writeFile(path: string, bytes: number, ageMs = 0): void {
  writeFileSync(path, new Uint8Array(bytes).fill(7));
  if (ageMs > 0) {
    const t = (Date.now() - ageMs) / 1000;
    utimesSync(path, t, t);
  }
}

describe('logger uploads', () => {
  beforeEach(() => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, 'recording'), { recursive: true });
    stored.clear();
    refuse = false;
    current = station();
    live = undefined;
    // Each test starts without a pending retry.
    (uploader as unknown as { tracks: Map<string, unknown> }).tracks.clear();
  });

  afterAll(() => {
    s3.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  test('uploads finished files oldest first and deletes them', async () => {
    writeFile(join(dir, '1797690000.mp3'), 1000);
    writeFile(join(dir, '1797686400.mp3'), 2000);
    writeFile(join(dir, 'recording', '1797693600.mp3'), 500);
    live = { recording: true, file: '1797693600.mp3', error: '' };
    await scanOnce();

    const first = `/logger/${loggerObjectKey('archive', 'noord', new Date(1797686400_000), 'mp3')}`;
    const second = `/logger/${loggerObjectKey('archive', 'noord', new Date(1797690000_000), 'mp3')}`;
    expect([...stored.keys()]).toEqual([first, second]);
    expect(stored.get(first)?.body.length).toBe(2000);
    expect(stored.get(first)?.type).toBe('audio/mpeg');
    expect(readdirSync(dir).sort()).toEqual(['recording']);
    // The hour being written stays where it is.
    expect(readdirSync(join(dir, 'recording'))).toEqual(['1797693600.mp3']);

    const status = uploader.status(current);
    expect(status).toMatchObject({ configured: true, recording: true, pendingFiles: 0, uploadedFiles: 2, lastError: null, lastUploadKey: second.slice('/logger/'.length) });
  });

  test('keeps files and reports the error while the bucket refuses them, then retries', async () => {
    writeFile(join(dir, '1797686400.mp3'), 1000);
    refuse = true;
    await scanOnce();
    expect(existsSync(join(dir, '1797686400.mp3'))).toBe(true);
    const failed = uploader.status(current);
    expect(failed.pendingFiles).toBe(1);
    expect(failed.lastError).toContain('1797686400.mp3');
    expect(failed.lastError).toMatch(/AccessDenied|Access Denied|403/);

    // The next scan waits for the retry delay.
    refuse = false;
    await scanOnce();
    expect(stored.size).toBe(0);

    (uploader as unknown as { tracks: Map<string, { retryAt: number }> }).tracks.get('noord1')!.retryAt = 0;
    await scanOnce();
    expect(stored.size).toBe(1);
    expect(uploader.status(current).lastError).toBeNull();
  });

  test('finishes files a crashed process left behind, and drops empty ones', async () => {
    writeFile(join(dir, 'recording', '1797686400.mp3'), 800, 10 * 60_000);
    writeFile(join(dir, 'recording', '1797686500.mp3'), 0, 10 * 60_000);
    writeFile(join(dir, 'recording', '1797686600.mp3'), 300);
    await scanOnce();
    expect(stored.size).toBe(1);
    // Written to a moment ago: something may still write to it.
    expect(readdirSync(join(dir, 'recording'))).toEqual(['1797686600.mp3']);
  });

  test('without storage the files wait, within the backlog limit', async () => {
    current = station(false);
    // 1 MiB limit: of three 400 KiB files the oldest goes.
    writeFile(join(dir, '1797686400.mp3'), 400 * 1024);
    writeFile(join(dir, '1797690000.mp3'), 400 * 1024);
    writeFile(join(dir, '1797693600.mp3'), 400 * 1024);
    await scanOnce();
    expect(stored.size).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(['1797690000.mp3', '1797693600.mp3', 'recording']);
    expect(uploader.status(current)).toMatchObject({ configured: false, pendingFiles: 2, droppedFiles: 1 });
  });

  test('removes the files of stations that no longer exist', async () => {
    const other = uploader.dir('gone01');
    mkdirSync(other, { recursive: true });
    writeFile(join(other, '1797686400.mp3'), 10);
    await uploader.prune(new Set(['noord1']));
    expect(existsSync(other)).toBe(false);
    expect(existsSync(dir)).toBe(true);
  });
});
