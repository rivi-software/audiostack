import { describe, expect, test } from 'bun:test';
import {
  generateIcecastConfig,
  generateStationScript,
  ICECAST_PATHS,
  newStationInput,
  parseStatsListeners,
  StationInputSchema,
  StationSchema,
  stationIcecastListeners,
  type IcecastConfigOptions,
  type Station,
} from '../src/index.ts';

function station(id: string, maxListeners: number): Station {
  const now = '2026-01-01T00:00:00.000Z';
  const input = newStationInput(id, id, 9000);
  input.inputs.forEach((item, i) => {
    item.id = `input${i}aa`;
    item.passphrase = 'fixed-passphrase-123';
  });
  input.streams.forEach((stream, i) => (stream.id = `stream${i}aa`));
  return StationSchema.parse({ ...input, id, slug: id, maxListeners, fallback: null, metadataToken: 't', createdAt: now, updatedAt: now });
}

const options: IcecastConfigOptions = {
  hostname: 'stream.example.com',
  port: 8000,
  sourcePassword: 'source',
  relayPassword: 'relay',
  adminUser: 'admin',
  adminPassword: 'admin-pw',
  maxClients: 5000,
  trustedProxies: [],
  paths: ICECAST_PATHS,
  listenerCheck: { url: 'http://engine:9100/icecast/listener?a=1&b=2', username: 'icecast', password: 'p<w>"d' },
};

/** The <mount> block of one mount in a generated icecast.xml. */
function mountBlock(xml: string, mount: string): string {
  return xml.split('<mount>').find((block) => block.includes(`<mount-name>${mount}</mount-name>`)) ?? '';
}

describe('station listener limit', () => {
  test('is a whole number from 0 up, and 0 for a new station', () => {
    const input = newStationInput('Alpha', 'alpha', 9000);
    expect(input.maxListeners).toBe(0);
    expect(StationInputSchema.safeParse({ ...input, maxListeners: 250 }).success).toBe(true);
    for (const bad of [-1, 2.5, 1_000_001, '100', undefined]) {
      const result = StationInputSchema.safeParse({ ...input, maxListeners: bad });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(['maxListeners']);
    }
  });

  test('does not change the station script, so setting it restarts nothing', () => {
    const script = (s: Station) =>
      generateStationScript(s, { libPath: 'lib.liq', httpPort: 7100, runtimePath: 'runtime.json', hlsDir: 'hls', fallbackPath: 'fallback', icecast: { host: 'icecast', port: 8000, sourcePassword: 'pw' } });
    expect(script(station('alpha1', 500))).toBe(script(station('alpha1', 0)));
  });
});

describe('icecast.xml', () => {
  test('mounts of a station with a limit ask the engine, the others stay as they were', () => {
    const limited = station('alpha1', 100);
    const open = station('bravo2', 0);
    const xml = generateIcecastConfig([limited, open], options);

    for (const mount of ['/alpha1.mp3', '/alpha1.aac']) {
      const block = mountBlock(xml, mount);
      expect(block).toContain('<authentication type="url">');
      expect(block).toContain('<option name="listener_add" value="http://engine:9100/icecast/listener?a=1&amp;b=2"/>');
      expect(block).toContain('<option name="username" value="icecast"/>');
      expect(block).toContain('<option name="password" value="p&lt;w&gt;&quot;d"/>');
      // Both are needed for listeners to get in whenever the engine does not answer.
      expect(block).toContain('<option name="presume_innocent" value="yes"/>');
      expect(block).toContain(`<option name="rejected_mount" value="${mount}"/>`);
    }
    expect(mountBlock(xml, '/bravo2.mp3')).not.toBe('');
    expect(mountBlock(xml, '/bravo2.mp3')).not.toContain('authentication');
    expect(xml.match(/<authentication /g)?.length).toBe(2);

    // The number itself is not in the file: changing it does not make Icecast reload.
    expect(generateIcecastConfig([station('alpha1', 250), open], options)).toBe(xml);
  });

  test('without a limit, and without an engine to ask, nothing is added', () => {
    const { listenerCheck, ...withoutCheck } = options;
    void listenerCheck;
    expect(generateIcecastConfig([station('alpha1', 0)], options)).not.toContain('authentication type');
    expect(generateIcecastConfig([station('alpha1', 100)], withoutCheck)).not.toContain('authentication type');
    expect(generateIcecastConfig([station('alpha1', 0)], options)).toBe(generateIcecastConfig([station('alpha1', 0)], withoutCheck));
  });

  test('the limit of one mount still stands next to it', () => {
    const s = station('alpha1', 100);
    s.streams[0]!.maxListeners = 40;
    const block = mountBlock(generateIcecastConfig([s], options), '/alpha1.mp3');
    expect(block).toContain('<max-listeners>40</max-listeners>');
    expect(block).toContain('<authentication type="url">');
  });
});

// What Icecast-KH kh23 answers on /admin/stats, shortened: two mounts, and an
// emergency copy that is playing to the listeners of a mount whose source is away.
const STATS = `<?xml version="1.0"?>
<icestats>
  <clients>7</clients>
  <listener_connections>12</listener_connections>
  <listeners>5</listeners>
  <server_id>Icecast 2.4.0-kh23</server_id>
  <source mount="/demo-fm.aac">
    <bitrate>128</bitrate>
    <listener_connections>9</listener_connections>
    <listener_peak>4</listener_peak>
    <listeners>0</listeners>
    <max_listeners>-1</max_listeners>
    <server_name>Demo &amp; FM</server_name>
  </source>
  <source mount="/demo-fm.mp3">
    <listener_connections>3</listener_connections>
    <listener_peak>3</listener_peak>
    <listeners>3</listeners>
  </source>
  <source mount="fallback-/fallback/odj5iemjsu-hz13ymthuj-aac-128-48000-2-c6lz3hv8.aac">
    <fallback>file</fallback>
    <listener_peak>2</listener_peak>
    <listeners>2</listeners>
  </source>
  <source mount="/q&amp;a.mp3">
    <listeners>1</listeners>
  </source>
</icestats>
`;

describe('Icecast listener counts', () => {
  test('are read per mount and per emergency copy', () => {
    expect([...parseStatsListeners(STATS)]).toEqual([
      ['/demo-fm.aac', 0],
      ['/demo-fm.mp3', 3],
      ['fallback-/fallback/odj5iemjsu-hz13ymthuj-aac-128-48000-2-c6lz3hv8.aac', 2],
      ['/q&a.mp3', 1],
    ]);
    expect(parseStatsListeners('<icestats><listeners>0</listeners></icestats>').size).toBe(0);
    expect(parseStatsListeners('not xml at all').size).toBe(0);
  });

  test('add up per station', () => {
    const counts = parseStatsListeners(STATS);
    const demo = station('odj5iemjsu', 0);
    demo.streams[0]!.mount = '/demo-fm.mp3';
    demo.streams[1]!.mount = '/demo-fm.aac';
    // Three on the MP3 mount, two hearing the emergency copy of the AAC mount.
    expect(stationIcecastListeners(demo, counts)).toBe(5);
    // A station whose id is the start of another one's does not get its copies.
    expect(stationIcecastListeners({ id: 'odj5iemjs', streams: [] }, counts)).toBe(0);
    expect(stationIcecastListeners(station('other1', 0), counts)).toBe(0);
  });
});
