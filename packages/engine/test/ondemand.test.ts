import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loggerObjectKey, newStationInput, ON_DEMAND, RadioToolsClient, StationSchema, type Station } from '@audiostack/shared';
import { concat, FRAME_BYTES, frameNumbers, frames, hourFile } from './mp3-fixture.ts';

// The engine reads its configuration from the environment when imported.
const root = mkdtempSync(join(tmpdir(), 'audiostack-ondemand-'));
process.env.ENGINE_TOKEN ??= 'test-token';

const { config } = await import('../src/config.ts');
const { hourFiles, OnDemand, planCut, readCut } = await import('../src/ondemand.ts');
config.onDemandPollMs = 300_000;

const STATION = '5f0c2a9e-7b1d-4c3a-9e2f-1a2b3c4d5e6f';
const TOKEN = 'rtm_secret-token-of-the-test';
const SHOW = '11111111-1111-4111-8111-111111111111';
const BROADCAST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const assetId = '44444444-4444-4444-8444-444444444444';
const versionId = '55555555-5555-4555-8555-555555555555';

/** The broadcast of the tests: two minutes, 14:00 to 14:02 UTC. */
const START = Date.parse('2026-12-19T14:00:00Z');
const END = START + 120_000;
/** Seconds since 1970, as the logger names its files. */
const sec = (ms: number) => Math.round(ms / 1000);
/** 60 s of audio is 2500 frames. */
const MINUTE = 2500;

// A stand-in for RadioTools that keeps what it is sent.
interface Call {
  method: string;
  path: string;
  body: unknown;
}
let calls: Call[] = [];
let broadcasts: Record<string, unknown>[] = [];
let shows: string[] | undefined = [SHOW];
let recordings = new Set<string>();
let uploadTitle = '';
let uploaded: Uint8Array[] = [];
let attached: { broadcast: string; body: unknown }[] = [];
let fail: (call: Call) => Response | undefined = () => undefined;
const refuse = (status: number, message: string) => Response.json({ error: { code: '', message, requestId: assetId } }, { status });

const radiotools = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const json = req.headers.get('content-type') === 'application/json';
    const raw = new Uint8Array(await req.arrayBuffer());
    const call: Call = { method: req.method, path: url.pathname, body: json ? JSON.parse(new TextDecoder().decode(raw)) : null };
    calls.push(call);
    const failure = fail(call);
    if (failure) return failure;
    // As RadioTools does, before it looks at the token: a write must name RadioTools' own origin.
    if (req.method !== 'GET' && req.headers.get('origin') !== url.origin) return refuse(403, 'Station access denied.');
    if (req.headers.get('authorization') !== `Bearer ${TOKEN}`) return refuse(403, 'Forbidden');
    const planning = `/api/v1/management/stations/${STATION}/planning`;
    const media = `/api/media/stations/${STATION}/uploads`;
    if (req.method === 'GET' && url.pathname === planning) {
      const list = broadcasts.map((b) => ({ ...b, recording: recordings.has(String(b.id)) ? { published: false, durationSeconds: 120 } : null }));
      return Response.json({ timezone: 'Europe/Amsterdam', broadcasts: list, ...(shows ? { autoOnDemandProgramIds: shows } : {}), truncated: false });
    }
    const recording = /\/broadcasts\/([^/]+)\/recording$/.exec(url.pathname)?.[1];
    if (recording && req.method === 'GET') return recordings.has(recording) ? Response.json({ broadcastId: recording, revision: 1 }) : refuse(404, 'Not found');
    if (recording && req.method === 'PUT') {
      if (recordings.has(recording)) return refuse(409, 'Revision conflict');
      recordings.add(recording);
      attached.push({ broadcast: recording, body: call.body });
      return Response.json({ broadcastId: recording, revision: 1, published: false });
    }
    if (req.method === 'POST' && url.pathname === media) {
      uploadTitle = (call.body as { title: string }).title;
      uploaded = [];
      return Response.json({ id: 'up', assetId, versionId, state: 'uploading' });
    }
    const part = /\/uploads\/up\/parts\/(\d+)$/.exec(url.pathname)?.[1];
    if (part && req.method === 'PUT') {
      uploaded[Number(part) - 1] = raw;
      return Response.json({ id: 'up', state: 'uploading' });
    }
    if (req.method === 'POST' && url.pathname === `${media}/up/finalize`) return Response.json({ id: assetId, versionId, kind: 'audio' });
    if (url.pathname === `${media}/up`) return Response.json({ id: 'up', assetId, versionId, state: req.method === 'DELETE' ? 'cancelled' : 'failed', error: 'No playable media tracks.' });
    return refuse(404, 'Not found');
  },
});

