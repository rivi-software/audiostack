/**
 * Mock controller for dashboard development.
 *
 * Implements the whole /api contract of packages/shared/src/api.ts in memory,
 * with data that moves: levels, listeners, uptime, events. Nothing is stored;
 * every start begins with a fresh install (no user, so the setup page shows).
 *
 *   bun run mock                         # port 3000, like the real controller
 *   MOCK_USER=admin:secret123 bun run mock   # skip setup, start with this account
 *
 * Extras for trying out states (not part of the real API):
 *   POST /api/mock/inputs/:inputId  {"connected":true,"silent":false}
 *   POST /api/mock/health           {"engineOk":true,"icecastOk":true}
 *   A station whose name contains "reject" has its next save rejected by the "engine".
 *   A station whose name contains "offline" is saved while the "engine" is unreachable.
 *   A station whose PostHog key does not start with "phc_" has its events refused by "PostHog".
 *   MOCK_HLS_DIR=/path/to/dir  serves that directory (master.m3u8, variant playlists and
 *   segments) as the HLS stream of every station, to try the HLS player with a real stream.
 *   Without it the mock has no HLS and the player reports that.
 */
import { mockStartUpdate, mockUpdateStatus } from './updates.ts';
import {
  DEFAULT_SETTINGS,
  FALLBACK_SOURCE,
  NO_SOURCE,
  SettingsSchema,
  StationInputSchema,
  generateStationScript,
  newId,
  newStationInput,
  slugify,
  loggerConfigured,
  radioToolsActive,
  loggerObjectKey,
  type ApiError,
  type ClientConfig,
  type CurrentListener,
  type EventLevel,
  type EventRecord,
  type HistoryRange,
  type InputStatus,
  type ListenerHistory,
  type ListenerSummary,
  type LiveSnapshot,
  type PostHogStatus,
  type SaveStationResponse,
  type SessionInfo,
  type Settings,
  type Station,
  type StationRuntime,
  type StereoLevel,
  type SystemInfo,
  type User,
} from '@audiostack/shared';

const PORT = Number(process.env.PORT ?? 3000);
const SRT_PORTS = { min: 9000, max: 9019 };
const COOKIE = 'audiostack_session';
const started = Date.now();

// --------------------------------------------------------------------------- state

interface Account extends User {
  password: string;
}
const users: Account[] = [];
const sessions = new Map<string, number>();
let nextUserId = 1;
let settings: Settings = { ...DEFAULT_SETTINGS, srtHost: 'stream.example.com' };
let health = { engineOk: true, icecastOk: true };

const stations: Station[] = [];
const forced = new Map<string, string>();
const processStart = new Map<string, number>();
const startingUntil = new Map<string, number>();
const rejected = new Map<string, string>();
const restarts = new Map<string, number>();
const nowPlaying = new Map<string, { title: string; artist: string }>();
const inputSim = new Map<string, { connected: boolean; silent: boolean; since: number }>();
const uploads = new Map<string, { bytes: Uint8Array; type: string }>();
const events: EventRecord[] = [];
let nextEventId = 1;

function addEvent(stationId: string | null, level: EventLevel, type: string, message: string, at = Date.now()): void {
  events.unshift({ id: nextEventId++, time: new Date(at).toISOString(), stationId, level, type, message });
  if (events.length > 2000) events.length = 2000;
}

const POSTHOG_REFUSED = 'PostHog answered HTTP 401: invalid API key';

function posthogStatus(station: Station): PostHogStatus {
  const { enabled, host, apiKey } = station.posthog;
  if (!enabled || !host || !apiKey) return { enabled: false, lastError: null, lastSuccessAt: null, queued: 0, sent: 0 };
  if (!apiKey.startsWith('phc_')) return { enabled: true, lastError: POSTHOG_REFUSED, lastSuccessAt: null, queued: 14, sent: 0 };
  const minutes = Math.floor((Date.now() - started) / 60_000);
  return { enabled: true, lastError: null, lastSuccessAt: new Date(Date.now() - 4000).toISOString(), queued: 0, sent: 1280 + minutes * 6 };
}

function makeStation(name: string, slug: string, firstPort: number, ageDays: number): Station {
  const now = new Date(Date.now() - ageDays * 86_400_000).toISOString();
  return { ...newStationInput(name, slug, firstPort), fallback: null, metadataToken: newId(24), createdAt: now, updatedAt: now };
}

