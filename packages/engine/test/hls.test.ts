import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newStationInput, StationSchema, type Station } from '@audiostack/shared';
import type { Engine } from '../src/engine.ts';
import { ListenerLimits } from '../src/limits.ts';

// The HLS server reads the engine configuration from the environment when imported.
process.env.ENGINE_TOKEN ??= 'test-token';
const { HlsServer, MAX_SESSIONS_PER_ADDRESS, addressGroup } = await import('../src/hls.ts');

const root = mkdtempSync(join(tmpdir(), 'audiostack-hls-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function station(id: string, maxListeners: number): Station {
  const now = new Date().toISOString();
  return StationSchema.parse({ ...newStationInput(id, id, 9000), id, slug: id, maxListeners, fallback: null, metadataToken: 't', createdAt: now, updatedAt: now });
}

/** An HLS server over playlists on disk, next to an Icecast that reports `icecast` listeners. */
function setup(stations: Station[], icecast = new Map<string, number>()) {
  for (const s of stations) {
    mkdirSync(join(root, s.id), { recursive: true });
    writeFileSync(join(root, s.id, 'master.m3u8'), '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=96000,CODECS="mp4a.40.2"\nv_low.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=192000,CODECS="mp4a.40.2"\nv_high.m3u8\n');
    for (const name of ['v_low', 'v_high']) writeFileSync(join(root, s.id, `${name}.m3u8`), `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n${name}_1.ts\n`);
    writeFileSync(join(root, s.id, 'v_low_1.ts'), 'segment');
  }
  const engine = {
    stationBySlug: (slug: string) => stations.find((s) => s.slug === slug),
    hlsDir: (id: string) => join(root, id),
  } as unknown as Engine;
  const limits: ListenerLimits = new ListenerLimits({ icecastCounts: async () => icecast, hlsSessions: (id): number => hls.sessionCount(id) });
  const hls = new HlsServer(engine, limits);
  const get = (path: string, userAgent = 'test-player', ip = '192.0.2.10') =>
    hls.handle(new Request(`http://stream.example${path}`, { headers: { 'User-Agent': userAgent } }), ip);
  const firstUri = (playlist: string) => playlist.split('\n').find((line) => line.trim() !== '' && !line.startsWith('#')) ?? '';
  /** What a player does: fetch the master playlist, then the first rendition it lists, then its first segment. */
  const tuneIn = async (slug: string, ip = '192.0.2.10'): Promise<{ status: number; rendition: string | null; segment: string | null }> => {
    const master = await get(`/hls/${slug}/master.m3u8`, 'test-player', ip);
    if (!master.ok) return { status: master.status, rendition: null, segment: null };
    const rendition = firstUri(await master.text());
    const res = await get(`/hls/${slug}/${rendition}`, 'test-player', ip);
    if (!res.ok) return { status: res.status, rendition: null, segment: null };
    return { status: res.status, rendition: `/hls/${slug}/${rendition}`, segment: `/hls/${slug}/${firstUri(await res.text())}` };
  };
  return { hls, limits, get, tuneIn };
}

describe('HLS and the listener limit', () => {
  test('a station without a limit takes everyone', async () => {
    const { hls, tuneIn } = setup([station('open01', 0)]);
    for (let i = 0; i < 5; i++) expect((await tuneIn('open01')).status).toBe(200);
    expect(hls.sessionCount('open01')).toBe(5);
  });

  test('a full station starts no new session, and the listeners it has go on', async () => {
    const { hls, limits, get, tuneIn } = setup([station('alpha1', 2), station('bravo2', 0)]);
    const first = await tuneIn('alpha1');
    const second = await tuneIn('alpha1');
    expect([first.status, second.status]).toEqual([200, 200]);

    const third = await get('/hls/alpha1/master.m3u8');
    expect(third.status).toBe(503);
    expect(third.headers.get('retry-after')).toBe('30');
    expect(third.headers.get('access-control-allow-origin')).toBe('*');
    // Skipping the master playlist does not help.
    expect((await get('/hls/alpha1/v_low.m3u8?sid=madeupsession1')).status).toBe(503);
    expect((await get('/hls/alpha1/v_low.m3u8', 'player-without-a-session-id')).status).toBe(503);
    expect(hls.sessionCount('alpha1')).toBe(2);

    // Listeners who are in keep getting playlists, on any rendition, and segments.
    expect((await get(first.rendition as string)).status).toBe(200);
    expect((await get((second.rendition as string).replace('v_low', 'v_high'))).status).toBe(200);
    expect(first.segment).toContain('v_low_1.ts?sid=');
    expect((await get(first.segment as string)).status).toBe(200);
    // Others cannot fetch the segments directly.
    expect((await get('/hls/alpha1/v_low_1.ts', 'another-player')).status).toBe(403);
    expect((await get('/hls/alpha1/v_low_1.ts?sid=madeupsession1')).status).toBe(403);
    // Other stations are not affected.
    expect((await tuneIn('bravo2')).status).toBe(200);

    const refused = limits.annotate({ version: '', startedAt: '', revision: 1, liquidsoapVersion: null, fallbackCopies: [], stations: [
      { stationId: 'alpha1', state: 'running', pid: 1, startedAt: null, restarts: 0, error: null, runningHash: null, desiredHash: null, live: null },
    ] }).stations[0]?.refusedListeners;
    expect(refused).toBe(3);
  });

  test('players that arrive together cannot share the last place', async () => {
    const { hls, get } = setup([station('alpha1', 3)]);
    const masters = await Promise.all(Array.from({ length: 12 }, () => get('/hls/alpha1/master.m3u8').then((res) => res.text())));
    const renditions = masters.map((text) => text.split('\n').find((line) => line.startsWith('v_low')) as string);
    const answers = await Promise.all(renditions.map((rendition) => get(`/hls/alpha1/${rendition}`)));
    expect(answers.filter((res) => res.status === 200).length).toBe(3);
    expect(answers.filter((res) => res.status === 503).length).toBe(9);
    expect(hls.sessionCount('alpha1')).toBe(3);
  });

  test('Icecast listeners of the station take places too', async () => {
    const s = station('alpha1', 10);
    const mount = s.streams.find((x) => x.output === 'icecast')?.mount as string;
    const { tuneIn } = setup([s], new Map([[mount, 9]]));
    expect((await tuneIn('alpha1')).status).toBe(200);
    expect((await tuneIn('alpha1')).status).toBe(503);
  });
});

describe('HLS session ids', () => {
  test('a sid that the server did not issue starts no session of its own', async () => {
    const { hls, get } = setup([station('open01', 0)]);
    for (let i = 0; i < 20; i++) expect((await get(`/hls/open01/v_low.m3u8?sid=forged${String(i).padStart(6, '0')}`)).status).toBe(200);
    // All of them are the one player at this address with this user agent.
    expect(hls.sessionCount('open01')).toBe(1);
  });

  test('a sid passed on to a player at another address does not get it in', async () => {
    const { hls, get, tuneIn } = setup([station('alpha1', 1)]);
    const first = await tuneIn('alpha1');
    expect(first.status).toBe(200);
    // The same URLs from elsewhere are a new listener, and the station is full.
    expect((await get(first.rendition as string, 'test-player', '198.51.100.7')).status).toBe(503);
    expect((await get(first.segment as string, 'test-player', '198.51.100.7')).status).toBe(403);
    expect(hls.sessionCount('alpha1')).toBe(1);
  });

  test('a sid is bound to the IPv6 /64, not the whole address', async () => {
    const { hls, get, tuneIn } = setup([station('alpha1', 1)]);
    const first = await tuneIn('alpha1', '2001:db8:1:2::10');
    expect(first.status).toBe(200);
    expect((await get(first.rendition as string, 'test-player', '2001:db8:1:2:aaaa::99')).status).toBe(200);
    expect((await get(first.segment as string, 'test-player', '2001:db8:1:2:aaaa::99')).status).toBe(200);
    expect(hls.sessionCount('alpha1')).toBe(1);
  });

  test('one address cannot take every place of a station', async () => {
    const { hls, get } = setup([station('open01', 0)]);
    for (let i = 0; i < MAX_SESSIONS_PER_ADDRESS + 5; i++) {
      const master = await get('/hls/open01/master.m3u8');
      const rendition = (await master.text()).split('\n').find((line) => line.startsWith('v_low')) as string;
      await get(`/hls/open01/${rendition}`);
    }
    expect(hls.sessionCount('open01')).toBe(MAX_SESSIONS_PER_ADDRESS);
    // Another address still gets in.
    const master = await get('/hls/open01/master.m3u8', 'test-player', '203.0.113.5');
    const rendition = (await master.text()).split('\n').find((line) => line.startsWith('v_low')) as string;
    expect((await get(`/hls/open01/${rendition}`, 'test-player', '203.0.113.5')).status).toBe(200);
  });

  test('long user agents and referrers are cut', async () => {
    const { hls, get } = setup([station('open01', 0)]);
    await get('/hls/open01/v_low.m3u8', 'x'.repeat(5000));
    const listener = hls.report().stations.open01?.low?.[0];
    expect(listener?.userAgent.length).toBe(512);
  });

  test('address groups', () => {
    expect(addressGroup('192.0.2.10')).toBe('192.0.2.10');
    expect(addressGroup('::ffff:192.0.2.10')).toBe('192.0.2.10');
    expect(addressGroup('2001:db8:1:2::10')).toBe('2001:db8:1:2::/64');
    expect(addressGroup('2001:0db8:0001:0002:aaaa:0:0:99')).toBe('2001:db8:1:2::/64');
    expect(addressGroup('::1')).toBe('0:0:0:0::/64');
  });
});
