import { timingSafeEqual } from 'node:crypto';
import {
  FALLBACK_SOURCE,
  newId,
  srtUrl,
  type ClientConfig,
  type CreateStationRequest,
  type SaveStationResponse,
  type SessionInfo,
  type Station,
  type SystemInfo,
  type User,
} from '@audiostack/shared';
import { listeners, parseRange } from './analytics.ts';
import { testWebhook } from './alerts.ts';
import { applyAll } from './apply.ts';
import {
  checkSetupCode,
  createUser,
  currentUser,
  deleteUser,
  endSession,
  forgetSetupCode,
  getUser,
  listUsers,
  login,
  setPassword,
  setupCode,
  startSession,
  userCount,
  validateCredentials,
  validatePassword,
} from './auth.ts';
import { config, VERSION } from './config.ts';
import { engine, EngineError } from './engineClient.ts';
import { listEvents, recordEvent } from './events.ts';
import { testObjectStorage } from './logger.ts';
import { fallbackPath, removeFallback, removeStationMedia, storeFallback } from './fallback.ts';
import { HttpError, json, readJson, Router, type RequestContext } from './http.ts';
import { monitor } from './monitor.ts';
import { posthog } from './posthog.ts';
import { testRadioTools } from './radiotools.ts';
import { getSettings, saveSettings } from './settings.ts';
import { recordFinishedUpdate, startUpdate, updateStatus } from './updates.ts';
import {
  createStation,
  deleteStation,
  findStationBySlug,
  getStation,
  listStations,
  setStationFallback,
  setStationMetadataToken,
  updateStation,
  usedSrtPorts,
} from './stations.ts';

export interface Context extends RequestContext {
  user: User | null;
}

export const router = new Router<Context>();

/** Routes that work without a login. */
export function isPublicRoute(pathname: string): boolean {
  return ['/api/session', '/api/setup', '/api/login', '/api/logout'].includes(pathname) || pathname.startsWith('/api/public/');
}

/** Replace each secret in `text` with a placeholder. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  // Longest first, so a secret that contains another is hidden whole.
  for (const secret of [...new Set(secrets)].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join('<hidden>');
  }
  return out;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Turn an unreachable or unhappy engine into an answer the dashboard can show. */
async function viaEngine<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof EngineError) throw new HttpError(err.status === 0 ? 503 : err.status === 404 ? 404 : 409, err.message);
    throw err;
  }
}

function hostOf(ctx: Context): { host: string; proto: string } {
  const forwardedHost = config.trustProxy ? ctx.req.headers.get('x-forwarded-host') : null;
  const host = (forwardedHost ?? ctx.req.headers.get('host') ?? ctx.url.host).split(',')[0]?.trim() ?? '';
  return { host, proto: ctx.secure ? 'https' : 'http' };
}

