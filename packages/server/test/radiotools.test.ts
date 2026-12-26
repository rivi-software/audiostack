import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_RADIOTOOLS, newStationInput, type OnDemandNotice, type StationRuntime } from '@audiostack/shared';

// The RadioTools connection of a station: how it is stored, tested, and how
// what the engine reports about it becomes events and alerts.

const dataDir = mkdtempSync(join(tmpdir(), 'audiostack-radiotools-'));
Object.assign(process.env, { DATA_DIR: dataDir, ENGINE_TOKEN: 't', ICECAST_SOURCE_PASSWORD: 's', ICECAST_ADMIN_PASSWORD: 'a' });

const STATION = '5f0c2a9e-7b1d-4c3a-9e2f-1a2b3c4d5e6f';
const TOKEN = 'rtm_secret-token-of-the-test';

const { db } = await import('../src/db.ts');
const { createStation, getStation, listStations, updateStation } = await import('../src/stations.ts');
const { testRadioTools } = await import('../src/radiotools.ts');
const { listEvents, onEvent } = await import('../src/events.ts');
const { monitor } = await import('../src/monitor.ts');

let answer: () => Response = () => Response.json({ broadcasts: [], autoOnDemandProgramIds: ['11111111-1111-4111-8111-111111111111'] });
const requests: { path: string; auth: string | null }[] = [];
const radiotools = Bun.serve({
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    requests.push({ path: url.pathname + url.search, auth: req.headers.get('authorization') });
    return answer();
  },
});
afterAll(() => radiotools.stop(true));
const connection = () => ({ enabled: true, url: `http://127.0.0.1:${radiotools.port}`, stationId: STATION, token: TOKEN });

test('a station from before the connection existed reads as one without', () => {
  const { id, slug, radiotools: _radiotools, ...rest } = newStationInput('Old', 'old', 9010);
  new Database(join(dataDir, 'audiostack.db'))
    .query('INSERT INTO stations (id, slug, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('old0000001', 'old', JSON.stringify({ ...rest, fallback: null, metadataToken: 'token' }), '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  expect(getStation('old0000001').radiotools).toEqual(DEFAULT_RADIOTOOLS);
  expect(createStation({ name: 'New' }).radiotools).toEqual(DEFAULT_RADIOTOOLS);
});

test('the token is kept with the station, as the storage secret of the logger is', () => {
  const station = createStation({ name: 'Noord' });
  // What the dashboard sends back: the station without the fields the server manages.
  const { fallback: _fallback, metadataToken: _token, createdAt: _created, updatedAt: _updated, ...input } = station;
  input.logger = { enabled: true, format: 'mp3', bitrate: 128, storage: { ...input.logger.storage, bucket: 'radio-logger', accessKeyId: 'key', secretAccessKey: 'storage-secret' } };
  input.radiotools = connection();
  const saved = updateStation(station.id, input);
  // The dashboard edits both in a password field, and gets them back to do so.
  expect(saved.radiotools).toEqual(connection());
  expect(saved.logger.storage.secretAccessKey).toBe('storage-secret');
  expect(listStations().find((s) => s.id === station.id)?.radiotools.token).toBe(TOKEN);
  const row = db.query('SELECT config FROM stations WHERE id = ?').get(station.id) as { config: string };
  expect(JSON.parse(row.config).radiotools).toEqual(connection());

  // It needs a logger that records MP3.
  input.logger = { ...input.logger, format: 'flac', bitrate: 0 };
  expect(() => updateStation(station.id, input)).toThrow('RadioTools takes MP3 recordings');
});

test('the connection test reads the planning, and says what to check when it fails', async () => {
  expect(await testRadioTools(connection())).toEqual({ ok: true });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.path).toMatch(new RegExp(`^/api/v1/management/stations/${STATION}/planning\\?fromDate=\\d{4}-\\d\\d-\\d\\d&throughDate=\\d{4}-\\d\\d-\\d\\d$`));
  expect(requests[0]?.auth).toBe(`Bearer ${TOKEN}`);

  answer = () => Response.json({ error: { code: 'FORBIDDEN', message: 'Forbidden' } }, { status: 403 });
  const refused = await testRadioTools(connection());
  expect(refused.ok).toBe(false);
  expect(refused.error).toContain('refused the token for this station (403)');
  expect(refused.error).not.toContain(TOKEN);

  answer = () => Response.json({ error: { code: 'UNAUTHENTICATED', message: 'Unauthenticated' } }, { status: 401 });
  expect((await testRadioTools(connection())).error).toContain('did not accept the token (401)');
  answer = () => Response.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, { status: 404 });
  expect((await testRadioTools(connection())).error).toContain('Check the address and the station id');
  answer = () => new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
  expect((await testRadioTools(connection())).error).toContain('Check the address');
  expect((await testRadioTools({ ...connection(), url: 'http://127.0.0.1:1' })).error).toStartWith('RadioTools cannot be reached');

  // Nothing is asked with half a connection.
  requests.length = 0;
  expect(await testRadioTools({ ...connection(), token: '' })).toEqual({ ok: false, error: 'Fill in the address, the station id and the token first' });
  expect((await testRadioTools({ ...connection(), stationId: 'noord' })).ok).toBe(false);
  expect(requests).toEqual([]);
});

