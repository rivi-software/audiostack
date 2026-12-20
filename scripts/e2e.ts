// End-to-end test of the whole stack: controller, engine, Liquidsoap, Icecast-KH.
//
// Runs against the development stack on macOS (Apple `container`):
//   scripts/dev-up.sh --fresh && bun scripts/e2e.ts
//
// It plays the part of an operator (API calls with a login cookie), a studio
// (an ffmpeg container sending SRT), listeners (HTTP clients on Icecast and
// HLS), PostHog and an alert webhook (a local HTTP server that records what it
// receives).
import { mkdirSync, readFileSync } from 'node:fs';
import type {
  CurrentListener,
  EventRecord,
  ListenerSummary,
  LiveSnapshot,
  SaveStationResponse,
  Settings,
  Station,
  StationInput,
  SystemInfo,
} from '../packages/shared/src/index.ts';
import { newInput, newStream } from '../packages/shared/src/index.ts';

const root = new URL('..', import.meta.url).pathname;

function sh(cmd: string[]): string {
  const result = Bun.spawnSync(cmd, { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  return result.stdout.toString().trim();
}

const ip = (name: string) => sh(['scripts/cip.sh', name]);
const SERVER = `http://${ip('as-server')}:3000`;
const ICECAST = `http://${ip('as-icecast')}:8000`;
const ENGINE_HOST = ip('as-engine');
const HLS = `http://${ENGINE_HOST}:8080`;
// Containers reach this machine through the gateway of their network.
const HOST_FROM_CONTAINERS = ip('as-server').replace(/\.\d+$/, '.1');
const MOCK_PORT = 4010;

let passed = 0;
const failures: string[] = [];

function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed += 1;
    console.log(`  ok    ${label}`);
  } else {
    failures.push(label);
    console.log(`  FAIL  ${label}${detail ? ` -- ${detail}` : ''}`);
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

async function waitFor<T>(label: string, probe: () => Promise<T | null | undefined | false>, timeoutMs = 30_000): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await probe();
      if (value) return value;
    } catch {
      // Not there yet.
    }
    if (Date.now() > deadline) {
      check(label, false, `not reached within ${timeoutMs / 1000}s`);
      return null;
    }
    await Bun.sleep(500);
  }
}

// --- API client with a cookie jar ------------------------------------------

