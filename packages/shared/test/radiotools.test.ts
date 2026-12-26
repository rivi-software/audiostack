import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  DEFAULT_LOGGER,
  describeRadioToolsError,
  generateStationScript,
  hasAired,
  newStationInput,
  ON_DEMAND,
  parsePlanning,
  RADIOTOOLS_PART_BYTES,
  RadioToolsClient,
  RadioToolsError,
  radioToolsActive,
  StationInputSchema,
  StationSchema,
  utcDate,
  wantedBroadcasts,
  type RadioToolsPlanning,
  type ScriptOptions,
  type StationInput,
} from '../src/index.ts';

const STATION = '5f0c2a9e-7b1d-4c3a-9e2f-1a2b3c4d5e6f';
const TOKEN = 'rtm_secret-token-of-the-test';
const SHOW = '11111111-1111-4111-8111-111111111111';
const OTHER_SHOW = '22222222-2222-4222-8222-222222222222';
const NOW = Date.parse('2026-12-19T15:00:00Z');

function broadcast(id: string, change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    programId: SHOW,
    title: 'Ochtendshow',
    localDate: '2026-12-19',
    startTime: '13:00',
    startsAt: '2026-12-19T12:00:00.000Z',
    endsAt: '2026-12-19T14:00:00.000Z',
    status: 'completed',
    recording: null,
    ...change,
  };
}

function planning(broadcasts: Record<string, unknown>[], extra: Record<string, unknown> = { autoOnDemandProgramIds: [SHOW] }): RadioToolsPlanning {
  const parsed = parsePlanning({ timezone: 'Europe/Amsterdam', programs: [], broadcasts, truncated: false, ...extra });
  if (!parsed) throw new Error('planning did not parse');
  return parsed;
}

describe('which broadcasts get a recording', () => {
  test('only those of a show that asks for it', () => {
    const wanted = wantedBroadcasts(planning([broadcast('a'), broadcast('b', { programId: OTHER_SHOW })]), NOW);
    expect(wanted.map((b) => b.id)).toEqual(['a']);
  });

  test('a planning without the list of shows asks for none', () => {
    expect(planning([broadcast('a')], {}).autoOnDemandProgramIds).toEqual([]);
    expect(wantedBroadcasts(planning([broadcast('a')], {}), NOW)).toEqual([]);
    expect(wantedBroadcasts(planning([broadcast('a')], { autoOnDemandProgramIds: 'yes' }), NOW)).toEqual([]);
  });

  test('not one that has a recording, published or not, and not a cancelled one', () => {
    const wanted = wantedBroadcasts(
      planning([
        broadcast('has', { recording: { published: false, durationSeconds: 7200 } }),
        broadcast('cancelled', { status: 'cancelled' }),
        broadcast('free'),
      ]),
      NOW,
    );
    expect(wanted.map((b) => b.id)).toEqual(['free']);
  });

  test('not one that ended long before the time it is given up after, and oldest first', () => {
    const old = new Date(NOW - ON_DEMAND.giveUpMs - ON_DEMAND.afterGiveUpMs - 1000).toISOString();
    const wanted = wantedBroadcasts(
      planning([
        broadcast('later', { startsAt: '2026-12-19T14:00:00Z', endsAt: '2026-12-19T16:00:00Z', status: 'live' }),
        broadcast('old', { startsAt: '2026-12-18T10:00:00Z', endsAt: old }),
        broadcast('earlier'),
        broadcast('tomorrow', { startsAt: '2026-12-20T12:00:00Z', endsAt: '2026-12-20T14:00:00Z', status: 'scheduled' }),
      ]),
      NOW,
    );
    // On air and still to come are in: their audio must be kept.
    expect(wanted.map((b) => b.id)).toEqual(['earlier', 'later', 'tomorrow']);
  });

  test('a broadcast has aired once it ended, unless it was cancelled or is still on air', () => {
    const ended = '2026-12-19T14:00:00Z';
    expect(hasAired({ status: 'completed', endsAt: ended }, NOW)).toBe(true);
    // Nobody started it in RadioTools: it stays "scheduled", and RadioTools takes a recording for it.
    expect(hasAired({ status: 'scheduled', endsAt: ended }, NOW)).toBe(true);
    expect(hasAired({ status: 'live', endsAt: ended }, NOW)).toBe(false);
    expect(hasAired({ status: 'cancelled', endsAt: ended }, NOW)).toBe(false);
    expect(hasAired({ status: 'completed', endsAt: '2026-12-19T16:00:00Z' }, NOW)).toBe(false);
  });

  test('entries that are no broadcast are left out', () => {
    expect(planning([broadcast('a'), { id: 'x' }, broadcast('', {}), broadcast('b', { endsAt: 'soon' })]).broadcasts.map((b) => b.id)).toEqual(['a']);
    expect(parsePlanning({ error: 'no' })).toBeNull();
    expect(parsePlanning('<html>')).toBeNull();
  });

  test('dates around a moment', () => {
    expect(utcDate(NOW)).toBe('2026-12-19');
    expect(utcDate(NOW, -2)).toBe('2026-12-17');
    expect(utcDate(Date.parse('2026-12-31T23:00:00Z'), 1)).toBe('2027-01-01');
  });
});