/** Listen URLs need a public address; until one is configured, assume the stream host is this host. */
function publicAddresses(ctx: Context): { publicStreamUrl: string; srtHost: string } {
  const settings = getSettings();
  const { host, proto } = hostOf(ctx);
  const hostname = host.replace(/:\d+$/, '');
  return {
    publicStreamUrl: settings.publicStreamUrl || `${proto}://${hostname}`,
    srtHost: settings.srtHost || hostname,
  };
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

function sessionInfo(user: User | null): SessionInfo {
  const setupRequired = userCount() === 0;
  return { user, setupRequired, setupCodeRequired: setupRequired && setupCode() !== '' };
}

router.add('GET', '/api/session', (ctx) => json(sessionInfo(ctx.user)));

router.add('POST', '/api/setup', async (ctx) => {
  if (userCount() > 0) throw new HttpError(409, 'Setup is already done. Log in instead.');
  const body = object(await readJson(ctx.req));
  checkSetupCode(setupCode(), body.setupCode, ctx.ip);
  const { username, password } = validateCredentials(body.username, body.password);
  const user = await createUser(username, password, { firstOnly: true });
  forgetSetupCode();
  recordEvent(null, 'info', 'setup', `Admin account "${user.username}" created`);
  return json(sessionInfo(user), 200, { 'Set-Cookie': startSession(user.id, ctx.secure) });
});

router.add('POST', '/api/login', async (ctx) => {
  const body = object(await readJson(ctx.req));
  if (typeof body.username !== 'string' || typeof body.password !== 'string') throw new HttpError(400, 'Enter your user name and password');
  const { user, passwordHash } = await login(body.username.trim(), body.password, ctx.ip);
  const cookie = startSession(user.id, ctx.secure, passwordHash);
  recordEvent(null, 'info', 'login', `"${user.username}" logged in from ${ctx.ip}`);
  return json(sessionInfo(user), 200, { 'Set-Cookie': cookie });
});

router.add('POST', '/api/logout', (ctx) => json({ ok: true }, 200, { 'Set-Cookie': endSession(ctx.req, ctx.secure) }));

// ---------------------------------------------------------------------------
// System and live status
// ---------------------------------------------------------------------------

router.add('GET', '/api/system', (ctx) => {
  const status = monitor.engineStatus;
  const info: SystemInfo = {
    version: VERSION,
    srtPorts: config.srtPorts,
    usedSrtPorts: usedSrtPorts(),
    ...publicAddresses(ctx),
    engine: {
      ok: monitor.engineError === null,
      version: status?.version ?? null,
      liquidsoapVersion: status?.liquidsoapVersion ?? null,
      error: monitor.engineError,
    },
    icecast: monitor.icecast,
    posthog: Object.fromEntries(listStations().map((station) => [station.id, posthog.status(station)])),
  };
  return json(info);
});

router.add('GET', '/api/status', () => json(monitor.snapshot()));

router.add('GET', '/api/live', (ctx) => {
  const encoder = new TextEncoder();
  let stop = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (snapshot: unknown) => {
        // The session may end while the stream is open: signed out, password
        // changed or account removed. Then the stream ends too.
        if (!currentUser(ctx.req)) {
          stop();
          return;
        }
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(snapshot)}\n\n`));
        } catch {
          stop();
        }
      };
      const unsubscribe = monitor.subscribe(send);
      stop = () => {
        unsubscribe();
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      };
      ctx.req.signal.addEventListener('abort', stop);
      controller.enqueue(encoder.encode('retry: 2000\n\n'));
      send(monitor.snapshot());
    },
    cancel() {
      stop();
    },
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' },
  });
});

// ---------------------------------------------------------------------------
// Stations
// ---------------------------------------------------------------------------

router.add('GET', '/api/stations', () => json(listStations()));

router.add('POST', '/api/stations', async (ctx) => {
  const station = createStation(object(await readJson(ctx.req)) as unknown as CreateStationRequest);
  recordEvent(station.id, 'info', 'station_created', `Station "${station.name}" created by ${ctx.user?.username ?? 'unknown'}`);
  await applyAll();
  return json(station, 201);
});

router.add('GET', '/api/stations/:id', (ctx) => json(getStation(ctx.params.id ?? '')));

router.add('PUT', '/api/stations/:id', async (ctx) => {
  const id = ctx.params.id ?? '';
  const station = updateStation(id, await readJson(ctx.req));
  const result = await applyAll();
  const own = result?.results.find((r) => r.stationId === id);
  const response: SaveStationResponse = {
    station,
    apply: result ? (own ? { action: own.action, ...(own.error ? { error: own.error } : {}) } : { action: 'unchanged' }) : null,
  };
  return json(response);
});

router.add('DELETE', '/api/stations/:id', async (ctx) => {
  const station = getStation(ctx.params.id ?? '');
  deleteStation(station.id);
  await removeStationMedia(station.id);
  recordEvent(null, 'info', 'station_deleted', `Station "${station.name}" deleted by ${ctx.user?.username ?? 'unknown'}`);
  await applyAll();
  return json({ ok: true });
});

router.add('POST', '/api/stations/:id/fallback', async (ctx) => {
  const station = getStation(ctx.params.id ?? '');
  const form = await ctx.req.formData().catch(() => null);
  const file = form?.get('file');
  if (!(file instanceof File)) throw new HttpError(400, 'Upload the audio file as form field "file"');
  // Converting can take minutes. Before the new file goes on air, the
  // uploader must still be logged in and the station must still exist.
  const fallback = await storeFallback(station.id, file, () => {
    if (!currentUser(ctx.req)) throw new HttpError(401, 'Your session ended during the upload. The emergency file was not changed.');
    getStation(station.id);
  });
  const updated = setStationFallback(station.id, fallback);
  recordEvent(station.id, 'info', 'fallback_changed', `Emergency file replaced with "${fallback.name}" (${Math.round(fallback.durationSec)} s) by ${ctx.user?.username ?? 'unknown'}`);
  // Pushing the new version makes the engine redo the copies for Icecast;
  // the running station only has to drop its prepared copy of the old file.
  await applyAll();
  await engine.reloadFallback(station.id).catch(() => undefined);
  return json(updated);
});

router.add('DELETE', '/api/stations/:id/fallback', async (ctx) => {
  const station = getStation(ctx.params.id ?? '');
  await removeFallback(station.id);
  const updated = setStationFallback(station.id, null);
  recordEvent(station.id, 'warning', 'fallback_changed', 'Emergency file removed');
  await applyAll();
  await engine.reloadFallback(station.id).catch(() => undefined);
  return json(updated);
});

router.add('GET', '/api/stations/:id/fallback/audio', async (ctx) => {
  const station = getStation(ctx.params.id ?? '');
  const file = Bun.file(fallbackPath(station.id));
  if (!station.fallback || !(await file.exists())) throw new HttpError(404, 'This station has no emergency file');
  const headers: Record<string, string> = { 'Content-Type': 'audio/flac', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-cache' };
  // Range support lets the browser seek in the preview player.
  const range = /^bytes=(\d*)-(\d*)$/.exec(ctx.req.headers.get('range') ?? '');
  if (range && (range[1] || range[2])) {
    const size = file.size;
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end || start >= size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    return new Response(file.slice(start, end + 1), {
      status: 206,
      headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) },
    });
  }
  return new Response(file, { headers });
});

router.add('POST', '/api/stations/:id/source', async (ctx) => {
  const station = getStation(ctx.params.id ?? '');
  const source = object(await readJson(ctx.req)).source;
  const valid = source === 'auto' || source === FALLBACK_SOURCE || station.inputs.some((i) => i.enabled && i.id === source);
  if (typeof source !== 'string' || !valid) throw new HttpError(400, 'Unknown source');
  const result = await viaEngine(() => engine.setSource(station.id, source));
  if (!result.ok) throw new HttpError(409, result.message);
  const label = source === 'auto' ? 'automatic' : source === FALLBACK_SOURCE ? 'the emergency file' : `"${station.inputs.find((i) => i.id === source)?.name}"`;
  recordEvent(station.id, 'info', 'source_selected', `Source selection set to ${label} by ${ctx.user?.username ?? 'unknown'}`);
  return json({ ok: true });
});

router.add('POST', '/api/stations/:id/restart', async (ctx) => {
  const station = getStation(ctx.params.id ?? '');
  recordEvent(station.id, 'info', 'station_restart', `Restart requested by ${ctx.user?.username ?? 'unknown'}`);
  const result = await viaEngine(() => engine.restart(station.id));
  if (!result.ok) throw new HttpError(409, result.message);
  return json({ ok: true });
});

async function pushMetadata(station: Station, body: unknown): Promise<Response> {
  const data = object(body);
  const title = typeof data.title === 'string' ? data.title.trim().slice(0, 200) : '';
  const artist = typeof data.artist === 'string' ? data.artist.trim().slice(0, 200) : '';
  if (!title) throw new HttpError(400, 'A title is required', { title: 'Required' });
  const result = await viaEngine(() => engine.metadata(station.id, title, artist));
  if (!result.ok) throw new HttpError(409, result.message);
  return json({ ok: true });
}

router.add('POST', '/api/stations/:id/metadata', async (ctx) => pushMetadata(getStation(ctx.params.id ?? ''), await readJson(ctx.req)));

// For playout systems: now-playing updates with the station's own token.
router.add('POST', '/api/public/stations/:slug/metadata', async (ctx) => {
  const station = findStationBySlug(ctx.params.slug ?? '');
  const given = Buffer.from(ctx.req.headers.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${station?.metadataToken ?? ''}`);
  const ok = station !== null && station.metadataToken !== '' && given.length === expected.length && timingSafeEqual(given, expected);
  if (!station || !ok) throw new HttpError(401, 'Unknown station or wrong token');
  return pushMetadata(station, await readJson(ctx.req));
});