// A stand-in for the logger's object storage. It lists one key per page, so every listing here takes its pages.
const bucket = new Map<string, Uint8Array>();
let bucketRequests: string[] = [];
let bucketRefuses = false;
const s3 = Bun.serve({
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    const xml = (body: string, status = 200) => new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { status, headers: { 'Content-Type': 'application/xml' } });
    const prefix = url.searchParams.get('prefix');
    bucketRequests.push(prefix === null ? `read ${url.pathname}` : `list ${prefix}`);
    if (bucketRefuses) return xml('<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>', 403);
    if (prefix !== null) {
      const keys = [...bucket.keys()].filter((key) => key.startsWith(prefix)).sort();
      const at = Number(url.searchParams.get('continuation-token') ?? 0);
      const key = keys[at];
      const more = at + 1 < keys.length;
      const contents = key ? `<Contents><Key>${key}</Key><Size>${bucket.get(key)?.length}</Size><LastModified>2026-12-19T15:00:00.000Z</LastModified></Contents>` : '';
      return xml(`<ListBucketResult><Name>logger</Name><IsTruncated>${more}</IsTruncated>${contents}${more ? `<NextContinuationToken>${at + 1}</NextContinuationToken>` : ''}</ListBucketResult>`);
    }
    const bytes = bucket.get(decodeURIComponent(url.pathname).replace(/^\/logger\//, ''));
    if (!bytes) return xml('<Error><Code>NoSuchKey</Code><Message>The key does not exist</Message></Error>', 404);
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range') ?? '');
    if (!range) return new Response(bytes as Uint8Array<ArrayBuffer>);
    const [from, to] = [Number(range[1]), Math.min(Number(range[2]), bytes.length - 1)];
    return new Response(bytes.slice(from, to + 1), { status: 206, headers: { 'Content-Range': `bytes ${from}-${to}/${bytes.length}` } });
  },
});

/** Put an hour file in the bucket, where the logger puts it. */
function store(startMs: number, bytes: Uint8Array): void {
  bucket.set(loggerObjectKey('', 'noord', new Date(startMs), 'mp3'), bytes);
}

function station(change: (station: ReturnType<typeof newStationInput>) => void = () => undefined): Station {
  const now = new Date().toISOString();
  const input = newStationInput('Noord', 'noord', 9000);
  input.logger = {
    enabled: true,
    format: 'mp3',
    bitrate: 128,
    storage: { endpoint: `http://127.0.0.1:${s3.port}`, region: 'auto', bucket: 'logger', accessKeyId: 'key', secretAccessKey: 'secret', prefix: '', virtualHostedStyle: false },
  };
  input.radiotools = { enabled: true, url: `http://127.0.0.1:${radiotools.port}`, stationId: STATION, token: TOKEN };
  change(input);
  return StationSchema.parse({ ...input, id: 'noord1', slug: 'noord', fallback: null, metadataToken: 't', createdAt: now, updatedAt: now });
}

function broadcast(change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: BROADCAST,
    programId: SHOW,
    title: 'Ochtendshow',
    localDate: '2026-12-19',
    startTime: '15:00',
    startsAt: new Date(START).toISOString(),
    endsAt: new Date(END).toISOString(),
    status: 'completed',
    ...change,
  };
}

const dir = join(root, 'logger', 'noord1');
let now = END + 5 * 60_000;
const newOnDemand = () => new OnDemand((s) => new RadioToolsClient(s.radiotools, { timeoutMs: 2000, partTimeoutMs: 2000, finalizeTimeoutMs: 2000 }), () => now);
let onDemand = newOnDemand();
const types = (s: Station = station()) => onDemand.status(s, { files: 0, bytes: 0 })?.notices.map((n) => n.type) ?? [];
const messages = (s: Station = station()) => onDemand.status(s, { files: 0, bytes: 0 })?.notices.map((n) => n.message) ?? [];
const uploads = () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/uploads')).length;

/** The hour files that hold the whole broadcast: one from 13:59 to 14:01, kept after its upload, and one from 14:01 to 14:03. */
function writeHours(): void {
  mkdirSync(join(dir, 'kept'), { recursive: true });
  mkdirSync(join(dir, 'recording'), { recursive: true });
  writeFileSync(join(dir, 'kept', `${sec(START - 60_000)}.mp3`), hourFile(2 * MINUTE, 1000));
  writeFileSync(join(dir, `${sec(START + 60_000)}.mp3`), hourFile(2 * MINUTE, 20_000));
}