describe('the connection as a setting', () => {
  const connection = { enabled: true, url: 'https://app.radiotools.example', stationId: STATION, token: TOKEN };
  const storage = { ...DEFAULT_LOGGER.storage, bucket: 'radio-logger', accessKeyId: 'key', secretAccessKey: 'secret' };

  function input(change: (input: StationInput) => void = () => undefined): StationInput {
    const value = newStationInput('Test', 'test', 9000);
    value.logger = { enabled: true, format: 'mp3', bitrate: 128, storage };
    value.radiotools = { ...connection };
    change(value);
    return value;
  }
  const paths = (value: StationInput) => StationInputSchema.safeParse(value).error?.issues.map((i) => i.path.join('.')) ?? [];

  test('a new station has none, and saves', () => {
    const value = newStationInput('Test', 'test', 9000);
    expect(value.radiotools).toEqual({ enabled: false, url: '', stationId: '', token: '' });
    expect(paths(value)).toEqual([]);
    expect(radioToolsActive(value)).toBe(false);
  });

  test('switched on, it needs the address, the station id and the token', () => {
    expect(paths(input())).toEqual([]);
    expect(paths(input((v) => (v.radiotools = { enabled: true, url: '', stationId: '', token: '' })))).toEqual(['radiotools.url', 'radiotools.stationId', 'radiotools.token']);
    expect(paths(input((v) => (v.radiotools.stationId = 'noord')))).toEqual(['radiotools.stationId']);
    expect(paths(input((v) => (v.radiotools.url = 'ftp://app.radiotools.example')))).toEqual(['radiotools.url']);
  });

  test('it is an addition to a logger with storage that records MP3', () => {
    expect(paths(input((v) => (v.logger.storage = { ...DEFAULT_LOGGER.storage })))).toContain('radiotools.enabled');
    for (const format of ['aac', 'opus', 'flac'] as const) {
      const result = StationInputSchema.safeParse(input((v) => (v.logger = { ...v.logger, format, bitrate: format === 'flac' ? 0 : 128 })));
      expect(result.error?.issues.map((i) => i.path.join('.'))).toEqual(['radiotools.enabled']);
      expect(result.error?.issues[0]?.message).toContain('MP3');
    }
    // Switched off, the settings may stay filled in with any logger.
    expect(paths(input((v) => ((v.radiotools.enabled = false), (v.logger = { ...v.logger, format: 'flac', bitrate: 0 }))))).toEqual([]);
  });

  test('it only does something while the logger is on', () => {
    expect(radioToolsActive(input())).toBe(true);
    expect(radioToolsActive(input((v) => (v.logger.enabled = false)))).toBe(false);
    expect(radioToolsActive(input((v) => (v.logger.format = 'aac')))).toBe(false);
    expect(radioToolsActive(input((v) => (v.radiotools.token = '')))).toBe(false);
    // A station an engine saved before the connection existed.
    expect(radioToolsActive({ logger: input().logger })).toBe(false);
  });

  test('the token stays out of the station script, and changing the connection restarts nothing', () => {
    const now = '2026-01-01T00:00:00.000Z';
    const options: ScriptOptions = { libPath: 'lib.liq', httpPort: 7100, runtimePath: 'runtime.json', hlsDir: 'hls', fallbackPath: 'fallback', loggerDir: 'logger', icecast: { host: 'icecast', port: 8000, sourcePassword: 's' } };
    const fixed = (value: StationInput) => {
      value.inputs.forEach((item, i) => ((item.id = `input${i}aa`), (item.passphrase = 'fixed-passphrase-123')));
      value.streams.forEach((stream, i) => (stream.id = `stream${i}aa`));
      return StationSchema.parse({ ...value, id: 'test01', slug: 'test', fallback: null, metadataToken: 't', createdAt: now, updatedAt: now });
    };
    const withConnection = generateStationScript(fixed(input()), options);
    const without = generateStationScript(fixed(input((v) => (v.radiotools = { enabled: false, url: '', stationId: '', token: '' }))), options);
    expect(withConnection).toBe(without);
    expect(withConnection).not.toContain(TOKEN);
    expect(withConnection).not.toContain('radiotools');
  });
});

