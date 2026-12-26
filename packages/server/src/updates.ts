import type { UpdateJob, UpdateJobKind, UpdateRequest, UpdateStatus } from '@audiostack/shared';
import { config } from './config.ts';
import { kvGet, kvSet } from './db.ts';
import { recordEvent } from './events.ts';
import { HttpError } from './http.ts';
import { traceCall } from './telemetry.ts';

/** Client for the updater service, and the events that updates leave behind. */

async function call(method: string, path: string, body?: unknown): Promise<UpdateStatus> {
  let res: Response;
  try {
    res = await traceCall('updater', method, path, () =>
      fetch(`${config.updater.url}${path}`, {
        method,
        headers: { Authorization: `Bearer ${config.updater.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      }),
    );
  } catch {
    throw new HttpError(503, 'The updater service is not running');
  }
  const data = (await res.json().catch(() => null)) as (UpdateStatus & { error?: string }) | null;
  if (!res.ok || !data) throw new HttpError(res.status === 401 ? 502 : res.status >= 500 ? 502 : res.status, data?.error ?? `The updater answered with HTTP ${res.status}`);
  return data;
}

function unavailable(reason: string): UpdateStatus {
  return { available: false, reason, mode: null, version: null, registry: null, services: [], releases: [], job: null };
}

export async function updateStatus(): Promise<UpdateStatus> {
  try {
    return await call('GET', '/status');
  } catch (err) {
    const message = err instanceof HttpError ? err.message : String(err);
    return unavailable(
      message === 'The updater service is not running'
        ? 'The updater service is not running. It comes with docker-compose.yml; after updating that file, run "docker compose up -d" on the server once.'
        : message,
    );
  }
}

export async function startUpdate(kind: UpdateJobKind, request: UpdateRequest, username: string): Promise<UpdateStatus> {
  const version = typeof request.version === 'string' && request.version ? request.version : undefined;
  const status = await call('POST', kind === 'apply' ? '/apply' : '/check', version ? { version } : {});
  if (kind === 'apply' && status.job) {
    recordEvent(null, 'info', 'update_started', `Update to version ${status.job.version} started by ${username}`);
  }
  return status;
}

const RECORDED = 'updates.recordedJob';

/** Writes an event for an update that finished and has no event yet. */
export function recordFinishedUpdate(job: UpdateJob | null): void {
  if (!job || job.kind !== 'apply' || job.state === 'running' || kvGet(RECORDED) === job.id) return;
  kvSet(RECORDED, job.id);
  if (job.state === 'succeeded') {
    const services = job.result?.changes.map((c) => c.service) ?? [];
    recordEvent(null, 'info', 'update_finished', `Updated to version ${job.version}${services.length ? ` (restarted: ${services.join(', ')})` : ', nothing had changed'}`);
  } else {
    recordEvent(null, 'error', 'update_failed', `Update to version ${job.version} failed: ${job.error ?? 'unknown error'}${job.rolledBack ? ' The previous version runs again.' : ''}`);
  }
}

/**
 * An update restarts this controller, usually before the update has
 * finished. So the outcome is looked up now and then, and after a start.
 */
export function watchUpdates(): void {
  const look = () => {
    void call('GET', '/status')
      .then((status) => recordFinishedUpdate(status.job))
      .catch(() => undefined);
  };
  setTimeout(look, 15_000);
  setInterval(look, 60_000);
}