beforeEach(() => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  calls = [];
  broadcasts = [broadcast()];
  shows = [SHOW];
  recordings = new Set();
  uploaded = [];
  attached = [];
  fail = () => undefined;
  bucket.clear();
  bucketRequests = [];
  bucketRefuses = false;
  now = END + 5 * 60_000;
  onDemand = newOnDemand();
});

afterAll(() => {
  radiotools.stop(true);
  s3.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe('cutting a broadcast out of the hour files', () => {
  const reader = (bytes: Uint8Array) => async (start: number, end: number) => bytes.subarray(start, end);
  const hours = (list: [number, Uint8Array][]) => list.map(([startMs, bytes]) => ({ name: `${sec(startMs)}.mp3`, startMs, size: bytes.length, read: reader(bytes) }));
  const plan = (list: [number, Uint8Array][], start = START, end = END) => planCut(hours(list), start, end);

  test('takes the frames from the start to the end, over the hour boundary, by the moment in the file name', async () => {
    const a = hourFile(2 * MINUTE, 1000);
    const b = hourFile(2 * MINUTE, 20_000);
    const files = hours([
      [START + 60_000, b],
      [START - 60_000, a],
    ]);
    const cut = await planCut(files, START, END);
    expect(cut.durationSec).toBeCloseTo(120, 6);
    expect(cut.missingSec).toBeCloseTo(0, 6);
    expect(cut.bytes).toBe((1 + 2 * MINUTE) * FRAME_BYTES);
    const bytes = await readCut(cut.segments, 0, cut.bytes, async (name, start, end) => (name === files[0]?.name ? b : a).subarray(start, end));
    // An info frame that states the length, then the second minute of the first file and the first of the second.
    expect(new TextDecoder().decode(bytes.subarray(36, 40))).toBe('Info');
    expect(new DataView(bytes.buffer).getUint32(44)).toBe(2 * MINUTE);
    const numbers = frameNumbers(bytes.subarray(FRAME_BYTES));
    expect(numbers).toHaveLength(2 * MINUTE);
    expect([numbers[0], numbers[MINUTE - 1], numbers[MINUTE], numbers.at(-1)]).toEqual([1000 + MINUTE, 1000 + 2 * MINUTE - 1, 20_000, 20_000 + MINUTE - 1]);
  });

  test('reads any range of a cut, as the parts of an upload ask for it', async () => {
    const a = hourFile(2 * MINUTE, 1000);
    const b = hourFile(2 * MINUTE, 20_000);
    const read = async (name: string, start: number, end: number) => (name === `${sec(START - 60_000)}.mp3` ? a : b).subarray(start, end);
    const cut = await plan([
      [START - 60_000, a],
      [START + 60_000, b],
    ]);
    const whole = await readCut(cut.segments, 0, cut.bytes, read);
    const edge = (1 + MINUTE) * FRAME_BYTES;
    for (const [from, to] of [
      [0, 100],
      [300, 500],
      [edge - 10, edge + 10],
      [cut.bytes - 77, cut.bytes],
    ] as const) {
      expect(await readCut(cut.segments, from, to, read)).toEqual(whole.subarray(from, to));
    }
    // A file that became shorter in the meantime is an error, not silence.
    await expect(readCut(cut.segments, 0, cut.bytes, async () => new Uint8Array(3))).rejects.toThrow('changed while it was read');
  });

  test('counts what no file holds: a station that restarted, a logger that was off', async () => {
    // The first 90 seconds are in no file.
    const late = await plan([[START + 90_000, hourFile(2 * MINUTE)]]);
    expect(late.missingSec).toBeCloseTo(90, 6);
    expect(late.durationSec).toBeCloseTo(30, 6);
    // A hole of 30 seconds in the middle: the first file stops at 14:00:30.
    const hole = await plan([
      [START - 60_000, hourFile(MINUTE + 1250)],
      [START + 60_000, hourFile(2 * MINUTE)],
    ]);
    expect(hole.missingSec).toBeCloseTo(30, 6);
    // The file being written does not reach the end yet.
    const short = await plan([[START - 60_000, hourFile(2 * MINUTE + 1250)]]);
    expect(short.missingSec).toBeCloseTo(30, 6);
    // Nothing at all.
    expect(await plan([])).toMatchObject({ bytes: 0, durationSec: 0, missingSec: 120, segments: [] });
    expect((await plan([[START - 7200_000, hourFile(MINUTE)]])).missingSec).toBe(120);
  });

  test('does not take audio twice when two files overlap', async () => {
    // A clock that jumped: the second file starts 10 s before the first one ends.
    const cut = await plan([
      [START - 60_000, hourFile(2 * MINUTE)],
      [START + 50_000, hourFile(2 * MINUTE)],
    ]);
    expect(cut.durationSec).toBeCloseTo(120, 1);
    expect(cut.missingSec).toBeLessThan(0.1);
  });

  test('finds the hour files where they are: kept, waiting for upload, and the one being recorded', async () => {
    writeHours();
    writeFileSync(join(dir, 'recording', `${sec(START + 180_000)}.mp3`), frames(10));
    writeFileSync(join(dir, 'recording', `${sec(START + 170_000)}.mp3`), frames(10));
    writeFileSync(join(dir, `${sec(START)}.aac`), frames(10));
    writeFileSync(join(dir, 'ondemand.json'), '{}');
    const found = await hourFiles(dir, `${sec(START + 180_000)}.mp3`);
    // Not the AAC file, and not the file in recording/ that nothing writes to.
    expect(found.map((f) => f.name).sort()).toEqual([`${sec(START - 60_000)}.mp3`, `${sec(START + 60_000)}.mp3`, `${sec(START + 180_000)}.mp3`]);
    const kept = found.find((f) => f.startMs === START - 60_000);
    expect(await kept?.read(100, 5000)).toEqual(hourFile(2 * MINUTE, 1000).slice(100, 5000));
  });
});

describe('adding recordings to RadioTools', () => {
  test('cuts an aired broadcast, uploads it and attaches it unpublished', async () => {
    writeHours();
    await onDemand.run(station(), dir, '');

    expect(attached).toEqual([{ broadcast: BROADCAST, body: { assetId, versionId, published: false, description: '', expectedRevision: 0 } }]);
    expect(uploadTitle).toBe('Ochtendshow 2026-12-19 15:00');
    const file = concat(...uploaded);
    expect(file.length).toBe((1 + 2 * MINUTE) * FRAME_BYTES);
    const numbers = frameNumbers(file.subarray(FRAME_BYTES));
    expect([numbers[0], numbers.at(-1)]).toEqual([1000 + MINUTE, 20_000 + MINUTE - 1]);

    const status = onDemand.status(station(), { files: 1, bytes: 10 });
    expect(status).toMatchObject({ attached: 1, lastAttachedTitle: 'Ochtendshow', lastError: null, waiting: 0, keptFiles: 1, keptBytes: 10 });
    expect(status?.notices.map((n) => [n.level, n.type])).toEqual([['info', 'ondemand_attached']]);
    expect(status?.notices[0]?.message).toBe('"Ochtendshow" (2026-12-19 15:00) was added to RadioTools as an unpublished on-demand recording');

    // Once is enough, also when the planning does not show the recording (staff removed it).
    recordings.clear();
    now += 10 * 60_000;
    await onDemand.run(station(), dir, '');
    expect(attached).toHaveLength(1);
    expect(uploads()).toBe(1);
  });

  test('also after a restart of the engine: what is done is kept on disk', async () => {
    writeHours();
    await onDemand.run(station(), dir, '');
    expect(JSON.parse(readFileSync(join(dir, 'ondemand.json'), 'utf8'))).toEqual({ done: { [BROADCAST]: END }, uploaded: {} });

    recordings.clear();
    onDemand = newOnDemand();
    now += 60_000;
    await onDemand.run(station(), dir, '');
    expect(attached).toHaveLength(1);
    expect(uploads()).toBe(1);
  });

  test('counts the shows that ask for recordings, so that none of them can be told', async () => {
    const count = () => onDemand.status(station(), { files: 0, bytes: 0 })?.shows;
    fail = () => refuse(503, 'Not now');
    await onDemand.run(station(), dir, '');
    // Not known is not none.
    expect(count()).toBeNull();
    fail = () => undefined;
    shows = [];
    now += 10 * 60_000;
    await onDemand.run(station(), dir, '');
    expect(count()).toBe(0);
    shows = [SHOW];
    broadcasts = [];
    now += 10 * 60_000;
    await onDemand.run(station(), dir, '');
    expect(count()).toBe(1);
    // Switched off and on again: what was known is out of date.
    await onDemand.run(station((s) => (s.radiotools.enabled = false)), dir, '');
    expect(count()).toBeNull();
  });

  test('only broadcasts of the shows RadioTools lists', async () => {
    writeHours();
    broadcasts = [broadcast({ programId: '22222222-2222-4222-8222-222222222222' })];
    await onDemand.run(station(), dir, '');
    // A RadioTools from before the list: no show asks for it.
    shows = undefined;
    broadcasts = [broadcast()];
    now += 10 * 60_000;
    await onDemand.run(station(), dir, '');
    expect(uploads()).toBe(0);
    expect(attached).toEqual([]);
    expect(types()).toEqual([]);
  });

  test('not while the broadcast is on air, cancelled, or only just over', async () => {
    writeHours();
    broadcasts = [broadcast({ status: 'live' })];
    await onDemand.run(station(), dir, '');
    expect(uploads()).toBe(0);
    expect(onDemand.status(station(), { files: 0, bytes: 0 })?.waiting).toBe(1);

    broadcasts = [broadcast({ status: 'cancelled' })];
    now += 10 * 60_000;
    await onDemand.run(station(), dir, '');
    expect(uploads()).toBe(0);

    // Over for half a minute: the last audio may not be on disk yet.
    onDemand = newOnDemand();
    broadcasts = [broadcast({ status: 'scheduled' })];
    now = END + 30_000;
    await onDemand.run(station(), dir, '');
    expect(uploads()).toBe(0);
    // A broadcast nobody started in RadioTools stays "scheduled": it aired all the same.
    now = END + ON_DEMAND.settleMs;
    await onDemand.run(station(), dir, '');
    expect(attached).toHaveLength(1);
  });

  test('reads the planning again before it cuts a broadcast that ended since the last read', async () => {
    writeHours();
    now = END - 60_000;
    broadcasts = [broadcast({ status: 'live' })];
    await onDemand.run(station(), dir, '');
    // It was cancelled after all: the planning read from before its end must not be trusted.
    broadcasts = [broadcast({ status: 'cancelled' })];
    now = END + ON_DEMAND.settleMs;
    await onDemand.run(station(), dir, '');
    expect(calls.filter((c) => c.path.endsWith('/planning'))).toHaveLength(2);
    expect(uploads()).toBe(0);
  });

  test('leaves a broadcast alone that has a recording, or gets one in the meantime', async () => {
    writeHours();
    // In the planning read already.
    recordings.add(BROADCAST);
    await onDemand.run(station(), dir, '');
    expect(calls.map((c) => c.method)).toEqual(['GET']);

    // Added by staff between the planning read and the upload.
    onDemand = newOnDemand();
    recordings.clear();
    fail = (call) => (call.method === 'GET' && call.path.endsWith('/recording') ? Response.json({ broadcastId: BROADCAST, revision: 1 }) : undefined);
    await onDemand.run(station(), dir, '');
    expect(uploads()).toBe(0);
    expect(attached).toEqual([]);

    // Added while the upload ran: RadioTools refuses the second one, and that is no error.
    rmSync(join(dir, 'ondemand.json'), { force: true });
    onDemand = newOnDemand();
    fail = (call) => (call.method === 'PUT' && call.path.endsWith('/recording') ? refuse(409, 'Revision conflict') : undefined);
    await onDemand.run(station(), dir, '');
    expect(uploads()).toBe(1);
    expect(onDemand.status(station(), { files: 0, bytes: 0 })).toMatchObject({ attached: 0, lastError: null, waiting: 0 });
    expect(types()).toEqual([]);
    now += 10 * 60_000;
    await onDemand.run(station(), dir, '');
    expect(uploads()).toBe(1);
  });

  test('uploads nothing when more than a minute of audio is missing, and says so once', async () => {
    mkdirSync(join(dir, 'kept'), { recursive: true });
    // Only from 14:01:30 on: 90 seconds are missing.
    writeFileSync(join(dir, `${sec(START + 90_000)}.mp3`), hourFile(2 * MINUTE));

    // Shortly after the end, the file of the hour may still arrive: wait.
    now = END + 2 * 60_000;
    await onDemand.run(station(), dir, '');
    expect(types()).toEqual([]);
    expect(onDemand.status(station(), { files: 0, bytes: 0 })).toMatchObject({ waiting: 1, lastError: null });

    now = END + ON_DEMAND.graceMs + 1000;
    await onDemand.run(station(), dir, '');
    expect(uploads()).toBe(0);
    expect(onDemand.status(station(), { files: 0, bytes: 0 })?.notices.map((n) => [n.level, n.type])).toEqual([['warning', 'ondemand_skipped']]);
    expect(messages()[0]).toBe('"Ochtendshow" (2026-12-19 15:00) was not added to RadioTools: 2 minutes of its 2 minutes are missing from the logger\'s recordings');

    // Not again, and the files are free to go.
    now += 10 * 60_000;
    await onDemand.run(station(), dir, '');
    expect(types()).toHaveLength(1);
    expect(onDemand.needs(station(), START + 90_000, START + 210_000)).toBe(false);
  });

  test('a gap of a few seconds is fine', async () => {
    mkdirSync(join(dir, 'kept'), { recursive: true });
    // The station restarted at 14:01: twenty seconds in no file.
    writeFileSync(join(dir, 'kept', `${sec(START - 60_000)}.mp3`), hourFile(2 * MINUTE));
    writeFileSync(join(dir, `${sec(START + 80_000)}.mp3`), hourFile(2 * MINUTE));
    await onDemand.run(station(), dir, '');
    expect(attached).toHaveLength(1);
    // The info frame, a minute from the first file, and of the 40 seconds from the second the 1667 frames that start in them.
    expect(concat(...uploaded).length).toBe((1 + MINUTE + 1667) * FRAME_BYTES);
  });

  test('uses the file that is being recorded when the broadcast ends inside it', async () => {
    mkdirSync(join(dir, 'recording'), { recursive: true });
    const live = `${sec(START - 60_000)}.mp3`;
    writeFileSync(join(dir, 'recording', live), hourFile(4 * MINUTE));
    await onDemand.run(station(), dir, live);
    expect(attached).toHaveLength(1);
    expect(concat(...uploaded).length).toBe((1 + 2 * MINUTE) * FRAME_BYTES);
  });

  test('reports a failure once, tries again with a growing wait, and reports the recovery', async () => {
    writeHours();
    fail = (call) => (call.path.endsWith('/planning') ? refuse(403, 'Forbidden') : undefined);
    await onDemand.run(station(), dir, '');
    await onDemand.run(station(), dir, '');
    expect(types()).toEqual(['ondemand_failed']);
    expect(messages()[0]).toStartWith('RadioTools: The planning could not be read: RadioTools refused the token for this station (403)');
    expect(messages()[0]).not.toContain(TOKEN);
    // The second round came within the wait: one read.
    expect(calls).toHaveLength(1);
    expect(onDemand.status(station(), { files: 0, bytes: 0 })?.scheduleReadAt).toBeNull();

    fail = (call) => (call.path.includes('/parts/') ? refuse(503, 'Part could not be saved. Retry this upload.') : undefined);
    now += 61_000;
    await onDemand.run(station(), dir, '');
    // The planning works, the upload does not: still failing, no second alert.
    expect(types()).toEqual(['ondemand_failed']);
    expect(onDemand.status(station(), { files: 0, bytes: 0 })?.lastError).toBe('"Ochtendshow" (2026-12-19 15:00) could not be added: RadioTools answered HTTP 503: Part could not be saved. Retry this upload');
    // The upload that failed was cancelled.
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: `/api/media/stations/${STATION}/uploads/up` });

    fail = () => undefined;
    now += 60_000;
    await onDemand.run(station(), dir, '');
    expect(uploads()).toBe(1);
    now += 61_000;
    await onDemand.run(station(), dir, '');
    expect(uploads()).toBe(2);
    expect(attached).toHaveLength(1);
    expect(types()).toEqual(['ondemand_failed', 'ondemand_attached', 'ondemand_recovered']);
    expect(onDemand.status(station(), { files: 0, bytes: 0 })?.lastError).toBeNull();
  });

  test('does not upload the audio twice when only attaching failed', async () => {
    writeHours();
    fail = (call) => (call.method === 'PUT' && call.path.endsWith('/recording') ? refuse(500, 'Internal error') : undefined);
    await onDemand.run(station(), dir, '');
    expect(uploads()).toBe(1);
    expect(JSON.parse(readFileSync(join(dir, 'ondemand.json'), 'utf8')).uploaded[BROADCAST]).toEqual({ assetId, versionId, endsAt: END });

    // Also over a restart.
    onDemand = newOnDemand();
    fail = () => undefined;
    now += 3 * 60_000;
    await onDemand.run(station(), dir, '');
    expect(uploads()).toBe(1);
    expect(attached).toHaveLength(1);
  });

  test('does not try again what RadioTools refuses for good', async () => {
    writeHours();
    fail = (call) => (call.path.endsWith('/finalize') ? refuse(400, 'File validation failed. Check upload status for details; choose a supported file and retry.') : undefined);
    await onDemand.run(station(), dir, '');
    expect(types()).toEqual(['ondemand_skipped']);
    expect(messages()[0]).toBe('"Ochtendshow" (2026-12-19 15:00) was not added to RadioTools, which refused its recording: RadioTools refused the file: No playable media tracks');
    fail = () => undefined;
    now += 2 * 3600_000;
    await onDemand.run(station(), dir, '');
    expect(uploads()).toBe(1);
    expect(attached).toEqual([]);
  });

  test('gives up on a broadcast a day after it ended', async () => {
    writeHours();
    fail = (call) => (call.method === 'POST' && call.path.endsWith('/uploads') ? refuse(429, 'Station storage is limited to 1 GiB and ten active uploads.') : undefined);
    await onDemand.run(station(), dir, '');
    expect(types()).toEqual(['ondemand_failed']);
    expect(onDemand.needs(station(), START - 60_000, START + 60_000)).toBe(true);

    now = END + ON_DEMAND.giveUpMs + 1000;
    await onDemand.run(station(), dir, '');
    expect(types()).toEqual(['ondemand_failed', 'ondemand_skipped']);
    expect(messages()[1]).toBe(
      '"Ochtendshow" (2026-12-19 15:00) was not added to RadioTools: it did not work within 24 hours of its end (RadioTools answered HTTP 429: Station storage is limited to 1 GiB and ten active uploads)',
    );
    // No recovery: nothing recovered.
    expect(onDemand.status(station(), { files: 0, bytes: 0 })).toMatchObject({ lastError: null, waiting: 0 });
    now += 60_000;
    await onDemand.run(station(), dir, '');
    expect(types()).toEqual(['ondemand_failed', 'ondemand_skipped']);
    expect(existsSync(join(dir, 'ondemand.json'))).toBe(true);
  });

  test('does nothing without the connection, or while the logger is off or records another format', async () => {
    writeHours();
    for (const off of [
      station((s) => (s.radiotools.enabled = false)),
      station((s) => (s.radiotools.token = '')),
      station((s) => (s.logger.enabled = false)),
      station((s) => (s.logger = { ...s.logger, format: 'aac' })),
    ]) {
      await onDemand.run(off, dir, '');
      expect(onDemand.status(off, { files: 0, bytes: 0 })).toBeUndefined();
      expect(onDemand.needs(off, START, END)).toBe(false);
    }
    expect(calls).toEqual([]);
  });
});

