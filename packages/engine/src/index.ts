import { timingSafeEqual } from 'node:crypto';
import type { EngineState } from '@audiostack/shared';
import { config, VERSION } from './config.ts';
import { Engine } from './engine.ts';
import { HlsServer } from './hls.ts';

const engine = new Engine();
const hls = new HlsServer(engine);

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function authorized(req: Request): boolean {
  const header = req.headers.get('authorization') ?? '';
  const expected = `Bearer ${config.token}`;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJson<T>(req: Request): Promise<T | null> {
  try {
    return (await req.json()) as T;
  } catch {
    return null;
  }
}

/** Internal API. Only the controller talks to it, with the shared token. */
async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  if (path === '/health') return json({ ok: true, version: VERSION });
  if (!authorized(req)) return json({ error: 'Unauthorized' }, 401);

  if (req.method === 'GET' && path === '/status') return json(engine.status());
  if (req.method === 'GET' && path === '/hls/sessions') return json(hls.report());

  if (req.method === 'PUT' && path === '/state') {
    const state = await readJson<EngineState>(req);
    if (!state || !Array.isArray(state.stations) || !state.icecast) return json({ error: 'Invalid state' }, 400);
    return json(await engine.apply(state));
  }

  const match = /^\/stations\/([a-z0-9]+)\/([a-z-]+)$/.exec(path);
  if (match) {
    const id = match[1] ?? '';
    const action = match[2] ?? '';
    if (!engine.station(id)) return json({ error: 'Unknown station' }, 404);
    const proc = engine.process(id);

    if (req.method === 'GET' && action === 'logs') return json({ lines: proc?.logs() ?? [] });
    if (req.method === 'GET' && action === 'script') {
      const file = Bun.file(proc?.scriptPath ?? '');
      return new Response((await file.exists()) ? await file.text() : '', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    if (req.method === 'POST' && action === 'restart') {
      const result = await engine.restart(id);
      return json(result, result.ok ? 200 : 409);
    }
    if (req.method === 'POST' && action === 'source') {
      const body = await readJson<{ source?: string }>(req);
      if (typeof body?.source !== 'string') return json({ error: 'Missing source' }, 400);
      const result = await engine.setSource(id, body.source);
      return json(result, result.ok ? 200 : 409);
    }
    if (req.method === 'POST' && action === 'metadata') {
      const body = await readJson<{ title?: string; artist?: string }>(req);
      if (typeof body?.title !== 'string' || body.title === '') return json({ error: 'Missing title' }, 400);
      if (!proc?.alive) return json({ ok: false, message: 'Station is not running' }, 409);
      const result = await proc.setMetadata(body.title, body.artist ?? '');
      return json(result, result.ok ? 200 : 409);
    }
    if (req.method === 'POST' && action === 'reload-fallback') return json(await engine.fallbackChanged(id));
  }
  return json({ error: 'Not found' }, 404);
}

// `audiostack-engine healthcheck` is what the container health check runs.
if (process.argv[2] === 'healthcheck') {
  const ok = await fetch(`http://127.0.0.1:${config.apiPort}/health`, { signal: AbortSignal.timeout(3000) })
    .then((res) => res.ok)
    .catch(() => false);
  process.exit(ok ? 0 : 1);
}

console.log(`audiostack-engine ${VERSION}`);
await engine.prepare();
hls.start();
const api = Bun.serve({ port: config.apiPort, fetch: handle, idleTimeout: 120 });
console.log(`engine: internal API on :${api.port}, Liquidsoap ${engine.liquidsoapVersion ?? 'not found'}`);
// Restoring waits for every station to come up; the API answers meanwhile.
void engine.restore();

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`engine: ${signal}, stopping stations`);
  await engine.stopAll();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
