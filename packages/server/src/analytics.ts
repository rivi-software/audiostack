import {
  parseListClients,
  type Codec,
  type CurrentListener,
  type HistoryRange,
  type ListenerHistory,
  type ListenerSummary,
  type OutputKind,
  type RawListener,
  type Station,
  type Stream,
  type StreamListeners,
} from '@audiostack/shared';
import { clientFamily } from './clients.ts';
import { config } from './config.ts';
import { db, kvSecret } from './db.ts';
import { engine } from './engineClient.ts';
import { posthog } from './posthog.ts';
import { getSettings } from './settings.ts';
import { listStations } from './stations.ts';

interface Tracked {
  key: string;
  stationId: string;
  streamId: string;
  protocol: OutputKind;
  codec: Codec;
  ip: string;
  userAgent: string;
  client: string;
  referrer: string;
  listenerHash: string;
  startedAt: number;
  lastSeenAt: number;
  connectedSec: number;
  /** Database row, null while the session is still shorter than the noise threshold. */
  rowId: number | null;
}

interface OpenRow {
  id: number;
  station_id: string;
  stream_id: string;
  protocol: OutputKind;
  codec: Codec;
  source_key: string;
  listener_hash: string;
  ip: string;
  user_agent: string;
  client: string;
  referrer: string;
  started_at: number;
  last_seen_at: number;
}

const RANGES: Record<HistoryRange, { seconds: number; step: number }> = {
  '1h': { seconds: 3600, step: 60 },
  '24h': { seconds: 86_400, step: 300 },
  '7d': { seconds: 7 * 86_400, step: 3600 },
  '30d': { seconds: 30 * 86_400, step: 14_400 },
};

export function parseRange(value: string | null): HistoryRange {
  return value && value in RANGES ? (value as HistoryRange) : '24h';
}

async function mapLimit<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index] as T);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Listeners of one Icecast mount, null when Icecast itself did not answer. */
async function icecastListeners(mount: string): Promise<RawListener[] | null> {
  try {
    const res = await fetch(`${config.icecast.url}/admin/listclients?mount=${encodeURIComponent(mount)}`, {
      headers: { Authorization: `Basic ${btoa(`admin:${config.icecast.adminPassword}`)}` },
      signal: AbortSignal.timeout(8000),
    });
    // Icecast answers 400 for a mount without a source: nobody can be listening.
    if (res.status === 400 || res.status === 404) return [];
    if (!res.ok) return null;
    return parseListClients(await res.text());
  } catch {
    return null;
  }
}

/**
 * Follows every listener from connect to disconnect.
 *
 * Icecast and the HLS server are polled, and the difference between two polls
 * gives the sessions. Polling keeps analytics off the audio path: if this
 * process is down, listeners notice nothing.
 */
class ListenerTracker {
  private readonly sessions = new Map<string, Tracked>();
  private counts = new Map<string, Map<string, number>>();
  private lastMinute = 0;
  private readonly startedAt = Date.now();
  /** When each station last sent its listener counts to PostHog, by station id. */
  private readonly lastSnapshotAt = new Map<string, number>();
  private salt = '';
  icecastReachable = true;

  start(): void {
    this.salt = kvSecret('listener_salt');
    const rows = db.query('SELECT * FROM listener_sessions WHERE ended_at IS NULL').all() as OpenRow[];
    for (const row of rows) {
      this.sessions.set(row.source_key, {
        key: row.source_key,
        stationId: row.station_id,
        streamId: row.stream_id,
        protocol: row.protocol,
        codec: row.codec,
        ip: row.ip,
        userAgent: row.user_agent,
        client: row.client,
        referrer: row.referrer,
        listenerHash: row.listener_hash,
        startedAt: row.started_at,
        lastSeenAt: row.last_seen_at,
        connectedSec: Math.round((row.last_seen_at - row.started_at) / 1000),
        rowId: row.id,
      });
    }
    void this.loop();
    setInterval(() => this.purge(), 3_600_000);
  }

  private async loop(): Promise<void> {
    for (;;) {
      const started = Date.now();
      try {
        await this.poll();
      } catch (err) {
        console.error('analytics: poll failed:', err);
      }
      const interval = getSettings().analytics.pollIntervalSec * 1000;
      await Bun.sleep(Math.max(1000, interval - (Date.now() - started)));
    }
  }

  private hash(ip: string, userAgent: string, rotateDaily: boolean): string {
    const day = rotateDaily ? new Date().toISOString().slice(0, 10) : '';
    return new Bun.CryptoHasher('sha256').update(`${this.salt}|${day}|${ip}|${userAgent}`).digest('hex').slice(0, 32);
  }