function seed(): void {
  const noord = makeStation('Radio Noord', 'noord', 9000, 40);
  noord.description = 'Regional news and music';
  noord.genre = 'Pop';
  noord.website = 'https://radionoord.example';
  noord.inputs.push({ ...noord.inputs[0]!, id: newId(), name: 'Backup encoder', port: 9001, passphrase: 'Zk3mPq8RtVw2YbNc5HdJf7LgXs4Ae9Uu' });
  noord.fallback = { name: 'noord-noodband.mp3', size: 48_211_004, durationSec: 1864, uploadedAt: new Date(Date.now() - 12 * 86_400_000).toISOString(), version: 'a1b2c3d4' };

  const jazz = makeStation('Jazz FM', 'jazz', 9002, 12);
  jazz.genre = 'Jazz';
  jazz.maxListeners = 250;
  jazz.fallback = { name: 'jazz-emergency-loop.flac', size: 121_660_112, durationSec: 2710, uploadedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), version: 'e5f6a7b8' };
  // One station sends to PostHog, the other does not: PostHog is set per station.
  noord.posthog = { ...noord.posthog, enabled: true, apiKey: 'phc_mockRadioNoord7Qm2Xv9LkT4' };
  // Radio Noord keeps an hourly logger on R2.
  noord.logger = {
    enabled: true,
    format: 'mp3',
    bitrate: 128,
    storage: {
      endpoint: 'https://0123456789abcdef.r2.cloudflarestorage.com',
      region: 'auto',
      bucket: 'noord-logger',
      accessKeyId: 'mockR2AccessKeyId0001',
      secretAccessKey: 'mockR2SecretAccessKey0000000000000000001',
      prefix: 'archive/',
      virtualHostedStyle: false,
    },
  };

  // ... and adds the recordings of its shows to RadioTools.
  noord.radiotools = {
    enabled: true,
    url: 'https://app.radiotools.example',
    stationId: '5f0c2a9e-7b1d-4c3a-9e2f-1a2b3c4d5e6f',
    token: 'rtm_mockRadioToolsToken000000000000000000001',
  };

  stations.push(noord, jazz);
  for (const input of noord.inputs) inputSim.set(input.id, { connected: true, silent: false, since: Date.now() - 6 * 3600_000 });
  for (const input of jazz.inputs) inputSim.set(input.id, { connected: false, silent: false, since: Date.now() });
  nowPlaying.set(noord.id, { title: 'Morning Drive', artist: 'Radio Noord' });
  for (const station of stations) processStart.set(station.id, Date.now() - 5 * 86_400_000);

  const hour = 3600_000;
  const studio = noord.inputs[0]!.name;
  addEvent(noord.id, 'info', 'config_applied', 'Configuration applied, station restarted.', Date.now() - 5 * 24 * hour);
  addEvent(noord.id, 'info', 'input_connected', `${studio} connected from 203.0.113.24.`, Date.now() - 30 * hour);
  addEvent(noord.id, 'warning', 'input_silent', `${studio} is silent.`, Date.now() - 27 * hour);
  addEvent(noord.id, 'warning', 'failover', `On air changed from ${studio} to Backup encoder.`, Date.now() - 27 * hour + 15_000);
  addEvent(noord.id, 'info', 'input_audio', `${studio} has audio again.`, Date.now() - 26.5 * hour);
  addEvent(noord.id, 'info', 'recovered', `On air changed from Backup encoder to ${studio}.`, Date.now() - 26.5 * hour + 5000);
  addEvent(null, 'info', 'settings_changed', 'Settings changed by admin.', Date.now() - 20 * hour);
  addEvent(jazz.id, 'info', 'fallback_uploaded', 'Emergency file replaced: jazz-emergency-loop.flac.', Date.now() - 3 * 24 * hour);
  addEvent(jazz.id, 'warning', 'input_disconnected', 'Studio disconnected.', Date.now() - 42 * 60_000);
  addEvent(jazz.id, 'error', 'failover', 'On air changed from Studio to the emergency file.', Date.now() - 42 * 60_000 + 1000);
  addEvent(noord.id, 'warning', 'posthog_failed', 'PostHog delivery failed: timeout. 12 events queued for retry.', Date.now() - 9 * hour);
  addEvent(noord.id, 'info', 'posthog_recovered', 'PostHog delivery works again.', Date.now() - 9 * hour + 120_000);
}
seed();

const preset = process.env.MOCK_USER?.split(':');
if (preset?.[0] && preset[1]) users.push({ id: nextUserId++, username: preset[0], password: preset[1], createdAt: new Date().toISOString() });

// --------------------------------------------------------------------------- simulation

