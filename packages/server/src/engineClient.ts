import type { ApplyResult, EngineState, EngineStatus, HlsSessionsReport } from '@audiostack/shared';
import { config } from './config.ts';
import { traceCall } from './telemetry.ts';

export class EngineError extends Error {
  constructor(
    message: string,
    /** HTTP status of the engine's answer, 0 when it could not be reached. */
    readonly status: number,
  ) {
    super(message);
  }
}

async function call(method: string, path: string, body?: unknown, timeoutMs = 10_000): Promise<Response> {
  let res: Response;
  try {
    res = await traceCall('engine', method, path, () =>
      fetch(`${config.engine.url}${path}`, {
        method,
        headers: { Authorization: `Bearer ${config.engine.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      }),
    );
  } catch (err) {
    throw new EngineError(`The engine cannot be reached (${err instanceof Error ? err.message : String(err)})`, 0);
  }
  return res;
}

async function callJson<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
  const res = await call(method, path, body, timeoutMs);
  const data = (await res.json().catch(() => null)) as (T & { error?: string; message?: string }) | null;
  if (!res.ok) throw new EngineError(data?.error ?? data?.message ?? `The engine answered with HTTP ${res.status}`, res.status);
  return data as T;
}

interface ActionResult {
  ok: boolean;
  message: string;
}

/** Client for the engine's internal API. */
export const engine = {
  status: () => callJson<EngineStatus>('GET', '/status', undefined, 4000),
  // Applying waits for stations to come up (and for a rollback if one does not).
  apply: (state: EngineState) => callJson<ApplyResult>('PUT', '/state', state, 180_000),
  restart: (id: string) => callJson<ActionResult>('POST', `/stations/${id}/restart`, undefined, 120_000),
  setSource: (id: string, source: string) => callJson<ActionResult>('POST', `/stations/${id}/source`, { source }),
  metadata: (id: string, title: string, artist: string) => callJson<ActionResult>('POST', `/stations/${id}/metadata`, { title, artist }),
  reloadFallback: (id: string) => callJson<ActionResult>('POST', `/stations/${id}/reload-fallback`),
  logs: (id: string) => callJson<{ lines: string[] }>('GET', `/stations/${id}/logs`),
  script: async (id: string) => (await call('GET', `/stations/${id}/script`)).text(),
  hlsSessions: () => callJson<HlsSessionsReport>('GET', '/hls/sessions', undefined, 5000),
};