  private properties(session: Tracked, station: Station, stream: Stream | undefined): Record<string, unknown> {
    let referringDomain = '';
    try {
      if (session.referrer) referringDomain = new URL(session.referrer).hostname;
    } catch {
      // Not a URL; leave the domain empty.
    }
    return {
      station_id: session.stationId,
      station_slug: station.slug,
      station_name: station.name,
      stream_id: session.streamId,
      stream_name: stream?.name ?? '',
      protocol: session.protocol,
      codec: session.codec,
      bitrate_kbps: stream?.bitrate ?? 0,
      mount: stream?.mount ?? '',
      player: session.client,
      user_agent: session.userAgent,
      $raw_user_agent: session.userAgent,
      $referrer: session.referrer,
      $referring_domain: referringDomain,
    };
  }

  async poll(): Promise<void> {
    const settings = getSettings();
    const allStations = listStations();
    const stations = allStations.filter((s) => s.enabled);
    const now = Date.now();
    const seen = new Map<string, { raw: RawListener; station: Station; stream: Stream }>();

    const mounts = stations.flatMap((station) =>
      station.streams.filter((s) => s.enabled && s.output === 'icecast').map((stream) => ({ station, stream })),
    );
    const mountResults = await mapLimit(mounts, 8, ({ stream }) => icecastListeners(stream.mount));
    let icecastOk = true;
    mountResults.forEach((listeners, i) => {
      const item = mounts[i];
      if (!item) return;
      if (listeners === null) {
        icecastOk = false;
        return;
      }
      for (const raw of listeners) seen.set(`ice:${item.stream.mount}:${raw.id}`, { raw, ...item });
    });
    this.icecastReachable = icecastOk;

    let hlsOk = true;
    try {
      const report = await engine.hlsSessions();
      for (const station of stations) {
        for (const [streamId, listeners] of Object.entries(report.stations[station.id] ?? {})) {
          const stream = station.streams.find((s) => s.id === streamId);
          if (!stream) continue;
          for (const raw of listeners) seen.set(`hls:${raw.id}`, { raw, station, stream });
        }
      }
    } catch {
      hlsOk = false;
    }

    const insert = db.query(
      `INSERT INTO listener_sessions
         (station_id, stream_id, protocol, codec, source_key, listener_hash, ip, user_agent, client, referrer, started_at, last_seen_at, duration_sec)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    );
    const touch = db.query('UPDATE listener_sessions SET last_seen_at = ?, duration_sec = ?, stream_id = ?, codec = ? WHERE id = ?');
    const close = db.query('UPDATE listener_sessions SET ended_at = ?, last_seen_at = ?, duration_sec = ? WHERE id = ?');
    const halfInterval = Math.round(settings.analytics.pollIntervalSec / 2);

    db.transaction(() => {
      for (const [key, { raw, station, stream }] of seen) {
        let session = this.sessions.get(key);
        if (!session) {
          session = {
            key,
            stationId: station.id,
            streamId: stream.id,
            protocol: stream.output,
            codec: stream.codec,
            ip: raw.ip,
            userAgent: raw.userAgent,
            client: clientFamily(raw.userAgent),
            referrer: raw.referrer,
            listenerHash: this.hash(raw.ip, raw.userAgent, station.posthog.rotateIdsDaily),
            startedAt: now - raw.connectedSec * 1000,
            lastSeenAt: now,
            connectedSec: raw.connectedSec,
            rowId: null,
          };
          this.sessions.set(key, session);
        } else {
          session.lastSeenAt = now;
          session.connectedSec = Math.max(session.connectedSec, raw.connectedSec, Math.round((now - session.startedAt) / 1000));
          // An HLS player may move to another rendition within one session.
          session.streamId = stream.id;
          session.codec = stream.codec;
        }

        if (session.rowId === null) {
          // Pre-loaders and crawlers connect for a moment; they are not listeners.
          if (session.connectedSec < settings.analytics.minSessionSec) continue;
          const row = insert.get(
            session.stationId,
            session.streamId,
            session.protocol,
            session.codec,
            key,
            session.listenerHash,
            session.ip,
            session.userAgent,
            session.client,
            session.referrer,
            session.startedAt,
            now,
            session.connectedSec,
          ) as { id: number };
          session.rowId = row.id;
          posthog.capture(station, 'listener_session_started', session.listenerHash, this.properties(session, station, stream), {
            ip: session.ip,
            time: new Date(session.startedAt),
          });
        } else {
          touch.run(now, session.connectedSec, session.streamId, session.codec, session.rowId);
        }
      }

      for (const [key, session] of this.sessions) {
        if (seen.has(key)) continue;
        // If the source could not be asked, nothing is known about its listeners.
        if (session.protocol === 'icecast' ? !icecastOk : !hlsOk) continue;
        this.sessions.delete(key);
        if (session.rowId === null) continue;
        // The listener left somewhere between the last two polls.
        const duration = session.connectedSec + halfInterval;
        const endedAt = Math.min(now, session.lastSeenAt + halfInterval * 1000);
        close.run(endedAt, session.lastSeenAt, duration, session.rowId);
        // A station that was just switched off still reports its last listeners. A deleted one has nowhere to report to.
        const station = allStations.find((s) => s.id === session.stationId);
        if (!station) continue;
        const stream = station.streams.find((s) => s.id === session.streamId);
        posthog.capture(
          station,
          'listener_session_ended',
          session.listenerHash,
          { ...this.properties(session, station, stream), duration_seconds: duration },
          { ip: session.ip, time: new Date(endedAt) },
        );
      }
    })();

    // Current listeners per stream, including the ones too new to be a session yet.
    const counts = new Map<string, Map<string, number>>();
    for (const station of stations) {
      const perStream = new Map<string, number>();
      for (const stream of station.streams) if (stream.enabled) perStream.set(stream.id, 0);
      counts.set(station.id, perStream);
    }
    for (const { station, stream } of seen.values()) {
      const perStream = counts.get(station.id);
      perStream?.set(stream.id, (perStream.get(stream.id) ?? 0) + 1);
    }
    this.counts = counts;

    const known = (stream: Stream) => (stream.output === 'icecast' ? icecastOk : hlsOk);

    const minute = Math.floor(now / 60_000);
    if (minute !== this.lastMinute) {
      this.lastMinute = minute;
      const write = db.query('INSERT OR REPLACE INTO listener_stats (time, station_id, stream_id, listeners) VALUES (?, ?, ?, ?)');
      db.transaction(() => {
        for (const station of stations) {
          for (const stream of station.streams) {
            if (!stream.enabled || !known(stream)) continue;
            write.run(minute * 60, station.id, stream.id, counts.get(station.id)?.get(stream.id) ?? 0);
          }
        }
      })();
    }

    for (const station of stations) {
      const snapshotEvery = station.posthog.snapshotIntervalMin * 60_000;
      if (snapshotEvery <= 0 || now - (this.lastSnapshotAt.get(station.id) ?? this.startedAt) < snapshotEvery) continue;
      this.lastSnapshotAt.set(station.id, now);
      const base = { station_id: station.id, station_slug: station.slug, station_name: station.name };
      let total = 0;
      let complete = true;
      for (const stream of station.streams) {
        if (!stream.enabled) continue;
        if (!known(stream)) {
          complete = false;
          continue;
        }
        const listeners = counts.get(station.id)?.get(stream.id) ?? 0;
        total += listeners;
        posthog.capture(station, 'listeners_snapshot', `station:${station.slug}`, {
          ...base,
          scope: 'stream',
          stream_id: stream.id,
          stream_name: stream.name,
          protocol: stream.output,
          codec: stream.codec,
          bitrate_kbps: stream.bitrate,
          listeners,
        });
      }
      if (complete) posthog.capture(station, 'listeners_snapshot', `station:${station.slug}`, { ...base, scope: 'station', listeners: total });
    }
  }

  /** Current listeners per station id, for the live snapshot. */
  liveCounts(): Record<string, { total: number; streams: StreamListeners[] }> {
    const out: Record<string, { total: number; streams: StreamListeners[] }> = {};
    for (const [stationId, perStream] of this.counts) {
      const streams = [...perStream].map(([streamId, listeners]) => ({ streamId, listeners }));
      out[stationId] = { total: streams.reduce((sum, s) => sum + s.listeners, 0), streams };
    }
    return out;
  }

  current(): CurrentListener[] {
    const now = Date.now();
    return [...this.sessions.values()]
      .map((s) => ({
        stationId: s.stationId,
        streamId: s.streamId,
        protocol: s.protocol,
        codec: s.codec,
        ip: s.ip,
        userAgent: s.userAgent,
        client: s.client,
        connectedSec: Math.max(s.connectedSec, Math.round((now - s.startedAt) / 1000)),
      }))
      .sort((a, b) => b.connectedSec - a.connectedSec);
  }

  history(range: HistoryRange, stationId: string | null): ListenerHistory {
    const { seconds, step } = RANGES[range];
    const nowSec = Math.floor(Date.now() / 1000);
    const end = Math.floor(nowSec / step) * step;
    const start = end - seconds + step;
    const buckets: number[] = [];
    for (let t = start; t <= end; t += step) buckets.push(t);
    const index = new Map(buckets.map((t, i) => [t, i]));

    // One station: a line per stream. All stations: a line per station (sum of its streams).
    const rows = (
      stationId
        ? db
            .query(
              `SELECT (time / ?1) * ?1 AS bucket, station_id, stream_id, AVG(listeners) AS value
               FROM listener_stats WHERE time >= ?2 AND station_id = ?3 GROUP BY bucket, stream_id`,
            )
            .all(step, start, stationId)
        : db
            .query(
              `SELECT (time / ?1) * ?1 AS bucket, station_id, NULL AS stream_id, AVG(total) AS value
               FROM (SELECT time, station_id, SUM(listeners) AS total FROM listener_stats WHERE time >= ?2 GROUP BY time, station_id)
               GROUP BY bucket, station_id`,
            )
            .all(step, start)
    ) as { bucket: number; station_id: string; stream_id: string | null; value: number }[];

    const series = new Map<string, ListenerHistory['series'][number]>();
    for (const row of rows) {
      const key = `${row.station_id}:${row.stream_id ?? ''}`;
      let line = series.get(key);
      if (!line) {
        line = { stationId: row.station_id, streamId: row.stream_id, values: new Array<number>(buckets.length).fill(0) };
        series.set(key, line);
      }
      const i = index.get(row.bucket);
      if (i !== undefined) line.values[i] = Math.round(row.value * 10) / 10;
    }
    return { range, stepSec: step, times: buckets.map((t) => new Date(t * 1000).toISOString()), series: [...series.values()] };
  }

  summary(range: HistoryRange, stationId: string | null): ListenerSummary {
    const sinceMs = Date.now() - RANGES[range].seconds * 1000;
    const sinceSec = Math.floor(sinceMs / 1000);
    const filter = stationId ? 'AND station_id = ?2' : '';
    const args = stationId ? [sinceMs, stationId] : [sinceMs];
    const statArgs = stationId ? [sinceSec, stationId] : [sinceSec];

    const totals = db
      .query(
        `SELECT COUNT(*) AS sessions, COUNT(DISTINCT listener_hash) AS listeners, COALESCE(SUM(duration_sec), 0) AS seconds
         FROM listener_sessions WHERE started_at >= ?1 ${filter}`,
      )
      .get(...args) as { sessions: number; listeners: number; seconds: number };
    const peak = db
      .query(`SELECT time, SUM(listeners) AS total FROM listener_stats WHERE time >= ?1 ${filter} GROUP BY time ORDER BY total DESC, time DESC LIMIT 1`)
      .get(...statArgs) as { time: number; total: number } | null;
    const clients = db
      .query(
        `SELECT client, COUNT(*) AS sessions, COALESCE(SUM(duration_sec), 0) AS seconds
         FROM listener_sessions WHERE started_at >= ?1 ${filter} GROUP BY client ORDER BY sessions DESC LIMIT 12`,
      )
      .all(...args) as { client: string; sessions: number; seconds: number }[];
    const streams = db
      .query(
        `SELECT station_id, stream_id, COUNT(*) AS sessions, COALESCE(SUM(duration_sec), 0) AS seconds
         FROM listener_sessions WHERE started_at >= ?1 ${filter} GROUP BY station_id, stream_id ORDER BY seconds DESC`,
      )
      .all(...args) as { station_id: string; stream_id: string; sessions: number; seconds: number }[];

    const hours = (seconds: number) => Math.round((seconds / 3600) * 10) / 10;
    return {
      range,
      sessions: totals.sessions,
      uniqueListeners: totals.listeners,
      listeningHours: hours(totals.seconds),
      avgSessionSec: totals.sessions > 0 ? Math.round(totals.seconds / totals.sessions) : 0,
      peakListeners: peak?.total ?? 0,
      peakAt: peak && peak.total > 0 ? new Date(peak.time * 1000).toISOString() : null,
      topClients: clients.map((c) => ({ client: c.client, sessions: c.sessions, hours: hours(c.seconds) })),
      byStream: streams.map((s) => ({ stationId: s.station_id, streamId: s.stream_id, sessions: s.sessions, hours: hours(s.seconds) })),
    };
  }

  private purge(): void {
    const days = getSettings().analytics.retentionDays;
    const cutoffMs = Date.now() - days * 86_400_000;
    db.query('DELETE FROM listener_sessions WHERE ended_at IS NOT NULL AND started_at < ?').run(cutoffMs);
    db.query('DELETE FROM listener_stats WHERE time < ?').run(Math.floor(cutoffMs / 1000));
  }
}

export const listeners = new ListenerTracker();