// A new token for playout systems; the old one stops working at once.
// `{ "enabled": false }` turns the public endpoint off for this station.
router.add('POST', '/api/stations/:id/metadata-token', async (ctx) => {
  const enabled = object(await readJson(ctx.req)).enabled !== false;
  const station = setStationMetadataToken(ctx.params.id ?? '', enabled ? newId(24) : '');
  recordEvent(
    station.id,
    'info',
    'metadata_token_changed',
    `Now-playing token ${enabled ? 'replaced' : 'turned off'} by ${ctx.user?.username ?? 'unknown'}`,
  );
  return json(station);
});

router.add('GET', '/api/stations/:id/logs', async (ctx) => {
  const station = getStation(ctx.params.id ?? '');
  return json(await viaEngine(() => engine.logs(station.id)));
});

router.add('GET', '/api/stations/:id/script', async (ctx) => {
  const station = getStation(ctx.params.id ?? '');
  const script = await viaEngine(() => engine.script(station.id));
  // The script holds the SRT passphrases and the Icecast passwords in clear
  // text. The page is for reading the logic, not for copying credentials.
  const secrets = [config.icecast.sourcePassword, config.icecast.relayPassword, config.icecast.adminPassword, ...station.inputs.map((i) => i.passphrase)];
  return new Response(redact(script, secrets), { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
});

router.add('GET', '/api/stations/:id/inputs/:inputId/client-config', (ctx) => {
  const station = getStation(ctx.params.id ?? '');
  const input = station.inputs.find((i) => i.id === ctx.params.inputId);
  if (!input) throw new HttpError(404, 'Unknown input');
  const { srtHost } = publicAddresses(ctx);
  const clientConfig: ClientConfig = {
    audiostack: 1,
    name: `${station.name} - ${input.name}`,
    host: srtHost,
    port: input.port,
    passphrase: input.passphrase,
    latencyMs: 300,
    streamId: '',
  };
  return json(clientConfig, 200, {
    'Content-Disposition': `attachment; filename="audiostack-link-${station.slug}-${input.id}.json"`,
    'X-Srt-Url': srtUrl(srtHost, input.port, input.passphrase),
  });
});

// Accepts the values from the form, so they can be tried before saving.
router.add('POST', '/api/stations/:id/posthog/test', async (ctx) => {
  const station = getStation(ctx.params.id ?? '');
  const body = object(await ctx.req.json().catch(() => ({})));
  const candidate = { ...station.posthog, ...object(body.posthog) } as typeof station.posthog;
  return json(await posthog.test(station, candidate));
});

// Like the PostHog test: unsaved storage settings in the body take precedence.
router.add('POST', '/api/stations/:id/logger/test', async (ctx) => {
  const station = getStation(ctx.params.id ?? '');
  const body = object(await ctx.req.json().catch(() => ({})));
  const candidate = { ...station.logger.storage, ...object(body.storage) } as typeof station.logger.storage;
  return json(await testObjectStorage(station, candidate));
});

// Like the logger test: unsaved connection settings in the body take precedence.
router.add('POST', '/api/stations/:id/radiotools/test', async (ctx) => {
  const station = getStation(ctx.params.id ?? '');
  const body = object(await ctx.req.json().catch(() => ({})));
  const candidate = { ...station.radiotools, ...object(body.radiotools) } as typeof station.radiotools;
  return json(await testRadioTools(candidate));
});

// ---------------------------------------------------------------------------
// Listeners and events
// ---------------------------------------------------------------------------

router.add('GET', '/api/listeners/current', () => json(listeners.current()));

router.add('GET', '/api/listeners/history', (ctx) =>
  json(listeners.history(parseRange(ctx.url.searchParams.get('range')), ctx.url.searchParams.get('stationId') || null)),
);

router.add('GET', '/api/listeners/summary', (ctx) =>
  json(listeners.summary(parseRange(ctx.url.searchParams.get('range')), ctx.url.searchParams.get('stationId') || null)),
);

router.add('GET', '/api/events', (ctx) => {
  const limit = Math.min(1000, Math.max(1, Number(ctx.url.searchParams.get('limit')) || 200));
  return json(listEvents(ctx.url.searchParams.get('stationId') || null, limit));
});

// ---------------------------------------------------------------------------
// Settings and users
// ---------------------------------------------------------------------------

router.add('GET', '/api/settings', () => json(getSettings()));

router.add('PUT', '/api/settings', async (ctx) => {
  const settings = saveSettings(await readJson(ctx.req));
  recordEvent(null, 'info', 'settings_changed', `Settings changed by ${ctx.user?.username ?? 'unknown'}`);
  return json(settings);
});

// Accepts the address from the form, so it can be tried before saving.
router.add('POST', '/api/settings/webhook/test', async (ctx) => {
  const body = object(await ctx.req.json().catch(() => ({})));
  const url = typeof body.webhookUrl === 'string' && body.webhookUrl ? body.webhookUrl : getSettings().alerts.webhookUrl;
  if (!/^https?:\/\//.test(url)) return json({ ok: false, error: 'Fill in a webhook URL first' });
  return json(await testWebhook(url));
});

router.add('GET', '/api/users', () => json(listUsers()));

router.add('POST', '/api/users', async (ctx) => {
  const body = object(await readJson(ctx.req));
  const { username, password } = validateCredentials(body.username, body.password);
  const user = await createUser(username, password);
  recordEvent(null, 'info', 'user_created', `Account "${user.username}" created by ${ctx.user?.username ?? 'unknown'}`);
  return json(user, 201);
});

router.add('DELETE', '/api/users/:id', (ctx) => {
  const id = Number(ctx.params.id);
  if (id === ctx.user?.id) throw new HttpError(409, 'You cannot remove the account you are logged in with');
  const target = getUser(id);
  deleteUser(id);
  recordEvent(null, 'info', 'user_deleted', `Account "${target?.username ?? `#${id}`}" removed by ${ctx.user?.username ?? 'unknown'}`);
  return json({ ok: true });
});

router.add('PUT', '/api/users/:id/password', async (ctx) => {
  const body = object(await readJson(ctx.req));
  const id = Number(ctx.params.id);
  // Changing a password signs that account out everywhere.
  const target = getUser(id);
  await setPassword(id, validatePassword(body.password));
  const by = ctx.user?.username ?? 'unknown';
  recordEvent(
    null,
    'info',
    'password_changed',
    id === ctx.user?.id ? `"${by}" changed their own password` : `Password of "${target?.username ?? `#${id}`}" changed by ${by}`,
  );
  // Whoever changed their own password stays logged in here.
  const headers = id === ctx.user?.id ? { 'Set-Cookie': startSession(id, ctx.secure) } : undefined;
  return json({ ok: true }, 200, headers);
});

// ---------------------------------------------------------------------------
// Updates
// ---------------------------------------------------------------------------

router.add('GET', '/api/updates', async () => {
  const status = await updateStatus();
  recordFinishedUpdate(status.job);
  return json(status);
});

router.add('POST', '/api/updates/check', async (ctx) => json(await startUpdate('check', object(await readJson(ctx.req)), ctx.user?.username ?? 'unknown')));

router.add('POST', '/api/updates/apply', async (ctx) => json(await startUpdate('apply', object(await readJson(ctx.req)), ctx.user?.username ?? 'unknown')));