describe('hour files that are only in the object storage', () => {
  /** Past the wait for files that are still on their way. */
  const late = END + ON_DEMAND.graceMs + 60_000;

  test('are read from there when they are gone from the server', async () => {
    // The hours before and after it, and another station whose name starts the same: none of these is read.
    store(START - 3660_000, hourFile(10, 90_000));
    store(START - 60_000, hourFile(2 * MINUTE, 1000));
    store(START + 60_000, hourFile(2 * MINUTE, 20_000));
    store(START + 180_000, hourFile(10, 90_000));
    bucket.set('noord-2/2026/12/19/noord-2_2026-12-19_14-00-30+0000.mp3', hourFile(10, 90_000));
    bucket.set('noord/2026/12/19/notes.txt', new Uint8Array(3));
    now = late;
    await onDemand.run(station(), dir, '');

    expect(attached).toHaveLength(1);
    expect(types()).toEqual(['ondemand_attached']);
    const numbers = frameNumbers(concat(...uploaded).subarray(FRAME_BYTES));
    expect(numbers).toHaveLength(2 * MINUTE);
    expect([numbers[0], numbers[MINUTE - 1], numbers[MINUTE], numbers.at(-1)]).toEqual([1000 + MINUTE, 1000 + 2 * MINUTE - 1, 20_000, 20_000 + MINUTE - 1]);
    const read = new Set(bucketRequests.filter((r) => r.startsWith('read')));
    expect(read.size).toBe(2);
  });

  test('fill in for the ones that are missing, next to those still on the server', async () => {
    // The first 90 seconds are in a file that is gone from the server.
    writeFileSync(join(dir, `${sec(START + 90_000)}.mp3`), hourFile(2 * MINUTE, 20_000));
    store(START - 60_000, hourFile(MINUTE + 3750, 1000));
    // Stored as well: the copy on the server is the one that is read.
    store(START + 90_000, hourFile(2 * MINUTE, 70_000));
    now = late;
    await onDemand.run(station(), dir, '');
    const numbers = frameNumbers(concat(...uploaded).subarray(FRAME_BYTES));
    expect([numbers.length, numbers[0], numbers[3749], numbers[3750], numbers.at(-1)]).toEqual([2 * MINUTE, 1000 + MINUTE, 1000 + MINUTE + 3749, 20_000, 20_000 + 1249]);
  });

  test('are found over midnight', async () => {
    const midnight = Date.parse('2026-12-20T00:00:00Z');
    broadcasts = [broadcast({ startsAt: new Date(midnight - 60_000).toISOString(), endsAt: new Date(midnight + 60_000).toISOString() })];
    store(midnight - 60_000, hourFile(MINUTE, 1000));
    store(midnight, hourFile(2 * MINUTE, 20_000));
    now = midnight + 60_000 + ON_DEMAND.graceMs + 60_000;
    await onDemand.run(station(), dir, '');
    expect(attached).toHaveLength(1);
  });

  test('are not asked for while the files on the server are enough, or may still come', async () => {
    now = END + 2 * 60_000;
    await onDemand.run(station(), dir, '');
    expect(types()).toEqual([]);
    writeHours();
    now = late;
    await onDemand.run(station(), dir, '');
    expect(attached).toHaveLength(1);
    expect(bucketRequests).toEqual([]);
  });

  test('a storage that cannot be read is a failure that is tried again, not a recording that is missing', async () => {
    store(START - 60_000, hourFile(2 * MINUTE, 1000));
    store(START + 60_000, hourFile(2 * MINUTE, 20_000));
    bucketRefuses = true;
    now = late;
    await onDemand.run(station(), dir, '');
    expect(types()).toEqual(['ondemand_failed']);
    expect(messages()[0]).toBe(
      'RadioTools: "Ochtendshow" (2026-12-19 15:00) could not be added: 2 minutes of its 2 minutes are not on the server any more, and the object storage of the logger could not be read: AccessDenied: Access Denied. Check that the key may list and read the bucket. It is tried again.',
    );
    expect(uploads()).toBe(0);

    // The key may read now.
    bucketRefuses = false;
    now += 3 * 60_000;
    await onDemand.run(station(), dir, '');
    expect(attached).toHaveLength(1);
    expect(types()).toEqual(['ondemand_failed', 'ondemand_attached', 'ondemand_recovered']);
  });

  test('are not read for a broadcast that is too long for RadioTools', async () => {
    const start = END - 24 * 3600_000;
    broadcasts = [broadcast({ startsAt: new Date(start).toISOString() })];
    store(start, hourFile(MINUTE));
    now = late;
    await onDemand.run(station(), dir, '');
    expect(types()).toEqual(['ondemand_skipped']);
    expect(messages()[0]).toBe('"Ochtendshow" (2026-12-19 15:00) was not added to RadioTools: it lasts 1440 minutes, and RadioTools takes recordings of at most 6 hours');
    expect(bucketRequests).toEqual([]);
  });
});