// A stand-in for RadioTools: the planning, the media upload and the recording of a broadcast.
interface Seen {
  method: string;
  path: string;
  auth: string | null;
  type: string | null;
  body: unknown;
  bytes: number;
}
const seen: Seen[] = [];
let respond: (seen: Seen, req: Request) => Response | undefined = () => undefined;
const uploadId = '33333333-3333-4333-8333-333333333333';
const assetId = '44444444-4444-4444-8444-444444444444';
const versionId = '55555555-5555-4555-8555-555555555555';
const refuse = (status: number, code: string, message: string) => Response.json({ error: { code, message, requestId: uploadId } }, { status });

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const type = req.headers.get('content-type');
    const raw = new Uint8Array(await req.arrayBuffer());
    const entry: Seen = {
      method: req.method,
      path: url.pathname + url.search,
      auth: req.headers.get('authorization'),
      type,
      body: type === 'application/json' ? JSON.parse(new TextDecoder().decode(raw)) : null,
      bytes: raw.length,
    };
    seen.push(entry);
    const special = respond(entry, req);
    if (special) return special;
    // As RadioTools does, before it looks at the token.
    if (req.method !== 'GET' && req.headers.get('origin') !== url.origin) return refuse(403, 'FORBIDDEN', 'Station access denied.');
    if (entry.auth !== `Bearer ${TOKEN}`) return refuse(403, 'FORBIDDEN', 'Forbidden');
    const media = `/api/media/stations/${STATION}/uploads`;
    const plan = `/api/v1/management/stations/${STATION}/planning`;
    if (req.method === 'GET' && url.pathname === plan) return Response.json({ timezone: 'Europe/Amsterdam', broadcasts: [broadcast('a')], autoOnDemandProgramIds: [SHOW], truncated: false });
    if (req.method === 'POST' && url.pathname === media) return Response.json({ id: uploadId, assetId, versionId, state: 'uploading', expiresAt: 0, partSize: RADIOTOOLS_PART_BYTES, received: [], error: null });
    if (req.method === 'PUT' && url.pathname.startsWith(`${media}/${uploadId}/parts/`)) return Response.json({ id: uploadId, state: 'uploading' });
    if (req.method === 'POST' && url.pathname === `${media}/${uploadId}/finalize`) return Response.json({ id: assetId, versionId, kind: 'audio', mime: 'audio/mpeg' });
    if (req.method === 'DELETE' && url.pathname === `${media}/${uploadId}`) return Response.json({ id: uploadId, state: 'cancelled' });
    if (req.method === 'GET' && url.pathname === `${media}/${uploadId}`) return Response.json({ id: uploadId, assetId, versionId, state: 'failed', error: 'Invalid duration (maximum six hours).' });
    if (req.method === 'GET' && url.pathname.endsWith('/recording')) return refuse(404, 'NOT_FOUND', 'Not found');
    if (req.method === 'PUT' && url.pathname.endsWith('/recording')) return Response.json({ broadcastId: 'a', revision: 1, published: false });
    return refuse(404, 'NOT_FOUND', 'Not found');
  },
});
const base = `http://127.0.0.1:${server.port}`;
const client = (change: Partial<{ url: string; stationId: string; token: string }> = {}) =>
  new RadioToolsClient({ url: base, stationId: STATION, token: TOKEN, ...change }, { timeoutMs: 2000, partTimeoutMs: 2000, finalizeTimeoutMs: 2000 });
const failure = async (run: Promise<unknown>): Promise<RadioToolsError> => {
  try {
    await run;
  } catch (err) {
    if (err instanceof RadioToolsError) return err;
    throw err;
  }
  throw new Error('expected a RadioToolsError');
};