/** Deterministic noise in [0, 1) from a string and a number. */
function noise(key: string, n: number): number {
  let h = 2166136261 ^ n;
  for (let i = 0; i < key.length; i += 1) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  h ^= h >>> 13;
  h = Math.imul(h, 0x5bd1e995);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

function level(key: string, t: number, base: number): { rms: StereoLevel; peak: StereoLevel } {
  const slow = Math.sin(t / 7 + noise(key, 1) * 6) * 3 + Math.sin(t / 2.3 + noise(key, 2) * 6) * 2;
  const left = base + slow + (noise(key, Math.floor(t)) - 0.5) * 5;
  const right = left + (noise(`${key}r`, Math.floor(t)) - 0.5) * 2.5;
  const round = (v: number) => Math.round(Math.min(0, v) * 10) / 10;
  return { rms: [round(left), round(right)], peak: [round(left + 7 + noise(key, Math.floor(t) + 9) * 4), round(right + 7 + noise(`${key}r`, Math.floor(t) + 9) * 4)] };
}

function runtimeOf(station: Station): StationRuntime {
  const now = Date.now();
  const t = now / 1000;
  const error = rejected.get(station.id) ?? null;
  const base: StationRuntime = {
    stationId: station.id,
    state: 'stopped',
    pid: null,
    startedAt: null,
    restarts: restarts.get(station.id) ?? 0,
    error,
    runningHash: null,
    desiredHash: `h${station.updatedAt}`,
    live: null,
  };
  if (loggerConfigured(station.logger)) {
    const hour = new Date(now);
    hour.setMinutes(0, 0, 0);
    base.logger = {
      configured: true,
      recording: station.enabled && station.logger.enabled,
      writeError: '',
      pendingFiles: 0,
      pendingBytes: 0,
      uploadedFiles: 37,
      lastUploadAt: new Date(hour.getTime() + 41_000).toISOString(),
      lastUploadKey: loggerObjectKey(station.logger.storage.prefix, station.slug, new Date(hour.getTime() - 3600_000), station.logger.format),
      lastError: null,
      lastErrorAt: null,
      droppedFiles: 0,
    };
  }
  if (radioToolsActive(station)) {
    base.onDemand = {
      scheduleReadAt: new Date(now - 140_000).toISOString(),
      shows: 3,
      lastError: null,
      lastErrorAt: null,
      attached: 4,
      lastAttachedAt: new Date(now - 47 * 60_000).toISOString(),
      lastAttachedTitle: 'Noord in de Ochtend',
      waiting: station.enabled ? 1 : 0,
      keptFiles: 2,
      keptBytes: 2 * 57_600_000,
      notices: [],
    };
  }
  if (!station.enabled) return base;
  if ((startingUntil.get(station.id) ?? 0) > now) return { ...base, state: 'starting', pid: 4200 };

  const startedAt = processStart.get(station.id) ?? now;
  const inputs: InputStatus[] = station.inputs
    .filter((input) => input.enabled)
    .map((input, index) => {
      const sim = inputSim.get(input.id) ?? { connected: false, silent: false, since: now };
      const levels = sim.connected ? (sim.silent ? { rms: [-78.2, -79.1] as StereoLevel, peak: [-71.4, -72] as StereoLevel } : level(input.id, t, -19)) : { rms: null, peak: null };
      return {
        id: input.id,
        connected: sim.connected,
        silent: sim.connected && sim.silent && station.silence.enabled,
        ready: sim.connected && !(sim.silent && station.silence.enabled) && now - sim.since > 2000,
        bufferSec: sim.connected ? 1 + (noise(input.id, Math.floor(t)) - 0.5) * 0.08 : 0,
        driftPpm: sim.connected ? Math.round((noise(input.id, 3) - 0.5) * 60 + Math.sin(t / 60) * 4) : 0,
        rms: levels.rms,
        peak: levels.peak,
        srt: sim.connected
          ? {
              peer: `203.0.113.${24 + index}:${50000 + index * 311}`,
              rttMs: 11 + noise(input.id, Math.floor(t / 3)) * 6,
              latencyMs: 300,
              receiveBufferMs: 240 + Math.round(noise(input.id, Math.floor(t / 2)) * 60),
              droppedPackets: Math.floor(noise(input.id, 5) * 4),
            }
          : null,
      };
    });

  const wish = forced.get(station.id) ?? '';
  const available = (source: string) => (source === FALLBACK_SOURCE ? station.fallback !== null : inputs.some((i) => i.id === source && i.ready));
  const auto = inputs.find((i) => i.ready)?.id ?? (station.fallback ? FALLBACK_SOURCE : NO_SOURCE);
  const active = wish && available(wish) ? wish : auto;
  const program = active === NO_SOURCE ? { rms: [-100, -100] as StereoLevel, peak: [-100, -100] as StereoLevel } : active === FALLBACK_SOURCE ? level(`${station.id}fb`, t, -17) : (() => {
    const input = inputs.find((i) => i.id === active);
    return { rms: input?.rms ?? null, peak: input?.peak ?? null };
  })();
  const hls = station.streams.filter((s) => s.enabled && s.output === 'hls');

  return {
    ...base,
    state: error ? 'invalid' : 'running',
    pid: 4200 + stations.indexOf(station),
    startedAt: new Date(startedAt).toISOString(),
    runningHash: error ? 'older' : base.desiredHash,
    live: {
      uptimeSec: Math.round((now - startedAt) / 1000),
      ready: active !== NO_SOURCE,
      mode: wish ? 'forced' : 'auto',
      forced: wish,
      active,
      silenceDetection: station.silence.enabled,
      fallbackFile: station.fallback !== null,
      inputs,
      program,
      icecast: station.streams.filter((s) => s.enabled && s.output === 'icecast').map((s) => ({ streamId: s.id, mount: s.mount, connected: health.icecastOk })),
      hls: { enabled: hls.length > 0, lastUpdateAgeSec: hls.length > 0 ? (t % station.hls.segmentDuration) + 0.3 : null, variants: hls.map((s) => `v_${s.id}`) },
      nowPlaying: nowPlaying.get(station.id) ?? null,
    },
  };
}

/** Audience shape over a day: quiet at night, peaks in the morning and late afternoon. */
function dayCurve(at: number): number {
  const hour = (new Date(at).getHours() + new Date(at).getMinutes() / 60) % 24;
  const bump = (center: number, width: number) => Math.exp(-(((hour - center) / width) ** 2));
  return 0.12 + 0.9 * bump(8.5, 2.2) + 0.55 * bump(13, 2.5) + 0.8 * bump(17.5, 2.4);
}

function streamWeight(station: Station, streamId: string): number {
  const stream = station.streams.find((s) => s.id === streamId);
  if (!stream) return 0;
  const byCodec: Record<string, number> = { mp3: 1, aac: 0.7, 'he-aac': 0.3, 'he-aac-v2': 0.15, opus: 0.2, vorbis: 0.05, flac: 0.04 };
  return (byCodec[stream.codec] ?? 0.2) * (stream.output === 'hls' ? 0.6 : 1);
}

/** How many people want to hear a stream, whether or not the station has room for them. */
function demandAt(station: Station, streamId: string, at: number, bucketMs: number): number {
  const stream = station.streams.find((s) => s.id === streamId);
  if (!stream || !stream.enabled || !station.enabled || at < Date.parse(station.createdAt)) return 0;
  const size = 60 + noise(station.id, 7) * 240;
  const wobble = 0.85 + noise(streamId, Math.floor(at / bucketMs)) * 0.3;
  return Math.round(size * dayCurve(at) * streamWeight(station, streamId) * wobble);
}

function listenersAt(station: Station, streamId: string, at: number, bucketMs: number): number {
  const own = demandAt(station, streamId, at, bucketMs);
  if (station.maxListeners <= 0 || own === 0) return own;
  // A station with a listener limit turns away whoever does not fit.
  const demand = station.streams.map((s) => ({ id: s.id, wanted: demandAt(station, s.id, at, bucketMs) }));
  const total = demand.reduce((sum, d) => sum + d.wanted, 0);
  if (total <= station.maxListeners) return own;
  const share = (wanted: number) => Math.floor((wanted * station.maxListeners) / total);
  // Rounding leaves a few places over. The busiest stream gets them, so the station is exactly full.
  const spare = station.maxListeners - demand.reduce((sum, d) => sum + share(d.wanted), 0);
  const busiest = demand.reduce((a, b) => (b.wanted > a.wanted ? b : a)).id;
  return share(own) + (streamId === busiest ? spare : 0);
}

const AGENTS: [string, string][] = [
  ['VLC', 'VLC/3.0.21 LibVLC/3.0.21'],
  ['Chrome', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'],
  ['Safari', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'],
  ['Sonos', 'Linux UPnP/1.0 Sonos/83.1-61240 (ZPS23)'],
  ['TuneIn', 'TuneIn Radio/32.4 (Android 14; Pixel 8)'],
  ['Alexa', 'AlexaMediaPlayer/2.1.5521.0 (Linux;Android 9) ExoPlayerLib/2.8.4'],
  ['Winamp', 'WinampMPEG/5.9'],
  ['Firefox', 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'],
  ['iTunes', 'iTunes/12.13 (Macintosh; OS X 15.1) AppleWebKit/620.1'],
  ['Internet radio', 'FRONTIER-SILICON/Venice 6.5'],
];

function currentListeners(): CurrentListener[] {
  const out: CurrentListener[] = [];
  const now = Date.now();
  for (const station of stations) {
    for (const stream of station.streams) {
      const count = listenersAt(station, stream.id, now, 15_000);
      for (let i = 0; i < count; i += 1) {
        const pick = AGENTS[Math.floor(noise(stream.id, i) * AGENTS.length)] ?? AGENTS[0]!;
        const age = Math.floor(noise(stream.id, i + 1000) ** 2 * 3 * 3600);
        out.push({
          stationId: station.id,
          streamId: stream.id,
          protocol: stream.output,
          codec: stream.codec,
          ip: `${[84, 145, 213, 77, 92][i % 5]}.${Math.floor(noise(stream.id, i + 1) * 255)}.${Math.floor(noise(stream.id, i + 2) * 255)}.${Math.floor(noise(stream.id, i + 3) * 254) + 1}`,
          userAgent: pick[1],
          client: pick[0],
          connectedSec: age + Math.floor(((now - started) / 1000) % 600),
        });
      }
    }
  }
  return out;
}

function snapshot(): LiveSnapshot {
  const now = Date.now();
  const listeners: LiveSnapshot['listeners'] = {};
  const runtimes: LiveSnapshot['stations'] = {};
  for (const station of stations) {
    runtimes[station.id] = runtimeOf(station);
    const streams = station.streams.map((s) => ({ streamId: s.id, listeners: listenersAt(station, s.id, now, 15_000) }));
    listeners[station.id] = { total: streams.reduce((sum, s) => sum + s.listeners, 0), streams };
  }
  return { time: new Date(now).toISOString(), engineOk: health.engineOk, icecastOk: health.icecastOk, stations: health.engineOk ? runtimes : {}, listeners };
}

const RANGE: Record<HistoryRange, { spanMs: number; stepSec: number }> = {
  '1h': { spanMs: 3600_000, stepSec: 60 },
  '24h': { spanMs: 24 * 3600_000, stepSec: 300 },
  '7d': { spanMs: 7 * 24 * 3600_000, stepSec: 3600 },
  '30d': { spanMs: 30 * 24 * 3600_000, stepSec: 4 * 3600 },
};

function history(range: HistoryRange, stationId: string | null): ListenerHistory {
  const { spanMs, stepSec } = RANGE[range];
  const stepMs = stepSec * 1000;
  const end = Math.floor(Date.now() / stepMs) * stepMs;
  const points = Math.round(spanMs / stepMs);
  const at = Array.from({ length: points }, (_, i) => end - (points - 1 - i) * stepMs);
  const series: ListenerHistory['series'] = [];
  for (const station of stations) {
    if (stationId && station.id !== stationId) continue;
    const perStream = station.streams.map((s) => ({ stationId: station.id, streamId: s.id as string | null, values: at.map((time) => listenersAt(station, s.id, time, stepMs)) }));
    series.push({ stationId: station.id, streamId: null, values: at.map((_, i) => perStream.reduce((sum, s) => sum + (s.values[i] ?? 0), 0)) }, ...perStream);
  }
  return { range, stepSec, times: at.map((time) => new Date(time).toISOString()), series };
}

function summary(range: HistoryRange, stationId: string | null): ListenerSummary {
  const data = history(range, stationId);
  const totals = data.series.filter((s) => s.streamId === null);
  const combined = data.times.map((_, i) => totals.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
  const peak = Math.max(0, ...combined);
  const hours = combined.reduce((sum, v) => sum + (v * data.stepSec) / 3600, 0);
  const avgSessionSec = 1380;
  const sessions = Math.round((hours * 3600) / avgSessionSec);
  const shares = [0.24, 0.2, 0.16, 0.12, 0.09, 0.07, 0.05, 0.03, 0.025, 0.015];
  return {
    range,
    sessions,
    uniqueListeners: Math.round(sessions * 0.41),
    listeningHours: Math.round(hours * 10) / 10,
    avgSessionSec,
    peakListeners: peak,
    peakAt: peak > 0 ? (data.times[combined.indexOf(peak)] ?? null) : null,
    topClients: AGENTS.map(([client], i) => ({ client, sessions: Math.round(sessions * (shares[i] ?? 0.01)), hours: Math.round(hours * (shares[i] ?? 0.01) * 10) / 10 })).filter((c) => c.sessions > 0),
    byStream: data.series
      .filter((s) => s.streamId !== null)
      .map((s) => {
        const h = s.values.reduce((sum, v) => sum + (v * data.stepSec) / 3600, 0);
        return { stationId: s.stationId, streamId: s.streamId as string, sessions: Math.round((h * 3600) / avgSessionSec), hours: Math.round(h * 10) / 10 };
      })
      .filter((s) => s.sessions > 0),
  };
}

// --------------------------------------------------------------------------- audio for the preview players

function wavHeader(sampleRate: number, dataBytes: number): Uint8Array {
  const header = new DataView(new ArrayBuffer(44));
  const text = (offset: number, value: string) => [...value].forEach((ch, i) => header.setUint8(offset + i, ch.charCodeAt(0)));
  text(0, 'RIFF');
  header.setUint32(4, Math.min(0xffffffff, dataBytes + 36), true);
  text(8, 'WAVEfmt ');
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  text(36, 'data');
  header.setUint32(40, Math.min(0xffffffff, dataBytes), true);
  return new Uint8Array(header.buffer);
}

/** A soft two-note chime, so a preview is recognisable without being a test tone. */
function tone(sampleRate: number, fromSample: number, samples: number): Uint8Array {
  const out = new DataView(new ArrayBuffer(samples * 2));
  for (let i = 0; i < samples; i += 1) {
    const n = fromSample + i;
    const t = n / sampleRate;
    const beat = t % 2;
    const freq = beat < 1 ? 440 : 554.37;
    const envelope = Math.exp(-(beat % 1) * 3);
    out.setInt16(i * 2, Math.round(Math.sin(2 * Math.PI * freq * t) * envelope * 6000), true);
  }
  return new Uint8Array(out.buffer);
}

function toneFile(seconds: number): Uint8Array {
  const rate = 22050;
  const body = tone(rate, 0, rate * seconds);
  const file = new Uint8Array(44 + body.length);
  file.set(wavHeader(rate, body.length));
  file.set(body, 44);
  return file;
}

function liveTone(signal: AbortSignal): ReadableStream<Uint8Array> {
  const rate = 22050;
  let sent = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(wavHeader(rate, 0xffffffff));
      const push = (samples: number) => {
        controller.enqueue(tone(rate, sent, samples));
        sent += samples;
      };
      push(rate * 2);
      timer = setInterval(() => {
        try {
          push(rate / 2);
        } catch {
          clearInterval(timer);
        }
      }, 500);
      signal.addEventListener('abort', () => {
        clearInterval(timer);
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      });
    },
    cancel() {
      clearInterval(timer);
    },
  });
}

// --------------------------------------------------------------------------- http helpers

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
}
function fail(status: number, error: string, fields?: Record<string, string>): Response {
  const body: ApiError = fields ? { error, fields } : { error };
  return json(body, status);
}
const ok = () => json({ ok: true });

function sessionUser(req: Request): Account | null {
  const cookie = req.headers.get('cookie') ?? '';
  const token = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(cookie)?.[1];
  const id = token ? sessions.get(token) : undefined;
  return users.find((u) => u.id === id) ?? null;
}
function publicUser(user: Account): User {
  return { id: user.id, username: user.username, createdAt: user.createdAt };
}
function sessionInfo(user: Account | null): SessionInfo {
  return { user: user ? publicUser(user) : null, setupRequired: users.length === 0, setupCodeRequired: users.length === 0 };
}
function signIn(user: Account): Response {
  const token = newId(24);
  sessions.set(token, user.id);
  return json(sessionInfo(user), 200, { 'Set-Cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax` });
}

async function body<T>(req: Request): Promise<T | null> {
  try {
    return (await req.json()) as T;
  } catch {
    return null;
  }
}

function issuesToFields(issues: { path: PropertyKey[]; message: string }[]): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of issues) {
    const path = issue.path.map(String).join('.');
    if (!(path in fields)) fields[path] = issue.message;
  }
  return fields;
}

function usedPorts(exceptStationId?: string): number[] {
  return stations.filter((s) => s.id !== exceptStationId).flatMap((s) => s.inputs.map((i) => i.port));
}

const SCRIPT_OPTIONS = {
  libPath: '/app/liq/lib.liq',
  httpPort: 7101,
  runtimePath: '/data/runtime/station.json',
  hlsDir: '/hls/station',
  fallbackPath: '/media/station/fallback.flac',
  loggerDir: '/data/logger/station',
  icecast: { host: 'icecast', port: 8000, sourcePassword: 'mock-source-password' },
};

function streamUrlBase(req: Request): string {
  return settings.publicStreamUrl || `${new URL(req.url).protocol}//${new URL(req.url).hostname}:${PORT}/mock-stream`;
}

// --------------------------------------------------------------------------- routes

async function handleApi(req: Request, path: string, url: URL): Promise<Response> {
  const method = req.method;
  const user = sessionUser(req);

  // ---- no login needed
  if (path === '/session' && method === 'GET') return json(sessionInfo(user));
  if (path === '/setup' && method === 'POST') {
    if (users.length > 0) return fail(409, 'Setup is already done. Sign in instead.');
    const data = await body<{ username?: string; password?: string; setupCode?: string }>(req);
    // The mock's setup code. The real one comes from SETUP_CODE in .env.
    if ((data?.setupCode ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase() !== 'DEMOCODE1234') {
      return fail(403, 'Wrong setup code.', { setupCode: 'Wrong setup code' });
    }
    const fields: Record<string, string> = {};
    if (!data?.username || data.username.trim().length < 3) fields.username = 'Use at least 3 characters.';
    if (!data?.password || data.password.length < 10) fields.password = 'Use at least 10 characters.';
    if (Object.keys(fields).length > 0) return fail(400, 'Check the fields.', fields);
    const account: Account = { id: nextUserId++, username: data!.username!.trim(), password: data!.password!, createdAt: new Date().toISOString() };
    users.push(account);
    addEvent(null, 'info', 'user_created', `Admin account ${account.username} created.`);
    return signIn(account);
  }
  if (path === '/login' && method === 'POST') {
    const data = await body<{ username?: string; password?: string }>(req);
    const account = users.find((u) => u.username === data?.username && u.password === data?.password);
    if (!account) return fail(401, 'Wrong user name or password.');
    return signIn(account);
  }
  if (path === '/logout' && method === 'POST') {
    const token = new RegExp(`${COOKIE}=([^;]+)`).exec(req.headers.get('cookie') ?? '')?.[1];
    if (token) sessions.delete(token);
    return json({ ok: true }, 200, { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0` });
  }
  const publicMeta = /^\/public\/stations\/([^/]+)\/metadata$/.exec(path);
  if (publicMeta && method === 'POST') {
    const station = stations.find((s) => s.slug === publicMeta[1]);
    if (!station || !station.metadataToken || req.headers.get('authorization') !== `Bearer ${station.metadataToken}`) return fail(401, 'Bad or missing token.');
    const data = await body<{ title?: string; artist?: string }>(req);
    if (!data?.title) return fail(400, 'Missing title.');
    nowPlaying.set(station.id, { title: data.title, artist: data.artist ?? '' });
    return ok();
  }
  const mockInput = /^\/mock\/inputs\/([^/]+)$/.exec(path);
  if (mockInput && method === 'POST') {
    const data = (await body<{ connected?: boolean; silent?: boolean }>(req)) ?? {};
    const current = inputSim.get(mockInput[1]!) ?? { connected: false, silent: false, since: Date.now() };
    inputSim.set(mockInput[1]!, { connected: data.connected ?? current.connected, silent: data.silent ?? current.silent, since: Date.now() });
    const station = stations.find((s) => s.inputs.some((i) => i.id === mockInput[1]));
    const input = station?.inputs.find((i) => i.id === mockInput[1]);
    if (station && input) addEvent(station.id, data.connected === false ? 'warning' : 'info', data.connected === false ? 'input_disconnected' : 'input_changed', `${input.name}: ${JSON.stringify(data)}`);
    return ok();
  }
  if (path === '/mock/health' && method === 'POST') {
    health = { ...health, ...((await body<Partial<typeof health>>(req)) ?? {}) };
    return json(health);
  }

  if (!user) return fail(401, 'Not signed in.');

  // ---- updates
  if (path === '/updates' && method === 'GET') return json(mockUpdateStatus());
  if ((path === '/updates/check' || path === '/updates/apply') && method === 'POST') {
    const data = await body<{ version?: string }>(req);
    const out = mockStartUpdate(path.endsWith('apply') ? 'apply' : 'check', data?.version);
    return typeof out === 'string' ? fail(409, out) : json(out);
  }

  // ---- system and live
  if (path === '/system' && method === 'GET') {
    const info: SystemInfo = {
      version: '0.1.0-mock',
      srtPorts: SRT_PORTS,
      usedSrtPorts: usedPorts(),
      publicStreamUrl: streamUrlBase(req),
      srtHost: settings.srtHost,
      engine: health.engineOk ? { ok: true, version: '0.1.0', liquidsoapVersion: '2.4.7', error: null } : { ok: false, version: null, liquidsoapVersion: null, error: 'connect ECONNREFUSED engine:9100' },
      icecast: health.icecastOk ? { ok: true, version: 'Icecast 2.4.0-kh23', error: null } : { ok: false, version: null, error: 'No answer from icecast:8000' },
      posthog: Object.fromEntries(stations.map((station) => [station.id, posthogStatus(station)])),
    };
    return json(info);
  }
  if (path === '/status' && method === 'GET') return json(snapshot());
  if (path === '/live' && method === 'GET') {
    let timer: ReturnType<typeof setInterval> | undefined;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = () => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(snapshot())}\n\n`));
          } catch {
            clearInterval(timer);
          }
        };
        send();
        timer = setInterval(send, 1000);
        req.signal.addEventListener('abort', () => clearInterval(timer));
      },
      cancel() {
        clearInterval(timer);
      },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' } });
  }

  // ---- stations
  if (path === '/stations' && method === 'GET') return json(stations);
  if (path === '/stations' && method === 'POST') {
    const data = await body<{ name?: string; slug?: string }>(req);
    const name = data?.name?.trim() ?? '';
    if (!name) return fail(400, 'Enter a name.', { name: 'Enter a name.' });
    const slug = data?.slug?.trim() || slugify(name);
    if (!/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(slug)) return fail(400, 'Check the short name.', { slug: 'Use lowercase letters, digits and dashes (max 40 characters).' });
    if (stations.some((s) => s.slug === slug)) return fail(409, 'This short name is taken.', { slug: 'Another station already uses this short name.' });
    const taken = new Set(usedPorts());
    let port = SRT_PORTS.min;
    while (taken.has(port) && port <= SRT_PORTS.max) port += 1;
    if (port > SRT_PORTS.max) return fail(409, 'All SRT ports are in use.');
    const now = new Date().toISOString();
    const station: Station = { ...newStationInput(name, slug, port), fallback: null, metadataToken: newId(24), createdAt: now, updatedAt: now };
    stations.push(station);
    processStart.set(station.id, Date.now());
    startingUntil.set(station.id, Date.now() + 3000);
    addEvent(station.id, 'info', 'station_created', `Station ${name} created by ${user.username}.`);
    return json(station, 201);
  }

  const stationMatch = /^\/stations\/([^/]+)(\/.*)?$/.exec(path);
  if (stationMatch) {
    const station = stations.find((s) => s.id === stationMatch[1]);
    if (!station) return fail(404, 'Station not found.');
    const rest = stationMatch[2] ?? '';

    if (rest === '' && method === 'GET') return json(station);
    if (rest === '' && method === 'DELETE') {
      stations.splice(stations.indexOf(station), 1);
      addEvent(null, 'warning', 'station_deleted', `Station ${station.name} deleted by ${user.username}.`);
      return ok();
    }
    if (rest === '' && method === 'PUT') {
      const parsed = StationInputSchema.safeParse(await body(req));
      if (!parsed.success) return fail(400, 'Some fields need attention.', issuesToFields(parsed.error.issues));
      const input = parsed.data;
      const fields: Record<string, string> = {};
      if (input.id !== station.id) fields.id = 'The id cannot change.';
      if (stations.some((s) => s.id !== station.id && s.slug === input.slug)) fields.slug = 'Another station already uses this short name.';
      const otherPorts = new Set(usedPorts(station.id));
      const otherMounts = new Set(stations.filter((s) => s.id !== station.id).flatMap((s) => s.streams.map((x) => x.mount.toLowerCase())).filter(Boolean));
      input.inputs.forEach((i, index) => {
        if (i.port < SRT_PORTS.min || i.port > SRT_PORTS.max) fields[`inputs.${index}.port`] = `Use a port from ${SRT_PORTS.min} to ${SRT_PORTS.max}.`;
        else if (otherPorts.has(i.port)) fields[`inputs.${index}.port`] = 'This port is used by another station.';
      });
      input.streams.forEach((s, index) => {
        if (s.output === 'icecast' && otherMounts.has(s.mount.toLowerCase())) fields[`streams.${index}.mount`] = 'Another station already uses this mount.';
      });
      if (Object.keys(fields).length > 0) return fail(400, 'Some fields need attention.', fields);

      const before = generateStationScript(station, SCRIPT_OPTIONS);
      const wasEnabled = station.enabled;
      const updated: Station = { ...station, ...input, updatedAt: new Date().toISOString() };
      const after = generateStationScript(updated, SCRIPT_OPTIONS);
      stations[stations.indexOf(station)] = updated;

      let apply: SaveStationResponse['apply'];
      if (/offline/i.test(updated.name)) apply = null;
      else if (/reject/i.test(updated.name)) {
        const error = 'Error 5: this value has type string but it should be a subtype of int (line 14, char 23-31)';
        rejected.set(updated.id, error);
        apply = { action: 'rejected', error };
        addEvent(updated.id, 'error', 'config_rejected', 'The engine rejected the new configuration. The previous one keeps running.');
      } else {
        rejected.delete(updated.id);
        if (!updated.enabled) apply = { action: wasEnabled ? 'stopped' : 'unchanged' };
        else if (!wasEnabled) apply = { action: 'started' };
        else apply = { action: before === after ? 'unchanged' : 'restarted' };
        if (apply.action === 'started' || apply.action === 'restarted') {
          startingUntil.set(updated.id, Date.now() + 3500);
          processStart.set(updated.id, Date.now());
        }
        addEvent(updated.id, 'info', 'config_applied', apply.action === 'unchanged' ? 'Settings applied live.' : `Configuration applied, station ${apply.action}.`);
      }
      const response: SaveStationResponse = { station: updated, apply };
      return json(response);
    }

    if (rest === '/fallback' && method === 'POST') {
      const form = await req.formData().catch(() => null);
      const file = form?.get('file');
      if (!(file instanceof File)) return fail(400, 'No file received.');
      if (!file.type.startsWith('audio/') && !/\.(mp3|wav|flac|ogg|oga|opus|m4a|aac|aiff?)$/i.test(file.name)) return fail(400, 'This file could not be read as audio.');
      await Bun.sleep(900);
      uploads.set(station.id, { bytes: new Uint8Array(await file.arrayBuffer()), type: file.type || 'audio/mpeg' });
      station.fallback = { name: file.name, size: file.size, durationSec: Math.max(5, Math.round(file.size / 24_000)), uploadedAt: new Date().toISOString(), version: newId(8) };
      station.updatedAt = new Date().toISOString();
      addEvent(station.id, 'info', 'fallback_uploaded', `Emergency file ${file.name} uploaded by ${user.username}.`);
      return json(station);
    }
    if (rest === '/fallback' && method === 'DELETE') {
      uploads.delete(station.id);
      station.fallback = null;
      station.updatedAt = new Date().toISOString();
      addEvent(station.id, 'warning', 'fallback_removed', `Emergency file removed by ${user.username}.`);
      return json(station);
    }
    if (rest === '/fallback/audio' && method === 'GET') {
      if (!station.fallback) return fail(404, 'No emergency file.');
      const upload = uploads.get(station.id);
      const bytes = upload?.bytes ?? toneFile(12);
      return new Response(bytes, { headers: { 'Content-Type': upload?.type ?? 'audio/wav', 'Content-Length': String(bytes.length), 'Accept-Ranges': 'none' } });
    }
    if (rest === '/source' && method === 'POST') {
      const data = await body<{ source?: string }>(req);
      const source = data?.source ?? '';
      const valid = source === 'auto' || source === FALLBACK_SOURCE || station.inputs.some((i) => i.id === source);
      if (!valid) return fail(400, 'Unknown source.');
      if (source === 'auto') forced.delete(station.id);
      else forced.set(station.id, source);
      addEvent(station.id, 'info', 'source_forced', source === 'auto' ? `Source selection set to automatic by ${user.username}.` : `Source forced to ${source === FALLBACK_SOURCE ? 'the emergency file' : (station.inputs.find((i) => i.id === source)?.name ?? source)} by ${user.username}.`);
      return ok();
    }
    if (rest === '/restart' && method === 'POST') {
      startingUntil.set(station.id, Date.now() + 3500);
      processStart.set(station.id, Date.now());
      addEvent(station.id, 'info', 'restart', `Station restarted by ${user.username}.`);
      return ok();
    }
    if (rest === '/metadata' && method === 'POST') {
      const data = await body<{ title?: string; artist?: string }>(req);
      if (!data?.title) return fail(400, 'Missing title.', { title: 'Enter a title.' });
      nowPlaying.set(station.id, { title: data.title, artist: data.artist ?? '' });
      return ok();
    }
    if (rest === '/metadata-token' && method === 'POST') {
      const data = await body<{ enabled?: boolean }>(req);
      station.metadataToken = data?.enabled === false ? '' : newId(24);
      addEvent(station.id, 'info', 'metadata_token_changed', `Now-playing token ${station.metadataToken ? 'replaced' : 'turned off'} by ${user.username}.`);
      return json(station);
    }
    if (rest === '/logger/test' && method === 'POST') {
      await Bun.sleep(500);
      return station.logger.storage.secretAccessKey.length >= 20
        ? json({ ok: true })
        : json({ ok: false, error: 'SignatureDoesNotMatch: The request signature we calculated does not match the signature you provided.' });
    }
    if (rest === '/radiotools/test' && method === 'POST') {
      await Bun.sleep(500);
      return station.radiotools.token.startsWith('rtm_')
        ? json({ ok: true })
        : json({ ok: false, error: 'RadioTools refused the token for this station (403). Check the token, its scopes (schedule:read, schedule:write, content:read, content:write) and the station id' });
    }
    if (rest === '/posthog/test' && method === 'POST') {
      await Bun.sleep(500);
      return station.posthog.apiKey.startsWith('phc_') ? json({ ok: true }) : json({ ok: false, error: POSTHOG_REFUSED });
    }
    if (rest === '/logs' && method === 'GET') {
      const now = Date.now();
      const stamp = (at: number) => new Date(at).toISOString().replace('T', ' ').slice(0, 19);
      const lines = [
        `${stamp(now - 600_000)} [main:3] Liquidsoap 2.4.7`,
        `${stamp(now - 599_000)} [fallback:2] Emergency file OK: /media/${station.id}/fallback.flac`,
        `${stamp(now - 598_000)} [control:2] Control API on 127.0.0.1:7101`,
        ...station.inputs.map((input, i) => `${stamp(now - 597_000 + i * 400)} [srt_${input.id}:3] Setting up socket to listen at 0.0.0.0:${input.port}`),
        ...station.streams.filter((s) => s.output === 'icecast').map((s, i) => `${stamp(now - 590_000 + i * 300)} [icecast_${s.id}:3] Connecting mount ${s.mount} for source@icecast...`),
        `${stamp(now - 580_000)} [hls:2] HLS output: ${station.hls.segments} x ${station.hls.segmentDuration}.0s segments in /hls/${station.id}`,
        ...Array.from({ length: Math.min(40, Math.floor((now - started) / 4000)) }, (_, i) => `${stamp(started + i * 4000)} [program:2] on air check ${i + 1}: ${runtimeOf(station).live?.active ?? 'none'}`),
      ];
      return json({ lines });
    }
    if (rest === '/script' && method === 'GET') return new Response(generateStationScript(station, SCRIPT_OPTIONS), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    const config = /^\/inputs\/([^/]+)\/client-config$/.exec(rest);
    if (config && method === 'GET') {
      const input = station.inputs.find((i) => i.id === config[1]);
      if (!input) return fail(404, 'Input not found.');
      const data: ClientConfig = { audiostack: 1, name: `${station.name} - ${input.name}`, host: settings.srtHost, port: input.port, passphrase: input.passphrase, latencyMs: 300, streamId: '' };
      return new Response(JSON.stringify(data, null, 2), {
        headers: { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="audiostack-link-${station.slug}-${slugify(input.name)}.json"` },
      });
    }
    return fail(404, 'Not found.');
  }

  // ---- listeners and events
  const range = (url.searchParams.get('range') ?? '24h') as HistoryRange;
  const stationId = url.searchParams.get('stationId');
  if (path === '/listeners/current' && method === 'GET') return json(currentListeners());
  if (path === '/listeners/history' && method === 'GET') return RANGE[range] ? json(history(range, stationId)) : fail(400, 'Unknown range.');
  if (path === '/listeners/summary' && method === 'GET') return RANGE[range] ? json(summary(range, stationId)) : fail(400, 'Unknown range.');
  if (path === '/events' && method === 'GET') {
    const limit = Math.min(2000, Math.max(1, Number(url.searchParams.get('limit') ?? 200)));
    return json(
      events
        .filter((e) => !stationId || e.stationId === stationId)
        .sort((a, b) => b.time.localeCompare(a.time))
        .slice(0, limit),
    );
  }

  // ---- settings
  if (path === '/settings' && method === 'GET') return json(settings);
  if (path === '/settings' && method === 'PUT') {
    const parsed = SettingsSchema.safeParse(await body(req));
    if (!parsed.success) return fail(400, 'Some fields need attention.', issuesToFields(parsed.error.issues));
    settings = parsed.data;
    addEvent(null, 'info', 'settings_changed', `Settings changed by ${user.username}.`);
    return json(settings);
  }
  if (path === '/settings/webhook/test' && method === 'POST') {
    await Bun.sleep(400);
    return settings.alerts.webhookUrl.includes('fail') ? json({ ok: false, error: 'The webhook answered 500 Internal Server Error' }) : json({ ok: true });
  }

  // ---- users
  if (path === '/users' && method === 'GET') return json(users.map(publicUser));
  if (path === '/users' && method === 'POST') {
    const data = await body<{ username?: string; password?: string }>(req);
    const fields: Record<string, string> = {};
    if (!data?.username || data.username.trim().length < 2) fields.username = 'Enter a user name.';
    else if (users.some((u) => u.username === data.username?.trim())) fields.username = 'This user name is taken.';
    if (!data?.password || data.password.length < 8) fields.password = 'Use at least 8 characters.';
    if (Object.keys(fields).length > 0) return fail(400, 'Check the fields.', fields);
    const account: Account = { id: nextUserId++, username: data!.username!.trim(), password: data!.password!, createdAt: new Date().toISOString() };
    users.push(account);
    return json(publicUser(account), 201);
  }
  const userMatch = /^\/users\/(\d+)(\/password)?$/.exec(path);
  if (userMatch) {
    const target = users.find((u) => u.id === Number(userMatch[1]));
    if (!target) return fail(404, 'User not found.');
    if (userMatch[2] && method === 'PUT') {
      const data = await body<{ password?: string }>(req);
      if (!data?.password || data.password.length < 8) return fail(400, 'Check the fields.', { password: 'Use at least 8 characters.' });
      target.password = data.password;
      return ok();
    }
    if (!userMatch[2] && method === 'DELETE') {
      if (target.id === user.id) return fail(400, 'You cannot remove your own account.');
      if (users.length <= 1) return fail(400, 'The last user cannot be removed.');
      users.splice(users.indexOf(target), 1);
      for (const [token, id] of sessions) if (id === target.id) sessions.delete(token);
      return ok();
    }
  }

  return fail(404, 'Not found.');
}

const server = Bun.serve({
  port: PORT,
  idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(req, url.pathname.slice(4), url);
      } catch (error) {
        console.error(error);
        return fail(500, error instanceof Error ? error.message : 'Mock server error');
      }
    }
    // Stand-in for Icecast, so the preview player has something to play.
    if (url.pathname.startsWith('/mock-stream/')) {
      if (url.pathname.includes('/hls/')) {
        const cors = { 'Access-Control-Allow-Origin': '*' };
        const dir = process.env.MOCK_HLS_DIR;
        const name = url.pathname.split('/').pop() ?? '';
        if (!dir || !/^[\w.-]+\.(m3u8|ts|aac|mp3|m4s|mp4)$/.test(name)) return new Response('The mock has no HLS segments.', { status: 404, headers: cors });
        const file = Bun.file(`${dir}/${name}`);
        if (!(await file.exists())) return new Response('Not found', { status: 404, headers: cors });
        const type = name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : name.endsWith('.ts') ? 'video/mp2t' : 'application/octet-stream';
        return new Response(file, { headers: { ...cors, 'Content-Type': type, 'Cache-Control': name.endsWith('.m3u8') ? 'no-cache' : 'max-age=60' } });
      }
      const mount = url.pathname.slice('/mock-stream'.length);
      const known = stations.some((s) => s.enabled && s.streams.some((x) => x.enabled && x.mount === mount));
      if (!known) return new Response('No such mount', { status: 404 });
      return new Response(liveTone(req.signal), { headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' } });
    }
    return new Response('AudioStack mock controller. The dashboard runs on the Vite dev server.\n', { headers: { 'Content-Type': 'text/plain' } });
  },
});

console.log(`Mock controller on http://localhost:${server.port}  (${users.length === 0 ? 'fresh install: the dashboard shows setup, the setup code is DEMO-CODE-1234' : `user: ${users[0]?.username}`})`);