describe('which hour files stay for RadioTools', () => {
  test('every recent file while the planning is not known', () => {
    now = END + 5 * 60_000;
    expect(onDemand.needs(station(), START - 3600_000, START)).toBe(true);
    // Too old for any broadcast in it to be added still: 24 hours to give up, and 6 for the longest recording.
    expect(onDemand.needs(station(), now - 32 * 3600_000, now - 31 * 3600_000)).toBe(false);
    expect(onDemand.needs(station(), now - 30 * 3600_000, now - 29 * 3600_000)).toBe(true);
  });

  test('the files a broadcast without its recording overlaps, until it has it', async () => {
    writeHours();
    broadcasts = [broadcast({ status: 'live' }), broadcast({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', programId: 'other' })];
    await onDemand.run(station(), dir, '');
    expect(onDemand.needs(station(), START - 60_000, START + 60_000)).toBe(true);
    expect(onDemand.needs(station(), START + 60_000, START + 180_000)).toBe(true);
    // Before and after it: nothing asks for these.
    expect(onDemand.needs(station(), START - 3600_000, START)).toBe(false);
    expect(onDemand.needs(station(), END, END + 60_000)).toBe(false);
    // Audio from after the planning was read may be of a broadcast it does not show yet.
    expect(onDemand.needs(station(), now - 60_000, now + 60_000)).toBe(true);

    broadcasts = [broadcast()];
    now += 6 * 60_000;
    await onDemand.run(station(), dir, '');
    expect(attached).toHaveLength(1);
    expect(onDemand.needs(station(), START - 60_000, START + 60_000)).toBe(false);
  });
});
