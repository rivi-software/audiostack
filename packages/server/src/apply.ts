import { mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { generateIcecastConfig, ICECAST_PATHS, LISTENER_CHECK_PATH, type ApplyResult, type EngineState, type Station } from '@audiostack/shared';
import { config } from './config.ts';
import { kvGet, kvSet, kvSecret } from './db.ts';
import { engine } from './engineClient.ts';
import { recordEvent } from './events.ts';
import { listStations } from './stations.ts';

let revision = Number(kvGet('revision') ?? '0');
let chain: Promise<unknown> = Promise.resolve();
let readyCopies = new Set<string>();
let lastIcecastXml: string | null = null;
/** Last refusal reported per station, so the same one is logged once. */
const reportedRejections = new Map<string, string>();

export function currentRevision(): number {
  return revision;
}

const ICECAST_ADMIN_USER = 'admin';

/**
 * The account Icecast uses when it asks the engine whether a station with a
 * listener limit has room. Both get it from here: Icecast in icecast.xml, the
 * engine with its state.
 */
function listenerCheckAccount(): { username: string; password: string } {
  return { username: 'icecast', password: kvSecret('listener_check_password') };
}

/**
 * Write icecast.xml if its content changed. The Icecast container notices the
 * new file and reloads itself.
 */
export async function writeIcecastConfig(stations: Station[] = listStations()): Promise<void> {
  const xml = generateIcecastConfig(
    stations,
    {
      hostname: config.icecast.hostname,
      port: 8000,
      sourcePassword: config.icecast.sourcePassword,
      relayPassword: config.icecast.relayPassword,
      adminUser: ICECAST_ADMIN_USER,
      adminPassword: config.icecast.adminPassword,
      maxClients: config.icecast.maxClients,
      trustedProxies: config.icecast.trustedProxies,
      // Icecast reaches the engine at the same address as this controller does.
      listenerCheck: { url: `${config.engine.url}${LISTENER_CHECK_PATH}`, ...listenerCheckAccount() },
      paths: ICECAST_PATHS,
    },
    readyCopies,
  );
  const path = join(config.icecastConfigDir, 'icecast.xml');
  if (lastIcecastXml === null) {
    const file = Bun.file(path);
    lastIcecastXml = (await file.exists()) ? await file.text() : '';
  }
  if (xml === lastIcecastXml) return;
  try {
    await mkdir(config.icecastConfigDir, { recursive: true });
    await Bun.write(`${path}.tmp`, xml);
    await rename(`${path}.tmp`, path);
    lastIcecastXml = xml;
    console.log('apply: icecast.xml updated');
  } catch (err) {
    console.error('apply: could not write icecast.xml:', err);
  }
}

let copiesTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * The engine reports which emergency copies exist; mounts only refer to those.
 * Copies become ready one after another, and every new icecast.xml makes
 * Icecast reload (which refuses new connections for an instant), so the
 * changes of a few seconds are written as one.
 */
export function setReadyFallbackCopies(names: string[]): void {
  const next = new Set(names);
  if (next.size === readyCopies.size && names.every((n) => readyCopies.has(n))) return;
  readyCopies = next;
  if (copiesTimer) clearTimeout(copiesTimer);
  copiesTimer = setTimeout(() => {
    copiesTimer = null;
    void writeIcecastConfig();
  }, 5000);
}

async function doApply(): Promise<ApplyResult | null> {
  const stations = listStations();
  revision += 1;
  kvSet('revision', String(revision));
  const state: EngineState = {
    revision,
    icecast: {
      host: config.icecast.host,
      port: config.icecast.port,
      sourcePassword: config.icecast.sourcePassword,
      adminUser: ICECAST_ADMIN_USER,
      adminPassword: config.icecast.adminPassword,
    },
    listenerCheck: listenerCheckAccount(),
    stations,
  };

  let result: ApplyResult | null = null;
  try {
    result = await engine.apply(state);
  } catch (err) {
    console.warn(`apply: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (result) {
    for (const item of result.results) {
      const station = stations.find((s) => s.id === item.stationId);
      if (item.action === 'rejected') {
        const error = item.error ?? 'unknown error';
        if (reportedRejections.get(item.stationId) !== error) {
          reportedRejections.set(item.stationId, error);
          recordEvent(item.stationId, 'error', 'config_rejected', `The engine refused the new configuration: ${error}`.slice(0, 1200));
        }
        continue;
      }
      reportedRejections.delete(item.stationId);
      if (item.action === 'started') recordEvent(item.stationId, 'info', 'config_applied', 'Station started');
      if (item.action === 'restarted') recordEvent(item.stationId, 'info', 'config_applied', 'Station restarted with a new configuration');
      if (item.action === 'stopped' && station) recordEvent(item.stationId, 'info', 'config_applied', 'Station stopped');
    }
  }
  await writeIcecastConfig(stations);
  return result;
}

/**
 * Push the whole configuration to the engine and Icecast.
 * Calls run one after another. Returns null when the engine is unreachable;
 * the monitor pushes again once it is back.
 */
export function applyAll(): Promise<ApplyResult | null> {
  const run = chain.then(doApply, doApply);
  chain = run.catch(() => null);
  return run;
}