test('the connection test warns when it works but no show asks for recordings', async () => {
  for (const planning of [
    { broadcasts: [], autoOnDemandProgramIds: [] },
    // A RadioTools from before the list.
    { broadcasts: [] },
  ]) {
    answer = () => Response.json(planning);
    const result = await testRadioTools(connection());
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.warning).toContain('no show has automatic recordings on');
  }
});

test('what the engine reports about the connection becomes events, each once', () => {
  const station = createStation({ name: 'Events' });
  const compare = (before: StationRuntime | undefined, now: StationRuntime) =>
    (monitor as unknown as { compare: (station: unknown, before: StationRuntime | undefined, now: StationRuntime) => void }).compare(station, before, now);
  const runtime = (notices: OnDemandNotice[]): StationRuntime => ({
    stationId: station.id,
    state: 'running',
    pid: 1,
    startedAt: null,
    restarts: 0,
    error: null,
    runningHash: 'h',
    desiredHash: 'h',
    live: null,
    onDemand: { scheduleReadAt: null, lastError: null, lastErrorAt: null, attached: 0, lastAttachedAt: null, lastAttachedTitle: null, waiting: 0, keptFiles: 0, keptBytes: 0, notices },
  });
  const events = () =>
    listEvents(station.id, 50)
      .reverse()
      .map((e) => [e.level, e.type, e.message]);
  const alerts: string[] = [];
  onEvent((event) => {
    if (event.stationId === station.id) alerts.push(event.type);
  });

  const old: OnDemandNotice = { id: 100, level: 'warning', type: 'ondemand_skipped', message: 'From before the controller started' };
  const failed: OnDemandNotice = { id: 200, level: 'warning', type: 'ondemand_failed', message: 'RadioTools: The planning could not be read. It is tried again.' };
  const recovered: OnDemandNotice = { id: 300, level: 'info', type: 'ondemand_recovered', message: 'RadioTools: recordings are added again' };
  const added: OnDemandNotice = { id: 301, level: 'info', type: 'ondemand_attached', message: '"Ochtendshow" was added to RadioTools as an unpublished on-demand recording' };

  // The first look after a start of the controller: the past is no news.
  compare(undefined, runtime([old]));
  expect(events()).toEqual([]);
  compare(runtime([old]), runtime([old, failed]));
  compare(runtime([old, failed]), runtime([old, failed]));
  compare(runtime([old, failed]), runtime([old, failed, recovered, added]));
  compare(runtime([old, failed, recovered, added]), runtime([old, failed, recovered, added]));
  expect(events()).toEqual([
    ['warning', 'ondemand_failed', failed.message],
    ['info', 'ondemand_recovered', recovered.message],
    ['info', 'ondemand_attached', added.message],
  ]);
  expect(alerts).toEqual(['ondemand_failed', 'ondemand_recovered', 'ondemand_attached']);

  // The engine restarted: its list starts again, with higher numbers.
  const skipped: OnDemandNotice = { id: 400, level: 'warning', type: 'ondemand_skipped', message: '"Middagshow" was not added to RadioTools: 12 minutes of its 60 minutes are missing' };
  compare(runtime([]), runtime([skipped]));
  expect(events().at(-1)).toEqual(['warning', 'ondemand_skipped', skipped.message]);
  // A station without the connection reports nothing.
  compare(runtime([skipped]), { ...runtime([]), onDemand: undefined });
  expect(events()).toHaveLength(4);
});
