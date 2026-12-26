import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newStationInput, RadioToolsClient, StationSchema, type Station } from '@audiostack/shared';

// With a RadioTools connection, an hour file that is stored stays on the
// server for as long as a broadcast still needs it. Without, nothing changes.

const root = mkdtempSync(join(tmpdir(), 'audiostack-retention-'));
process.env.ENGINE_TOKEN ??= 'test-token';

const { config } = await import('../src/config.ts');
const { LoggerUploader } = await import('../src/logger.ts');
const { OnDemand } = await import('../src/ondemand.ts');
config.loggerDir = join(root, 'logger');
config.loggerBacklogBytes = 1024 * 1024;
// Read the planning in every round.
config.onDemandPollMs = 0;

const STATION = '5f0c2a9e-7b1d-4c3a-9e2f-1a2b3c4d5e6f';
const SHOW = '11111111-1111-4111-8111-111111111111';
const MIN = 60_000;

const stored: string[] = [];
let refuse = false;
const s3 = Bun.serve({
  port: 0,
  async fetch(req) {
    await req.arrayBuffer();
    if (refuse) return new Response('<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>', { status: 403, headers: { 'Content-Type': 'application/xml' } });
    if (req.method === 'PUT') {
      stored.push(new URL(req.url).pathname.split('/').pop() ?? '');
      return new Response(null, { headers: { ETag: '"etag"' } });
    }
    return new Response(null, { status: 404 });
  },
});

/** RadioTools: one broadcast of a show that wants its recordings, on air from 30 minutes ago for an hour. */
const started = Date.now() - 30 * MIN;
let hasRecording = false;
let planningReads = 0;
const radiotools = Bun.serve({
  port: 0,
  fetch(req) {
    if (!new URL(req.url).pathname.endsWith('/planning')) return Response.json({ error: { message: 'Not found' } }, { status: 404 });
    planningReads += 1;
    return Response.json({
      broadcasts: [
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          programId: SHOW,
          title: 'Ochtendshow',
          startsAt: new Date(started).toISOString(),
          endsAt: new Date(started + 60 * MIN).toISOString(),
          status: 'live',
          recording: hasRecording ? { published: false, durationSeconds: 3600 } : null,
        },
      ],
      autoOnDemandProgramIds: [SHOW],
    });
  },
});

function station(connected = true): Station {
  const now = new Date().toISOString();
  const input = newStationInput('Noord', 'noord', 9000);
  input.logger = {
    enabled: true,
    format: 'mp3',
    bitrate: 128,
    storage: { endpoint: `http://127.0.0.1:${s3.port}`, region: 'auto', bucket: 'logger', accessKeyId: 'key', secretAccessKey: 'secret', prefix: '', virtualHostedStyle: false },
  };
  input.radiotools = { enabled: connected, url: `http://127.0.0.1:${radiotools.port}`, stationId: STATION, token: 'rtm_token' };
  return StationSchema.parse({ ...input, id: 'noord1', slug: 'noord', fallback: null, metadataToken: 't', createdAt: now, updatedAt: now });
}

let current = station();
let uploader = new LoggerUploader(
  () => [current],
  () => undefined,
);
const dir = uploader.dir('noord1');
const kept = () => (existsSync(join(dir, 'kept')) ? readdirSync(join(dir, 'kept')).sort() : []);
const waiting = () => readdirSync(dir).filter((name) => name.endsWith('.mp3')).sort();

async function scanOnce(): Promise<void> {
  uploader.scan();
  for (let i = 0; i < 300; i++) {
    await Bun.sleep(10);
    if (!(uploader as unknown as { tracks: Map<string, { busy: boolean }> }).tracks.get('noord1')?.busy) return;
  }
  throw new Error('scan did not finish');
}

/** A finished hour file with audio from `fromMs` to `toMs`: named after its start, last written at its end. */
function hour(fromMs: number, toMs: number, bytes = 1000, folder = ''): string {
  const name = `${Math.round(fromMs / 1000)}.mp3`;
  const path = join(dir, folder, name);
  writeFileSync(path, new Uint8Array(bytes).fill(7));
  utimesSync(path, toMs / 1000, toMs / 1000);
  return name;
}