describe('the RadioTools client', () => {
  beforeEach(() => {
    seen.length = 0;
    respond = () => undefined;
  });
  afterAll(() => server.stop(true));

  test('reads the planning of a range of dates with the token', async () => {
    const result = await client({ url: `${base}/` }).planning('2026-12-17', '2026-12-20');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'GET', path: `/api/v1/management/stations/${STATION}/planning?fromDate=2026-12-17&throughDate=2026-12-20`, auth: `Bearer ${TOKEN}` });
    expect(result.autoOnDemandProgramIds).toEqual([SHOW]);
    expect(result.broadcasts).toEqual([
      { id: 'a', programId: SHOW, title: 'Ochtendshow', startsAt: '2026-12-19T12:00:00.000Z', endsAt: '2026-12-19T14:00:00.000Z', status: 'completed', localDate: '2026-12-19', startTime: '13:00', hasRecording: false },
    ]);
  });

  test('says what to check for a wrong token, station or address, without showing the token', async () => {
    const wrongToken = await failure(client({ token: 'rtm_wrong' }).planning('2026-12-19', '2026-12-19'));
    expect(wrongToken.status).toBe(403);
    expect(describeRadioToolsError(wrongToken)).toContain('refused the token for this station (403)');

    respond = () => refuse(401, 'UNAUTHENTICATED', 'Unauthenticated');
    expect(describeRadioToolsError(await failure(client().planning('2026-12-19', '2026-12-19')))).toContain('did not accept the token (401)');

    respond = () => refuse(404, 'NOT_FOUND', 'Not found');
    expect(describeRadioToolsError(await failure(client().planning('2026-12-19', '2026-12-19')))).toContain('Check the address and the station id');

    // Another website at that address: it answers, but not as RadioTools.
    respond = () => new Response('<html>Welcome</html>', { headers: { 'Content-Type': 'text/html' } });
    expect(describeRadioToolsError(await failure(client().planning('2026-12-19', '2026-12-19')))).toContain('Check the address');
    respond = () => Response.json({ hello: 'world' });
    expect(describeRadioToolsError(await failure(client().planning('2026-12-19', '2026-12-19')))).toContain('not with a planning');

    const unreachable = await failure(client({ url: 'http://127.0.0.1:1' }).planning('2026-12-19', '2026-12-19'));
    expect(unreachable.status).toBe(0);
    expect(describeRadioToolsError(unreachable)).toMatch(/^RadioTools cannot be reached: .+ Check the address$/);

    respond = () => refuse(500, 'INTERNAL_ERROR', 'Internal error');
    const broken = describeRadioToolsError(await failure(client().planning('2026-12-19', '2026-12-19')));
    expect(broken).toBe('RadioTools answered HTTP 500: Internal error');

    for (const err of [wrongToken, unreachable]) expect(`${err.message} ${describeRadioToolsError(err)}`).not.toContain('rtm_');
  });

  test('does not follow a redirect with the token', async () => {
    respond = (entry) => (entry.path.startsWith('/elsewhere') ? Response.json({ broadcasts: [] }) : new Response(null, { status: 302, headers: { Location: `${base}/elsewhere` } }));
    const err = await failure(client().planning('2026-12-19', '2026-12-19'));
    expect(err.message).toContain(`redirects to ${base}/elsewhere`);
    expect(seen.map((s) => s.path.startsWith('/elsewhere'))).toEqual([false]);
  });

  test('gives up on a request that gets no answer', async () => {
    respond = () => undefined;
    const slow = Bun.serve({ port: 0, fetch: async () => (await Bun.sleep(1500), new Response('{}')) });
    try {
      const err = await failure(new RadioToolsClient({ url: `http://127.0.0.1:${slow.port}`, stationId: STATION, token: TOKEN }, { timeoutMs: 200 }).planning('2026-12-19', '2026-12-19'));
      expect(err.status).toBe(0);
      expect(err.message).toContain('no answer within');
    } finally {
      slow.stop(true);
    }
  });

  test('uploads audio in parts of exactly 5 MiB and a last part with the rest', async () => {
    const size = 2 * RADIOTOOLS_PART_BYTES + 1234;
    const ranges: [number, number][] = [];
    const result = await client().uploadAudio('Ochtendshow 2026-12-19 13:00', size, async (start, end) => {
      ranges.push([start, end]);
      return new Uint8Array(end - start).fill(start === 0 ? 1 : 2);
    });
    expect(result).toEqual({ assetId, versionId });
    expect(ranges).toEqual([
      [0, RADIOTOOLS_PART_BYTES],
      [RADIOTOOLS_PART_BYTES, 2 * RADIOTOOLS_PART_BYTES],
      [2 * RADIOTOOLS_PART_BYTES, size],
    ]);
    const media = `/api/media/stations/${STATION}/uploads`;
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([`POST ${media}`, `PUT ${media}/${uploadId}/parts/1`, `PUT ${media}/${uploadId}/parts/2`, `PUT ${media}/${uploadId}/parts/3`, `POST ${media}/${uploadId}/finalize`]);
    expect(seen[0]).toMatchObject({ type: 'application/json', body: { size, title: 'Ochtendshow 2026-12-19 13:00' } });
    expect(seen.slice(1, 4).map((s) => [s.type, s.bytes])).toEqual([
      ['application/octet-stream', RADIOTOOLS_PART_BYTES],
      ['application/octet-stream', RADIOTOOLS_PART_BYTES],
      ['application/octet-stream', 1234],
    ]);
    expect(seen.every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true);
    // The title of a media file is at most 200 characters.
    seen.length = 0;
    await client().uploadAudio('x'.repeat(300), 10, async (start, end) => new Uint8Array(end - start));
    expect((seen[0]?.body as { title: string }).title).toHaveLength(200);
  });

  test('sends a part again when RadioTools could not save it', async () => {
    let failures = 2;
    respond = (entry) => (entry.method === 'PUT' && entry.path.endsWith('/parts/1') && failures-- > 0 ? refuse(503, 'PROVIDER_UNAVAILABLE', 'Part could not be saved. Retry this upload.') : undefined);
    await client().uploadAudio('t', 100, async (start, end) => new Uint8Array(end - start));
    expect(seen.filter((s) => s.path.endsWith('/parts/1'))).toHaveLength(3);
  });

  test('cancels an upload that fails, and passes on why RadioTools refused the file', async () => {
    respond = (entry) => (entry.path.endsWith('/finalize') ? refuse(400, '', 'File validation failed. Check upload status for details; choose a supported file and retry.') : undefined);
    const err = await failure(client().uploadAudio('t', 100, async (start, end) => new Uint8Array(end - start)));
    expect(err.status).toBe(400);
    expect(err.message).toBe('RadioTools refused the file: Invalid duration (maximum six hours).');
    const media = `/api/media/stations/${STATION}/uploads/${uploadId}`;
    expect(seen.slice(-2).map((s) => `${s.method} ${s.path}`)).toEqual([`GET ${media}`, `DELETE ${media}`]);

    // Storage full, or ten uploads at once: nothing was started, so nothing is cancelled.
    seen.length = 0;
    respond = (entry) => (entry.method === 'POST' ? refuse(429, '', 'Station storage is limited to 1 GiB and ten active uploads.') : undefined);
    const full = await failure(client().uploadAudio('t', 100, async (start, end) => new Uint8Array(end - start)));
    expect(describeRadioToolsError(full)).toBe('RadioTools answered HTTP 429: Station storage is limited to 1 GiB and ten active uploads.');
    expect(seen).toHaveLength(1);
  });

  test('takes a file as stored when only the answer to finalize was lost', async () => {
    respond = (entry) => {
      if (entry.path.endsWith('/finalize')) return refuse(503, '', 'Upload committed; refresh the library to view it.');
      if (entry.method === 'GET') return Response.json({ id: uploadId, assetId, versionId, state: 'ready', error: null });
      return undefined;
    };
    expect(await client().uploadAudio('t', 100, async (start, end) => new Uint8Array(end - start))).toEqual({ assetId, versionId });
    expect(seen.some((s) => s.method === 'DELETE')).toBe(false);
  });

  test('asks whether a broadcast has a recording', async () => {
    expect(await client().hasRecording('a')).toBe(false);
    expect(seen[0]).toMatchObject({ method: 'GET', path: `/api/v1/management/stations/${STATION}/planning/broadcasts/a/recording` });
    respond = () => Response.json({ broadcastId: 'a', revision: 2 });
    expect(await client().hasRecording('a')).toBe(true);
    respond = () => refuse(403, 'FORBIDDEN', 'Forbidden');
    expect((await failure(client().hasRecording('a'))).status).toBe(403);
  });

  test('attaches a recording unpublished, and only as the first one', async () => {
    expect(await client().attachRecording('a', { assetId, versionId })).toBe('attached');
    expect(seen[0]).toMatchObject({
      method: 'PUT',
      path: `/api/v1/management/stations/${STATION}/planning/broadcasts/a/recording`,
      type: 'application/json',
      body: { assetId, versionId, published: false, description: '', expectedRevision: 0 },
    });
    // Staff added one in the meantime: theirs wins.
    respond = () => refuse(409, 'REVISION_CONFLICT', 'Revision conflict');
    expect(await client().attachRecording('a', { assetId, versionId })).toBe('conflict');
    respond = () => refuse(400, 'VALIDATION_ERROR', 'Validation error');
    expect((await failure(client().attachRecording('a', { assetId, versionId }))).status).toBe(400);
  });
});
