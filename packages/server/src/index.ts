import { join, normalize } from 'node:path';
import { startAlerts } from './alerts.ts';
import { listeners } from './analytics.ts';
import { applyAll } from './apply.ts';
import { currentUser, prepareSetupCode, purgeExpiredSessions, purgeLoginFailures } from './auth.ts';
import { config, VERSION } from './config.ts';
import { purgeEvents } from './events.ts';
import { errorResponse, HttpError, MAX_JSON_BYTES, readBody } from './http.ts';
import { monitor } from './monitor.ts';
import { isPublicRoute, router, type Context } from './routes.ts';
import { listStations } from './stations.ts';
import { startTelemetry, stopTelemetry, traceError, traceRequest } from './telemetry.ts';
import { watchUpdates } from './updates.ts';

// `audiostack-server healthcheck` is what the container health check runs.
if (process.argv[2] === 'healthcheck') {
  const ok = await fetch(`http://127.0.0.1:${config.port}/healthz`, { signal: AbortSignal.timeout(3000) })
    .then((res) => res.ok)
    .catch(() => false);
  process.exit(ok ? 0 : 1);
}

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  // Preview players load audio from the stream host, which may be another origin.
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; " +
    "media-src * blob:; connect-src *; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

function withSecurityHeaders(res: Response): Response {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!res.headers.has(name)) res.headers.set(name, value);
  }
  return res;
}

async function serveDashboard(pathname: string): Promise<Response> {
  // normalize() on an absolute path removes every "..", so the result stays inside webDir.
  const safe = normalize(join('/', decodeURIComponent(pathname)));
  const asset = Bun.file(join(config.webDir, safe));
  if (safe !== '/' && (await asset.exists())) {
    const immutable = safe.startsWith('/assets/');
    return new Response(asset, { headers: { 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache' } });
  }
  // Unknown paths are client-side routes of the single-page app.
  const index = Bun.file(join(config.webDir, 'index.html'));
  if (await index.exists()) return new Response(index, { headers: { 'Cache-Control': 'no-cache' } });
  return new Response('The dashboard is not built. Run "bun run build:web".', { status: 404 });
}

/** Cross-site requests must not change anything, whatever cookies the browser attaches. */
function sameOrigin(req: Request, url: URL): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return true;
  try {
    const expected = (config.trustProxy ? req.headers.get('x-forwarded-host') : null) ?? req.headers.get('host') ?? url.host;
    return new URL(origin).host === expected.split(',')[0]?.trim();
  } catch {
    return false;
  }
}

/** Only the emergency file upload may send a large body. */
function bodyLimit(method: string, pathname: string): number {
  return method === 'POST' && /^\/api\/stations\/[^/]+\/fallback$/.test(pathname) ? (config.maxUploadMb + 8) * 1024 * 1024 : MAX_JSON_BYTES;
}

type Match = Extract<ReturnType<typeof router.match>, { route: string }>;

/** Checks who asks and whether they may, then runs the route's handler. */
async function answer(ctx: Context, match: Match): Promise<Response> {
  const { req, url } = ctx;
  const isPublic = isPublicRoute(url.pathname);
  if (req.method !== 'GET' && !url.pathname.startsWith('/api/public/') && !sameOrigin(req, url)) {
    return errorResponse(403, 'Cross-site request refused');
  }
  ctx.user = currentUser(req);
  if (!isPublic && !ctx.user) return errorResponse(401, 'Not logged in');
  if (!isPublic && req.method !== 'GET' && req.method !== 'HEAD') {
    // Read the whole body first, then check the session again: a request
    // whose body arrives slowly must not act for an account that was
    // removed or signed out in the meantime.
    const body = await readBody(req, bodyLimit(req.method, url.pathname));
    ctx.req = new Request(req.url, { method: req.method, headers: req.headers, body });
    ctx.user = currentUser(ctx.req);
    if (!ctx.user) return errorResponse(401, 'Not logged in');
  }
  ctx.params = match.params;
  return await match.handler(ctx);
}

function failure(req: Request, url: URL, err: unknown): Response {
  if (err instanceof HttpError) return errorResponse(err.status, err.message, err.fields);
  console.error(`${req.method} ${url.pathname} failed:`, err);
  traceError(err);
  return errorResponse(500, 'Internal error');
}

async function handle(req: Request, socketIp: string): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === '/healthz') return new Response('ok');
  if (!url.pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
    return serveDashboard(url.pathname);
  }

  const forwardedFor = config.trustProxy ? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() : undefined;
  const forwardedProto = config.trustProxy ? req.headers.get('x-forwarded-proto') : null;
  const ctx: Context = {
    req,
    url,
    params: {},
    ip: forwardedFor || socketIp,
    secure: (forwardedProto ?? url.protocol.replace(':', '')) === 'https',
    user: null,
  };

  try {
    const match = router.match(req.method, url.pathname);
    if (!match) return errorResponse(404, 'Not found');
    if ('allowed' in match) return errorResponse(405, 'Method not allowed');
    return await traceRequest(req.method, match.route, () => answer(ctx, match).catch((err) => failure(req, url, err)));
  } catch (err) {
    return failure(req, url, err);
  }
}

console.log(`audiostack-server ${VERSION}`);
startTelemetry({
  engineStatus: () => monitor.engineStatus,
  snapshot: () => monitor.snapshot(),
  stations: listStations,
  icecastCountsKnown: () => listeners.icecastReachable,
});
startAlerts();
monitor.start();
listeners.start();
watchUpdates();
prepareSetupCode();
setInterval(() => {
  purgeExpiredSessions();
  purgeLoginFailures();
  purgeEvents(90 * 86_400_000);
}, 3_600_000);

const server = Bun.serve({
  port: config.port,
  // Saving a station waits for it to come up again, uploads take a while, and
  // the live stream stays open: none of these should be cut off as idle.
  idleTimeout: 255,
  maxRequestBodySize: (config.maxUploadMb + 8) * 1024 * 1024,
  fetch: async (req, srv) => withSecurityHeaders(await handle(req, srv.requestIP(req)?.address ?? '')),
});
console.log(`server: dashboard and API on :${server.port}`);

// Bring the engine and Icecast in line with the database, also after an update.
void applyAll().then((result) => {
  console.log(result ? `server: configuration applied (revision ${result.revision})` : 'server: engine not reachable yet, will apply when it is');
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => void stopTelemetry().finally(() => process.exit(0)));
}