describe('hour files kept for RadioTools', () => {
  beforeEach(() => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, 'recording'), { recursive: true });
    mkdirSync(join(dir, 'kept'), { recursive: true });
    stored.length = 0;
    refuse = false;
    hasRecording = false;
    planningReads = 0;
    current = station();
    uploader = new LoggerUploader(
      () => [current],
      () => undefined,
    );
  });

  afterAll(() => {
    s3.stop(true);
    radiotools.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  test('a stored file stays while a broadcast without its recording needs it, and goes after', async () => {
    const before = hour(started - 90 * MIN, started - 30 * MIN);
    const during = hour(started - 30 * MIN, started + 25 * MIN);

    // Both are uploaded as always. The planning is not known yet, so both stay for now.
    await scanOnce();
    expect(stored).toHaveLength(2);
    expect(waiting()).toEqual([]);
    expect(kept()).toEqual([before, during].sort());
    expect(planningReads).toBe(1);

    // Now it is: only the file the broadcast overlaps is needed.
    await scanOnce();
    expect(kept()).toEqual([during]);
    expect(uploader.onDemandStatus(current)).toMatchObject({ keptFiles: 1, keptBytes: 1000, waiting: 1 });
    expect(uploader.status(current)).toMatchObject({ pendingFiles: 0, uploadedFiles: 2, droppedFiles: 0 });

    // Nothing is uploaded a second time.
    await scanOnce();
    expect(stored).toHaveLength(2);
    expect(kept()).toEqual([during]);

    // The broadcast has its recording: the file is free to go.
    hasRecording = true;
    await scanOnce();
    await scanOnce();
    expect(kept()).toEqual([]);
    expect(uploader.onDemandStatus(current)).toMatchObject({ keptFiles: 0, keptBytes: 0, waiting: 0 });
  });

  test('a file that is stored while the planning is known goes at once when no broadcast needs it', async () => {
    await scanOnce();
    expect(planningReads).toBe(1);
    const before = hour(started - 90 * MIN, started - 31 * MIN);
    const during = hour(started - 30 * MIN, started + 25 * MIN);
    await scanOnce();
    expect(stored).toHaveLength(2);
    expect(existsSync(join(dir, 'kept', before))).toBe(false);
    expect(kept()).toEqual([during]);
  });

  test('kept files count for the backlog limit, and the oldest goes first', async () => {
    await scanOnce();
    // 1 MiB limit: a kept file of 400 KiB and two of 400 KiB that cannot be uploaded.
    const during = hour(started - 30 * MIN, started + 10 * MIN, 400 * 1024, 'kept');
    const second = hour(started + 10 * MIN, started + 20 * MIN, 400 * 1024);
    const third = hour(started + 20 * MIN, started + 25 * MIN, 400 * 1024);
    refuse = true;
    await scanOnce();
    expect(kept()).toEqual([]);
    expect(existsSync(join(dir, 'kept', during))).toBe(false);
    expect(waiting()).toEqual([second, third]);
    // It was in the bucket: no recording of the logger is lost.
    expect(uploader.status(current)).toMatchObject({ pendingFiles: 2, droppedFiles: 0 });
  });

  test('switching the connection off and on again loses nothing, leaving it off frees what was kept', async () => {
    let now = Date.now();
    uploader = new LoggerUploader(
      () => [current],
      () => undefined,
      new OnDemand((s) => new RadioToolsClient(s.radiotools), () => now),
    );
    const during = hour(started - 30 * MIN, started + 25 * MIN);
    await scanOnce();
    await scanOnce();
    expect(kept()).toEqual([during]);

    // Off for a few minutes, as when someone fills in another token.
    current = station(false);
    await scanOnce();
    now += 5 * MIN;
    await scanOnce();
    expect(kept()).toEqual([during]);
    expect(uploader.onDemandStatus(current)).toBeUndefined();
    current = station();
    await scanOnce();
    await scanOnce();
    expect(kept()).toEqual([during]);
    expect(uploader.onDemandStatus(current)).toMatchObject({ keptFiles: 1, waiting: 1 });

    // Off for good.
    current = station(false);
    await scanOnce();
    expect(kept()).toEqual([during]);
    now += 61 * MIN;
    await scanOnce();
    expect(kept()).toEqual([]);
  });

  test('without a connection a stored file is deleted at once, as before', async () => {
    current = station(false);
    hour(started - 30 * MIN, started + 25 * MIN);
    await scanOnce();
    expect(stored).toHaveLength(1);
    expect(waiting()).toEqual([]);
    expect(kept()).toEqual([]);
    expect(planningReads).toBe(0);
  });
});