let cookie = '';

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: any; res: Response }> {
  const isForm = body instanceof FormData;
  const res = await fetch(`${SERVER}${path}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0] ?? '';
  const text = await res.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    // Plain text answer.
  }
  return { status: res.status, data, res };
}

const snapshot = async () => (await api('GET', '/api/status')).data as LiveSnapshot;
const events = async () => (await api('GET', '/api/events?limit=500')).data as EventRecord[];

// --- Stand-ins for PostHog and the alert webhook -----------------------------

// Every station has its own PostHog project: the key says which one an event was sent to.
const POSTHOG_KEYS = ['phc_e2e_test', 'phc_e2e_second'];
const posthogEvents: { api_key: string; event: string; distinct_id: string; properties: Record<string, any> }[] = [];
const webhookCalls: { level: string; type: string; text: string }[] = [];
const mock = Bun.serve({
  port: MOCK_PORT,
  hostname: '0.0.0.0',
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const body = (await req.json().catch(() => ({}))) as any;
    if (path === '/batch/') {
      if (!POSTHOG_KEYS.includes(body.api_key)) return new Response('bad key', { status: 401 });
      posthogEvents.push(...(body.batch ?? []).map((event: any) => ({ ...event, api_key: body.api_key })));
    } else if (path === '/webhook') {
      webhookCalls.push(body);
    }
    return Response.json({ status: 1 });
  },
});

// --- Studio and listeners ---------------------------------------------------

/**
 * A studio encoder: ffmpeg sending a tone over SRT. Like AudioStack Link it
 * reconnects by itself, which plain ffmpeg does not do.
 */
function startSender(name: string, port: number, passphrase: string, filter = 'volume=0.5'): void {
  sh(['container', 'rm', '-f', name]);
  const ffmpeg =
    `ffmpeg -hide_banner -loglevel error -re -f lavfi ` +
    `-i "sine=frequency=440:sample_rate=48000,${filter},aformat=channel_layouts=stereo" ` +
    `-c:a libopus -b:a 192k -f mpegts ` +
    `"srt://${ENGINE_HOST}:${port}?mode=caller&passphrase=${passphrase}&pbkeylen=16&latency=300000&connect_timeout=3000"`;
  Bun.spawnSync(['container', 'run', '-d', '--name', name, '--entrypoint', '/bin/sh', 'as-liqdev:dev', '-c', `while :; do ${ffmpeg}; sleep 1; done`], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
}

const stopSender = (name: string) => sh(['container', 'rm', '-f', name]);

/** An Icecast listener: reads the stream and counts the bytes. */
function listen(url: string, userAgent: string): { bytes: () => number; stop: () => void; closed: () => boolean; info: () => string } {
  const controller = new AbortController();
  let bytes = 0;
  let closed = false;
  let info = 'connecting';
  void (async () => {
    // Like a real player, try again when the connection cannot be made: this
    // test talks to Icecast directly, without the proxy that normally retries.
    for (let attempt = 1; attempt <= 4 && bytes === 0 && !controller.signal.aborted; attempt++) {
      try {
        const res = await fetch(url, { headers: { 'User-Agent': userAgent }, signal: controller.signal });
        info = `HTTP ${res.status} ${res.headers.get('content-type')}`;
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) bytes += chunk.length;
        info += ' (stream ended)';
      } catch (err) {
        info += ` (attempt ${attempt}: ${String(err).slice(0, 60)})`;
        if (bytes === 0) await Bun.sleep(1500);
      }
    }
    closed = true;
  })();
  return { bytes: () => bytes, stop: () => controller.abort(), closed: () => closed, info: () => info };
}

/** An HLS listener: loads the master playlist once, then polls one rendition. */
function listenHls(masterUrl: string, userAgent: string): { stop: () => void; segments: () => number; error: () => string } {
  let running = true;
  let segments = 0;
  let error = '';
  void (async () => {
    try {
      const master = await (await fetch(masterUrl, { headers: { 'User-Agent': userAgent } })).text();
      const variant = master.split('\n').find((l) => l.trim() && !l.startsWith('#'));
      if (!variant) throw new Error('master playlist lists no rendition');
      const variantUrl = new URL(variant.trim(), masterUrl).toString();
      const seen = new Set<string>();
      while (running) {
        const playlist = await (await fetch(variantUrl, { headers: { 'User-Agent': userAgent } })).text();
        for (const line of playlist.split('\n')) {
          if (!line.trim() || line.startsWith('#') || seen.has(line)) continue;
          seen.add(line);
          const res = await fetch(new URL(line.trim(), variantUrl), { headers: { 'User-Agent': userAgent } });
          if (res.ok && (await res.arrayBuffer()).byteLength > 1000) segments += 1;
        }
        await Bun.sleep(2000);
      }
    } catch (err) {
      error = String(err);
    }
  })();
  return { stop: () => (running = false), segments: () => segments, error: () => error };
}

/** One attempt to tune in to an Icecast mount: what the server answers, without staying connected. */
async function tuneIn(url: string): Promise<{ status: number; statusText: string }> {
  const controller = new AbortController();
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'e2e-late-listener/1.0' }, signal: controller.signal });
    return { status: res.status, statusText: res.statusText };
  } catch {
    return { status: 0, statusText: 'no answer' };
  } finally {
    controller.abort();
  }
}

// ---------------------------------------------------------------------------

try {
  section('Login and first-run setup');
  check('fresh install asks for setup', (await api('GET', '/api/session')).data.setupRequired === true);
  check('API needs a login', (await api('GET', '/api/stations')).status === 401);
  // dev-up.sh sets no SETUP_CODE, so the controller made one in its data folder.
  const setupCode = readFileSync(`${root}.dev/server-data/setup-code`, 'utf8').trim();
  check('setup asks for the generated setup code', (await api('GET', '/api/session')).data.setupCodeRequired === true);
  check('setup without the code is refused', (await api('POST', '/api/setup', { username: 'admin', password: 'correct-horse-battery' })).status === 403);
  check('weak password is refused', (await api('POST', '/api/setup', { setupCode, username: 'admin', password: 'short' })).status === 400);
  const setup = await api('POST', '/api/setup', { setupCode, username: 'admin', password: 'correct-horse-battery' });
  check('admin account created and logged in', setup.status === 200 && setup.data.user?.username === 'admin' && cookie !== '');
  check('setup cannot be repeated', (await api('POST', '/api/setup', { setupCode, username: 'evil', password: 'correct-horse-battery' })).status === 409);
  const savedCookie = cookie;
  cookie = '';
  check('wrong password is refused', (await api('POST', '/api/login', { username: 'admin', password: 'wrong-password-1' })).status === 401);
  check('login works', (await api('POST', '/api/login', { username: 'admin', password: 'correct-horse-battery' })).status === 200);
  check('cross-site POST is refused', (await api('POST', '/api/stations', { name: 'x' }, { Origin: 'https://evil.example' })).status === 403);
  check('session cookie is HttpOnly and SameSite=Strict', /HttpOnly/i.test(setup.res.headers.get('set-cookie') ?? '') && /SameSite=Strict/i.test(setup.res.headers.get('set-cookie') ?? ''));
  void savedCookie;

  section('Settings and webhook test');
  const settings = (await api('GET', '/api/settings')).data as Settings;
  settings.analytics = { pollIntervalSec: 5, retentionDays: 30, minSessionSec: 3 };
  settings.alerts.webhookUrl = `http://${HOST_FROM_CONTAINERS}:${MOCK_PORT}/webhook`;
  check('settings saved', (await api('PUT', '/api/settings', settings)).status === 200);
  check('webhook test arrives', (await api('POST', '/api/settings/webhook/test', {})).data.ok === true && webhookCalls.some((c) => c.type === 'test'));

  section('Create a station');
  const created = await api('POST', '/api/stations', { name: 'E2E FM' });
  let station = created.data as Station;
  check('station created with defaults', created.status === 201 && station.slug === 'e2e-fm' && station.inputs.length === 1 && station.streams.length === 5);
  check('first free SRT port assigned', station.inputs[0]?.port === 9000);
  await waitFor('station process is running', async () => (await snapshot()).stations[station.id]?.state === 'running');
  let live = (await snapshot()).stations[station.id]?.live;
  check('nothing on air yet, and no emergency file', live?.active === 'none' && live.fallbackFile === false);
  check('Icecast mounts connected', live?.icecast.length === 2 && live.icecast.every((o) => o.connected));
  let system = (await api('GET', '/api/system')).data as SystemInfo;
  check('system reports engine, Liquidsoap and Icecast-KH', system.engine.ok && system.engine.liquidsoapVersion === '2.4.7' && /kh/i.test(system.icecast.version ?? ''), JSON.stringify(system.icecast));

  section('Validation');
  const draft = (): StationInput => {
    const { fallback, metadataToken, createdAt, updatedAt, ...input } = structuredClone(station);
    return input;
  };
  let bad = draft();
  bad.streams[1]!.mount = bad.streams[0]!.mount;
  let res = await api('PUT', `/api/stations/${station.id}`, bad);
  check('duplicate mount is refused with a field error', res.status === 400 && 'streams.1.mount' in (res.data.fields ?? {}), JSON.stringify(res.data));
  bad = draft();
  bad.inputs[0]!.port = 12345;
  res = await api('PUT', `/api/stations/${station.id}`, bad);
  check('port outside the SRT range is refused', res.status === 400 && 'inputs.0.port' in (res.data.fields ?? {}));
  bad = draft();
  bad.streams[0]!.codec = 'opus';
  bad.streams[0]!.output = 'hls';
  res = await api('PUT', `/api/stations/${station.id}`, bad);
  check('codec that HLS cannot carry is refused', res.status === 400);
  bad = draft();
  bad.name = 'Evil #{exit(1)} "quoted"';
  res = await api('PUT', `/api/stations/${station.id}`, bad);
  check('a name with Liquidsoap syntax in it is harmless', res.status === 200 && (res.data as SaveStationResponse).apply?.action === 'restarted', JSON.stringify(res.data.apply));

  section('Edit: structural change restarts, silence settings apply live');
  let edit = draft();
  edit.name = 'E2E FM';
  edit.inputs.push(newInput('Backup studio', 9001));
  edit.streams.push(newStream({ output: 'icecast', codec: 'opus', bitrate: 96 }, station.slug));
  edit.streams.push(newStream({ output: 'icecast', codec: 'flac' }, station.slug));
  res = await api('PUT', `/api/stations/${station.id}`, edit);
  station = (res.data as SaveStationResponse).station;
  check('adding an input and streams restarts the station', res.status === 200 && res.data.apply?.action === 'restarted', JSON.stringify(res.data.apply));
  const pidBefore = (await snapshot()).stations[station.id]?.pid;
  edit = draft();
  edit.silence = { enabled: true, thresholdDb: -45, maxSilenceSec: 5, minAudioSec: 2 };
  res = await api('PUT', `/api/stations/${station.id}`, edit);
  station = (res.data as SaveStationResponse).station;
  check('silence settings apply without a restart', res.data.apply?.action === 'unchanged' && (await snapshot()).stations[station.id]?.pid === pidBefore);

  section('PostHog is set per station');
  const posthogHost = `http://${HOST_FROM_CONTAINERS}:${MOCK_PORT}`;
  check('a new station starts with PostHog off', station.posthog.enabled === false && system.posthog[station.id]?.enabled === false, JSON.stringify(system.posthog));
  bad = draft();
  bad.posthog = { ...bad.posthog, enabled: true, host: posthogHost, apiKey: '' };
  res = await api('PUT', `/api/stations/${station.id}`, bad);
  check('PostHog without a key is refused with a field error', res.status === 400 && 'posthog.apiKey' in (res.data.fields ?? {}), JSON.stringify(res.data));
  edit = draft();
  edit.posthog = { ...edit.posthog, enabled: true, host: posthogHost, apiKey: POSTHOG_KEYS[0]!, sendIp: true, snapshotIntervalMin: 1 };
  res = await api('PUT', `/api/stations/${station.id}`, edit);
  station = (res.data as SaveStationResponse).station;
  check('PostHog settings apply without a restart', res.status === 200 && station.posthog.enabled && res.data.apply?.action === 'unchanged' && (await snapshot()).stations[station.id]?.pid === pidBefore, JSON.stringify(res.data.apply));
  const phTest = await api('POST', `/api/stations/${station.id}/posthog/test`, {});
  check('PostHog test event accepted', phTest.data.ok === true, JSON.stringify(phTest.data));
  check('PostHog test event arrived, and names the station', posthogEvents.some((e) => e.event === 'audiostack_test' && e.properties.station_slug === 'e2e-fm'));
  check('PostHog test reports a wrong key', (await api('POST', `/api/stations/${station.id}/posthog/test`, { posthog: { apiKey: 'phc_wrong' } })).data.ok === false);

  section('Emergency file');
  mkdirSync(`${root}.dev/e2e`, { recursive: true });
  sh(['container', 'run', '--rm', '--entrypoint', 'ffmpeg', '-v', `${root}.dev:/work`, 'as-liqdev:dev', '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100:duration=12', '-c:a', 'libmp3lame', '-b:a', '128k', '/work/e2e/emergency.mp3']);
  const notAudio = new FormData();
  notAudio.append('file', new File(['this is not audio'], 'notes.txt'));
  check('a file without audio is refused', (await api('POST', `/api/stations/${station.id}/fallback`, notAudio)).status === 400);
  const upload = new FormData();
  upload.append('file', new File([await Bun.file(`${root}.dev/e2e/emergency.mp3`).arrayBuffer()], 'emergency.mp3'));
  res = await api('POST', `/api/stations/${station.id}/fallback`, upload);
  station = res.data as Station;
  check('MP3 upload stored and measured', res.status === 200 && Math.abs((station.fallback?.durationSec ?? 0) - 12) < 0.5, JSON.stringify(res.data));
  await waitFor('station plays the emergency file without a restart', async () => {
    const s = (await snapshot()).stations[station.id];
    return s?.live?.active === 'fallback' && s.live.fallbackFile && s.pid === pidBefore;
  });
  const preview = await fetch(`${SERVER}/api/stations/${station.id}/fallback/audio`, { headers: { Cookie: cookie, Range: 'bytes=0-3' } });
  check('preview serves FLAC with range support', preview.status === 206 && (await preview.text()) === 'fLaC');
  await waitFor('Icecast config refers to an emergency copy per MP3/AAC mount', async () => {
    const xml = await Bun.file(`${root}.dev/iceconfig/icecast.xml`).text();
    return (xml.match(/<fallback>/g) ?? []).length === 2;
  }, 60_000);

  section('Studio connects over SRT');
  const main = station.inputs[0]!;
  startSender('as-e2e-studio', main.port, main.passphrase);
  await waitFor('studio is on air', async () => (await snapshot()).stations[station.id]?.live?.active === main.id, 30_000);
  live = (await snapshot()).stations[station.id]?.live;
  const inputLive = live?.inputs.find((i) => i.id === main.id);
  check('input reports connection, level and SRT stats', inputLive?.connected === true && (inputLive.rms?.[0] ?? -100) > -40 && inputLive.srt?.latencyMs === 300, JSON.stringify(inputLive));
  check('program meter shows audio', (live?.program.rms?.[0] ?? -100) > -40);
  let log = await events();
  check('events: input connected and on air', log.some((e) => e.type === 'input_connected') && log.some((e) => e.type === 'on_air'));

  section('Listeners');
  const mp3 = station.streams.find((s) => s.output === 'icecast' && s.codec === 'mp3')!;
  const aac = station.streams.find((s) => s.output === 'icecast' && s.codec === 'aac')!;
  const l1 = listen(`${ICECAST}${mp3.mount}`, 'VLC/3.0.20 LibVLC/3.0.20');
  const l2 = listen(`${ICECAST}${aac.mount}`, 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/131.0 Safari/537.36');
  const l3 = listenHls(`${HLS}/hls/${station.slug}/master.m3u8`, 'AppleCoreMedia/1.0.0 (iPhone; U; CPU OS 18_1 like Mac OS X)');
  const current = await waitFor('three listeners are tracked', async () => {
    const list = (await api('GET', '/api/listeners/current')).data as CurrentListener[];
    return list.length === 3 ? list : null;
  }, 40_000);
  check('listeners are recognised by player', ['VLC', 'Chrome', 'Apple device'].every((c) => current?.some((l) => l.client === c)), JSON.stringify(current?.map((l) => l.client)));
  check('HLS listener is counted on an HLS rendition', current?.some((l) => l.protocol === 'hls') === true);
  check('Icecast audio flows to listeners', l1.bytes() > 50_000 && l2.bytes() > 20_000, `${l1.bytes()} ${l1.info()} / ${l2.bytes()} ${l2.info()}`);
  check('HLS segments download', l3.segments() >= 1, l3.error());
  check('live snapshot counts listeners', (await snapshot()).listeners[station.id]?.total === 3);
  await waitFor('PostHog receives session starts', async () => posthogEvents.filter((e) => e.event === 'listener_session_started').length >= 3, 30_000);
  const started = posthogEvents.find((e) => e.event === 'listener_session_started' && e.properties.player === 'VLC');
  check(
    'PostHog event carries station, stream, codec, player and IP, and is anonymous',
    started?.properties.station_slug === 'e2e-fm' && started.properties.codec === 'mp3' && started.properties.protocol === 'icecast' &&
      started.properties.bitrate_kbps === 192 && started.properties.$process_person_profile === false && typeof started.properties.$ip === 'string' &&
      /^[0-9a-f]{32}$/.test(started.distinct_id),
    JSON.stringify(started),
  );

  section('Station restart keeps Icecast listeners connected');
  const before = l1.bytes();
  res = await api('POST', `/api/stations/${station.id}/restart`);
  check('restart accepted', res.status === 200, JSON.stringify(res.data));
  await Bun.sleep(3000);
  check('MP3 listener stayed connected and kept receiving audio', !l1.closed() && l1.bytes() > before + 30_000, `closed=${l1.closed()} +${l1.bytes() - before} bytes`);
  check('AAC listener stayed connected', !l2.closed(), l2.info());
  await waitFor('studio is back on air after the restart', async () => (await snapshot()).stations[station.id]?.live?.active === main.id, 30_000);

  section('Listener limit');
  // Three listeners are connected: MP3 and AAC on Icecast, one on HLS.
  const pidBeforeLimit = (await snapshot()).stations[station.id]?.pid;
  bad = draft();
  bad.maxListeners = -5;
  res = await api('PUT', `/api/stations/${station.id}`, bad);
  check('a negative limit is refused with a field error', res.status === 400 && 'maxListeners' in (res.data.fields ?? {}), JSON.stringify(res.data));
  edit = draft();
  edit.maxListeners = 4;
  res = await api('PUT', `/api/stations/${station.id}`, edit);
  station = (res.data as SaveStationResponse).station;
  check('a listener limit is saved without a restart', res.status === 200 && station.maxListeners === 4 && res.data.apply?.action === 'unchanged' && (await snapshot()).stations[station.id]?.pid === pidBeforeLimit, JSON.stringify(res.data.apply));
  const opus = station.streams.find((s) => s.output === 'icecast' && s.codec === 'opus')!;
  const flac = station.streams.find((s) => s.output === 'icecast' && s.codec === 'flac')!;
  const hlsStream = station.streams.find((s) => s.output === 'hls')!;
  const l4 = listen(`${ICECAST}${opus.mount}`, 'Lavf/61.7.100');
  await waitFor('the fourth listener gets the last place', async () => l4.bytes() > 5000, 20_000);
  // Icecast needs a few seconds to load its new configuration. From then on it asks the engine.
  await waitFor('a full station turns an Icecast listener away with "403 Station is full"', async () => {
    const answer = await tuneIn(`${ICECAST}${mp3.mount}`);
    return answer.status === 403 && answer.statusText === 'Station is full';
  }, 30_000);
  const others = await Promise.all([aac, opus, flac].map((s) => tuneIn(`${ICECAST}${s.mount}`)));
  check('on every mount of the station', others.every((answer) => answer.status === 403), JSON.stringify(others));
  const fullMaster = await fetch(`${HLS}/hls/${station.slug}/master.m3u8`);
  check('and an HLS player with 503', fullMaster.status === 503 && fullMaster.headers.get('retry-after') === '30', `HTTP ${fullMaster.status}`);
  const fullRendition = await fetch(`${HLS}/hls/${station.slug}/v_${hlsStream.id}.m3u8?sid=e2enewsession01`);
  check('also when the player skips the master playlist', fullRendition.status === 503, `HTTP ${fullRendition.status}`);
  const heard = { mp3: l1.bytes(), opus: l4.bytes(), hls: l3.segments() };
  await waitFor('listeners who are in keep listening, on Icecast and on HLS', async () => l1.bytes() > heard.mp3 + 30_000 && l4.bytes() > heard.opus + 5000 && l3.segments() > heard.hls && !l2.closed(), 30_000);
  await waitFor('the full station is reported as an event', async () => (await events()).some((e) => e.type === 'listener_limit' && e.level === 'warning' && e.stationId === station.id), 10_000);
  await waitFor('and to the alert webhook', async () => webhookCalls.some((c) => c.type === 'listener_limit'), 10_000);
  check('the engine counts the listeners it turned away', ((await snapshot()).stations[station.id]?.refusedListeners ?? 0) >= 6, String((await snapshot()).stations[station.id]?.refusedListeners));
  await waitFor('the dashboard counts four listeners', async () => (await snapshot()).listeners[station.id]?.total === 4, 20_000);

  edit = draft();
  edit.maxListeners = 5;
  const xmlBefore = await Bun.file(`${root}.dev/iceconfig/icecast.xml`).text();
  res = await api('PUT', `/api/stations/${station.id}`, edit);
  station = (res.data as SaveStationResponse).station;
  check('raising the limit needs no restart and no Icecast reload', res.data.apply?.action === 'unchanged' && (await Bun.file(`${root}.dev/iceconfig/icecast.xml`).text()) === xmlBefore);
  const l5 = listen(`${ICECAST}${mp3.mount}`, 'e2e-fifth-listener/1.0');
  await waitFor('the next listener gets in at once', async () => l5.bytes() > 20_000, 10_000);
  check('and the station is full again', (await tuneIn(`${ICECAST}${aac.mount}`)).status === 403);
  const beforeLimitRestart = l1.bytes();
  res = await api('POST', `/api/stations/${station.id}/restart`);
  await Bun.sleep(3000);
  check(
    'a restart keeps the Icecast listeners of a station with a limit',
    res.status === 200 && !l1.closed() && !l2.closed() && !l5.closed() && l1.bytes() > beforeLimitRestart + 30_000,
    `HTTP ${res.status} closed=${l1.closed()},${l2.closed()},${l5.closed()} +${l1.bytes() - beforeLimitRestart} bytes`,
  );
  await waitFor('studio is back on air after that restart', async () => (await snapshot()).stations[station.id]?.live?.active === main.id, 30_000);
  l4.stop();
  l5.stop();
  await waitFor('a place that comes free is given to the next listener', async () => (await tuneIn(`${ICECAST}${aac.mount}`)).status === 200, 10_000);

  edit = draft();
  edit.maxListeners = 0;
  res = await api('PUT', `/api/stations/${station.id}`, edit);
  station = (res.data as SaveStationResponse).station;
  check('the limit can be removed again', res.status === 200 && station.maxListeners === 0 && !(await Bun.file(`${root}.dev/iceconfig/icecast.xml`).text()).includes('<authentication type'));

  section('Failover');
  startSender('as-e2e-studio', main.port, main.passphrase, 'volume=0');
  await waitFor('silence takes the studio off air', async () => {
    const s = (await snapshot()).stations[station.id]?.live;
    return s?.active === 'fallback' && s.inputs.find((i) => i.id === main.id)?.silent === true;
  }, 40_000);
  startSender('as-e2e-studio', main.port, main.passphrase);
  await waitFor('audio brings the studio back', async () => (await snapshot()).stations[station.id]?.live?.active === main.id, 40_000);
  stopSender('as-e2e-studio');
  await waitFor('a lost connection switches to the emergency file', async () => (await snapshot()).stations[station.id]?.live?.active === 'fallback', 20_000);
  log = await events();
  check('events: silence, failover and disconnect are logged', ['input_silent', 'failover', 'input_disconnected', 'input_audio'].every((t) => log.some((e) => e.type === t)), [...new Set(log.map((e) => e.type))].join(','));
  await waitFor('alert webhook received the failover', async () => webhookCalls.some((c) => c.type === 'failover' && /E2E FM/.test(c.text)), 10_000);
  await waitFor('PostHog received operational events', async () => posthogEvents.some((e) => e.event === 'station_event' && e.properties.type === 'failover'), 20_000);

  section('Source control, now playing, logs');
  check('unknown source is refused', (await api('POST', `/api/stations/${station.id}/source`, { source: 'nope' })).status === 400);
  check('forcing the emergency file works', (await api('POST', `/api/stations/${station.id}/source`, { source: 'fallback' })).status === 200);
  await waitFor('status shows forced mode', async () => (await snapshot()).stations[station.id]?.live?.mode === 'forced');
  check('back to automatic', (await api('POST', `/api/stations/${station.id}/source`, { source: 'auto' })).status === 200);
  check('now playing via the dashboard API', (await api('POST', `/api/stations/${station.id}/metadata`, { title: 'Song', artist: 'Band' })).status === 200);
  await waitFor('status shows now playing', async () => (await snapshot()).stations[station.id]?.live?.nowPlaying?.title === 'Song');
  const publicMeta = (token: string) =>
    fetch(`${SERVER}/api/public/stations/${station.slug}/metadata`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ title: 'From playout' }),
    });
  check('public now-playing endpoint needs the station token', (await publicMeta('wrong')).status === 401 && (await publicMeta(station.metadataToken)).status === 200);
  const rotated = (await api('POST', `/api/stations/${station.id}/metadata-token`, {})).data as Station;
  check(
    'a new now-playing token replaces the old one',
    rotated.metadataToken !== station.metadataToken && (await publicMeta(station.metadataToken)).status === 401 && (await publicMeta(rotated.metadataToken)).status === 200,
  );
  station.metadataToken = rotated.metadataToken;
  const logs = (await api('GET', `/api/stations/${station.id}/logs`)).data as { lines: string[] };
  check('station log is available', logs.lines.length > 10);
  const script = (await api('GET', `/api/stations/${station.id}/script`)).data as string;
  check('generated script is available', typeof script === 'string' && script.includes('create_radio'));
  check('generated script hides the passphrases', !script.includes(main.passphrase) && script.includes('<hidden>'));
  const clientConfig = await api('GET', `/api/stations/${station.id}/inputs/${main.id}/client-config`);
  check('client config for AudioStack Link', clientConfig.data.audiostack === 1 && clientConfig.data.port === main.port && clientConfig.data.passphrase === main.passphrase && /attachment/.test(clientConfig.res.headers.get('content-disposition') ?? ''));

  section('Listener sessions end and are summarised');
  l1.stop();
  l2.stop();
  l3.stop();
  await waitFor('PostHog receives session ends with a duration', async () => {
    const ended = posthogEvents.filter((e) => e.event === 'listener_session_ended');
    return ended.length >= 2 && ended.every((e) => e.properties.duration_seconds > 0);
  }, 70_000);
  const summary = (await api('GET', '/api/listeners/summary?range=1h')).data as ListenerSummary;
  check('summary counts sessions, listening time and players', summary.sessions >= 3 && summary.listeningHours >= 0 && summary.topClients.some((c) => c.client === 'VLC'), JSON.stringify(summary));
  const history = (await api('GET', `/api/listeners/history?range=1h&stationId=${station.id}`)).data;
  check('history has one point per minute', history.times.length === 60 && history.stepSec === 60);
  await waitFor('PostHog receives listener snapshots', async () => posthogEvents.some((e) => e.event === 'listeners_snapshot' && e.properties.scope === 'station'), 80_000);

  section('A second station sends to its own PostHog project');
  let second = (await api('POST', '/api/stations', { name: 'Second FM' })).data as Station;
  {
    const { fallback, metadataToken, createdAt, updatedAt, ...input } = second;
    res = await api('PUT', `/api/stations/${second.id}`, { ...input, posthog: { ...input.posthog, enabled: true, host: posthogHost, apiKey: POSTHOG_KEYS[1]! } });
    second = (res.data as SaveStationResponse).station;
  }
  check('it has its own key, and the first station keeps its own', res.status === 200 && second.posthog.apiKey === POSTHOG_KEYS[1] && ((await api('GET', `/api/stations/${station.id}`)).data as Station).posthog.apiKey === POSTHOG_KEYS[0]);
  await waitFor('the second station is running', async () => {
    const s = (await snapshot()).stations[second.id];
    return s?.state === 'running' && s.live?.icecast.every((o) => o.connected);
  });
  const l6 = listen(`${ICECAST}${second.streams.find((s) => s.output === 'icecast' && s.codec === 'mp3')!.mount}`, 'e2e-second-station/1.0');
  await waitFor(
    'its listener is reported to its own project',
    async () => posthogEvents.some((e) => e.api_key === POSTHOG_KEYS[1] && e.event === 'listener_session_started' && e.properties.station_slug === 'second-fm'),
    40_000,
  );
  const strays = posthogEvents.filter((e) => e.api_key !== (e.properties.station_slug === 'second-fm' ? POSTHOG_KEYS[1] : POSTHOG_KEYS[0]));
  check('no event of one station reached the project of the other', strays.length === 0, JSON.stringify(strays.slice(0, 3)));
  system = (await api('GET', '/api/system')).data as SystemInfo;
  check(
    'delivery is reported per station',
    [station.id, second.id].every((id) => system.posthog[id]?.enabled === true && system.posthog[id].lastError === null && system.posthog[id].sent > 0),
    JSON.stringify(system.posthog),
  );
  l6.stop();
  check('second station deleted', (await api('DELETE', `/api/stations/${second.id}`)).status === 200);

  section('Users');
  const user = await api('POST', '/api/users', { username: 'operator', password: 'another-long-password' });
  check('second account created', user.status === 201);
  check('duplicate user name refused', (await api('POST', '/api/users', { username: 'Operator', password: 'another-long-password' })).status === 409);
  const me = (await api('GET', '/api/session')).data.user.id as number;
  check('own account cannot be removed', (await api('DELETE', `/api/users/${me}`)).status === 409);
  check('changing your own password keeps you logged in', (await api('PUT', `/api/users/${me}/password`, { password: 'a-brand-new-password' })).status === 200 && (await api('GET', '/api/users')).status === 200);
  check('other account removed', (await api('DELETE', `/api/users/${user.data.id}`)).status === 200);

  section('Delete the station');
  check('station deleted', (await api('DELETE', `/api/stations/${station.id}`)).status === 200);
  await waitFor('its mounts are gone from Icecast', async () => {
    const res2 = await fetch(`${ICECAST}${mp3.mount}`, { signal: AbortSignal.timeout(3000) }).catch(() => null);
    return res2 !== null && res2.status === 404;
  }, 20_000);
  check('logout ends the session', (await api('POST', '/api/logout')).status === 200 && (await api('GET', '/api/stations')).status === 401);
} catch (err) {
  failures.push(`crashed: ${String(err)}`);
  console.error(err);
} finally {
  stopSender('as-e2e-studio');
  mock.stop(true);
}

console.log(`\n${passed} checks passed, ${failures.length} failed`);
if (failures.length > 0) {
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
process.exit(0);
