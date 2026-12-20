import { timingSafeEqual } from 'node:crypto';
import { isValidVersion, type UpdateJobKind, type UpdateMode, type UpdateStatus } from '@audiostack/shared';
import { config } from './config.ts';
import { releases } from './github.ts';
import { JobBusyError, latestJob, startJob } from './jobs.ts';
import { discoverProject, isImagesMode, serviceVersions } from './project.ts';

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

function authorized(req: Request): boolean {
  const given = Buffer.from(req.headers.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${config.token}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const mode = (): UpdateMode => (isImagesMode() ? 'images' : 'source');

export async function status(): Promise<UpdateStatus> {
  let reason: string | null = config.enabled ? null : 'Updates from the dashboard are turned off: WEB_UPDATES is false in .env.';
  let services: UpdateStatus['services'] = [];
  let job: UpdateStatus['job'] = null;
  try {
    const project = await discoverProject();
    [services, job] = await Promise.all([serviceVersions(project.name), latestJob()]);
  } catch (err) {
    reason ??= `The updater cannot use Docker: ${err instanceof Error ? err.message : String(err)}`;
  }
  return {
    available: reason === null,
    reason,
    mode: mode(),
    version: config.version,
    registry: config.registry || null,
    services,
    releases: await releases(),
    job,
  };
}

async function start(req: Request, kind: UpdateJobKind): Promise<Response> {
  if (!config.enabled) return json({ error: 'Updates from the dashboard are turned off: WEB_UPDATES is false in .env.' }, 403);
  const body = (await req.json().catch(() => ({}))) as { version?: unknown };
  const fallback = mode() === 'images' ? config.version : 'main';
  const version = typeof body.version === 'string' && body.version !== '' ? body.version : fallback;
  if (!isValidVersion(version, mode())) {
    return json({ error: mode() === 'images' ? `"${version}" is not a version: use main, latest, a release such as v1.2.0, or sha-<12 hex>` : `"${version}" is not a version: use main or a release such as v1.2.0` }, 400);
  }
  try {
    await startJob(kind, version, mode());
  } catch (err) {
    if (err instanceof JobBusyError) return json({ error: err.message }, 409);
    console.error(`updater: starting a ${kind} failed:`, err);
    return json({ error: `Could not start: ${err instanceof Error ? err.message : String(err)}` }, 500);
  }
  console.log(`updater: ${kind} for version ${version} started`);
  return json(await status());
}

export async function handle(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (path === '/health') return json({ ok: true });
  if (!authorized(req)) return json({ error: 'Unauthorized' }, 401);
  try {
    if (req.method === 'GET' && path === '/status') return json(await status());
    if (req.method === 'POST' && path === '/check') return await start(req, 'check');
    if (req.method === 'POST' && path === '/apply') return await start(req, 'apply');
  } catch (err) {
    console.error(`updater: ${req.method} ${path} failed:`, err);
    return json({ error: 'Internal error' }, 500);
  }
  return json({ error: 'Not found' }, 404);
}
