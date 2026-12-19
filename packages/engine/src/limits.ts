import { timingSafeEqual } from 'node:crypto';
import {
  LISTENER_CHECK_ALLOW,
  LISTENER_CHECK_REFUSE,
  parseStatsListeners,
  stationIcecastListeners,
  type EngineStatus,
  type Station,
} from '@audiostack/shared';
import type { Engine } from './engine.ts';

/** Icecast is asked for its listener counts at most this often. */
const COUNTS_MAX_AGE_MS = 1000;
/** A listener who was let in shows up in Icecast's counts within this time. */
const SETTLE_MS = 1500;
/** Counts that could not be renewed are trusted for this long. */
const COUNTS_EXPIRE_MS = 15_000;
/** Icecast waits 2 seconds for an answer about a listener; reading its counts must take less. */
const READ_TIMEOUT_MS = 1000;
const LOG_EVERY_MS = 60_000;

export interface ListenerSources {
  /**
   * Icecast's listener counts, by mount or emergency copy (see
   * parseStatsListeners). Null when Icecast cannot be asked.
   */
  icecastCounts(): Promise<Map<string, number> | null>;
  /** HLS sessions of a station right now. */
  hlsSessions(stationId: string): number;
  now?: () => number;
}

/** Reads Icecast's listener counts with the admin account the controller passed along. */
export function icecastCountsReader(engine: Engine): ListenerSources['icecastCounts'] {
  return async () => {
    const { host, port, adminUser, adminPassword } = engine.icecast;
    if (!adminUser || !adminPassword) return null;
    const res = await fetch(`http://${host}:${port}/admin/stats`, {
      headers: { Authorization: `Basic ${Buffer.from(`${adminUser}:${adminPassword}`).toString('base64')}` },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    return res.ok ? parseStatsListeners(await res.text()) : null;
  };
}

/**
 * Holds stations to their listener limit.
 *
 * A limit covers everything a station sends out: all its Icecast mounts and
 * HLS together. HLS listeners are sessions this process keeps itself. Icecast
 * counts its own listeners, and asks here before it lets one more in.
 *
 * Usage: await refresh(), then decide and act on the decision without
 * awaiting anything in between, so that two listeners cannot take the same
 * last place.
 *
 * When Icecast's count is unknown its listeners are let in: a limit must not
 * be what keeps people out of a station that has room.
 */
export class ListenerLimits {
  private counts: { at: number; listeners: Map<string, number> } | null = null;
  private attemptedAt = Number.NEGATIVE_INFINITY;
  private refreshing: Promise<void> | null = null;
  /** Icecast listeners let in so recently that Icecast's counts may not include them yet. */
  private settling: { stationId: string; at: number }[] = [];
  private readonly refused = new Map<string, number>();
  private readonly loggedAt = new Map<string, number>();
  private icecastKnown: boolean | null = null;
  private readonly now: () => number;

  constructor(private readonly sources: ListenerSources) {
    this.now = sources.now ?? Date.now;
  }

  /** Bring the listener counts a decision about this station needs up to date. */
  async refresh(station: Station): Promise<void> {
    if (!station.streams.some((s) => s.output === 'icecast')) return;
    if (!this.refreshing) {
      if (this.now() - this.attemptedAt < COUNTS_MAX_AGE_MS) return;
      this.refreshing = this.read().finally(() => {
        this.refreshing = null;
      });
    }
    await this.refreshing;
  }

  private async read(): Promise<void> {
    const at = this.now();
    this.attemptedAt = at;
    const listeners = await this.sources.icecastCounts().catch(() => null);
    if (listeners) {
      this.counts = { at, listeners };
      // Whoever was let in long enough before these counts were taken is in them.
      this.settling = this.settling.filter((entry) => entry.at + SETTLE_MS > at);
    } else if (this.counts && at - this.counts.at > COUNTS_EXPIRE_MS) {
      this.counts = null;
      this.settling = [];
    }
    const known = this.counts !== null;
    if (known !== this.icecastKnown) {
      if (!known) console.warn("limits: cannot read Icecast's listener counts; its listeners are let in uncounted until that works");
      else if (this.icecastKnown === false) console.log("limits: reading Icecast's listener counts again");
      this.icecastKnown = known;
    }
  }

  /** Listeners of a station right now, as far as known. */
  count(station: Station): number {
    const icecast = this.counts ? stationIcecastListeners(station, this.counts.listeners) : 0;
    const settling = this.settling.filter((entry) => entry.stationId === station.id).length;
    return icecast + settling + this.sources.hlsSessions(station.id);
  }

  hasRoom(station: Station): boolean {
    return station.maxListeners <= 0 || this.count(station) < station.maxListeners;
  }

  /** Icecast is about to let a listener onto a mount of this station. Returns whether it may. */
  admitIcecast(station: Station): boolean {
    if (station.maxListeners <= 0 || this.counts === null) return true;
    if (!this.hasRoom(station)) {
      this.turnedAway(station);
      return false;
    }
    this.settling.push({ stationId: station.id, at: this.now() });
    return true;
  }

  /** Record that a listener found the station full. */
  turnedAway(station: Station): void {
    this.refused.set(station.id, (this.refused.get(station.id) ?? 0) + 1);
    const now = this.now();
    if (now - (this.loggedAt.get(station.id) ?? Number.NEGATIVE_INFINITY) < LOG_EVERY_MS) return;
    this.loggedAt.set(station.id, now);
    console.log(`limits: ${station.slug} is full (${this.count(station)} of ${station.maxListeners} listeners), turning new listeners away`);
  }

  /** Add how many listeners each station turned away to a status report. */
  annotate(status: EngineStatus): EngineStatus {
    for (const runtime of status.stations) runtime.refusedListeners = this.refused.get(runtime.stationId) ?? 0;
    return status;
  }
}

/**
 * Answer Icecast, which asks before it lets a listener onto a mount of a
 * station with a listener limit. It posts a form: action=listener_add, mount,
 * client, ip and more.
 *
 * Only the refusal keeps a listener out. Whatever else Icecast gets back, an
 * error included, lets them in (see listenerCheckLines in the shared package).
 */
export async function answerListenerCheck(req: Request, engine: Pick<Engine, 'listenerCheck' | 'stationByMount'>, limits: ListenerLimits): Promise<Response> {
  const account = engine.listenerCheck;
  const given = Buffer.from(req.headers.get('authorization') ?? '');
  const expected = Buffer.from(account ? `Basic ${Buffer.from(`${account.username}:${account.password}`).toString('base64')}` : '');
  if (req.method !== 'POST' || !account || given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return new Response('Unauthorized', { status: 401 });
  }
  const form = new URLSearchParams(await req.text());
  // Icecast appends the listener's query string to the mount.
  const mount = (form.get('mount') ?? '').split('?')[0] ?? '';
  const station = engine.stationByMount(mount);
  let admit = true;
  if (form.get('action') === 'listener_add' && station && station.maxListeners > 0) {
    await limits.refresh(station);
    admit = limits.admitIcecast(station);
  }
  return new Response(admit ? 'ok' : 'full', { headers: admit ? LISTENER_CHECK_ALLOW : LISTENER_CHECK_REFUSE });
}
