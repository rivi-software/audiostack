import { join } from 'node:path';
import type { HlsSessionsReport, RawListener } from '@audiostack/shared';
import { config } from './config.ts';
import type { Engine } from './engine.ts';
import type { ListenerLimits } from './limits.ts';

interface Session {
  id: string;
  stationId: string;
  streamId: string;
  ip: string;
  userAgent: string;
  referrer: string;
  firstSeen: number;
  lastSeen: number;
}

/** A listener that stops fetching playlists for this long has left. */
const SESSION_TTL_MS = 40_000;

const CONTENT_TYPES: Record<string, string> = {
  m3u8: 'application/vnd.apple.mpegurl',
  ts: 'video/mp2t',
  aac: 'audio/aac',
  mp3: 'audio/mpeg',
  m4s: 'video/iso.segment',
  mp4: 'audio/mp4',
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Origin, Accept',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range',
};

function randomSid(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 20);
}

/** The station has reached its listener limit. Players may try again later. */
function stationFull(): Response {
  return new Response('Station is full', { status: 503, headers: { ...CORS, 'Cache-Control': 'no-store', 'Retry-After': '30' } });
}

/**
 * Serves HLS playlists and segments, and counts who is listening.
 *
 * HLS has no connection to count, so a listener is a session: the master
 * playlist hands every player its own `sid`, which comes back on each
 * rendition playlist request and acts as a heartbeat.
 *
 * A station with a listener limit starts no new session once it is full.
 * Sessions that exist go on.
 */
export class HlsServer {
  private readonly sessions = new Map<string, Session>();

  constructor(
    private readonly engine: Engine,
    private readonly limits: ListenerLimits,
  ) {}

  start(): void {
    const server = Bun.serve({
      port: config.hlsPort,
      fetch: (req, srv) => this.handle(req, srv.requestIP(req)?.address ?? ''),
    });
    setInterval(() => this.expire(), 5000);
    console.log(`hls: serving on :${server.port}`);
  }

  private expire(): void {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [key, session] of this.sessions) {
      if (session.lastSeen < cutoff) this.sessions.delete(key);
    }
  }

  /** The session with this key, unless its listener has left. */
  private live(key: string): Session | undefined {
    const session = this.sessions.get(key);
    if (session && session.lastSeen < Date.now() - SESSION_TTL_MS) {
      this.sessions.delete(key);
      return undefined;
    }
    return session;
  }

  /** Listeners of a station right now. */
  sessionCount(stationId: string): number {
    const cutoff = Date.now() - SESSION_TTL_MS;
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.stationId === stationId && session.lastSeen >= cutoff) count += 1;
    }
    return count;
  }

  /** Answer one request. `socketIp` is the address it came from, unless a proxy names another. */
  async handle(req: Request, socketIp: string): Promise<Response> {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405, headers: CORS });

    const url = new URL(req.url);
    if (url.pathname === '/healthz') return new Response('ok');

    // /hls/<slug>/<file>, or the short form /hls/<slug>.m3u8 for the master playlist.
    const match = /^\/hls\/([a-z0-9-]+)(?:\/([A-Za-z0-9_.-]+)|\.m3u8)$/.exec(url.pathname);
    if (!match) return new Response('Not found', { status: 404, headers: CORS });
    const station = this.engine.stationBySlug(match[1] ?? '');
    const file = match[2] ?? 'master.m3u8';
    const ext = file.split('.').pop() ?? '';
    const type = CONTENT_TYPES[ext];
    if (!station || !type || file.startsWith('.')) return new Response('Not found', { status: 404, headers: CORS });

    const path = join(this.engine.hlsDir(station.id), file);
    const disk = Bun.file(path);
    if (!(await disk.exists())) {
      // During a station restart the playlists are briefly missing; players retry.
      return new Response('Not available', { status: 404, headers: { ...CORS, 'Cache-Control': 'no-store', 'Retry-After': '2' } });
    }

    if (ext !== 'm3u8') {
      // Segment names are unique, so they can be cached for as long as they exist.
      return new Response(req.method === 'HEAD' ? null : disk, {
        headers: { ...CORS, 'Content-Type': type, 'Content-Length': String(disk.size), 'Cache-Control': 'public, max-age=600, immutable' },
      });
    }

    const requestedSid = url.searchParams.get('sid') ?? '';
    const sid = /^[A-Za-z0-9_-]{8,40}$/.test(requestedSid) ? requestedSid : '';

    if (file === 'master.m3u8') {
      const own = sid || randomSid();
      // A full station says so here, before the player asks for a rendition.
      if (station.maxListeners > 0 && !this.live(`${station.id}:${own}`)) {
        await this.limits.refresh(station);
        if (!this.limits.hasRoom(station)) {
          this.limits.turnedAway(station);
          return stationFull();
        }
      }
      const body = (await disk.text())
        .split('\n')
        .map((line) => (line.trim() !== '' && !line.startsWith('#') ? `${line.trim()}?sid=${own}` : line))
        .join('\n');
      return new Response(req.method === 'HEAD' ? null : body, {
        headers: { ...CORS, 'Content-Type': type, 'Cache-Control': 'no-store' },
      });
    }

    const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    const ip = forwarded || socketIp;
    const userAgent = req.headers.get('user-agent') ?? '';
    const key = sid ? `${station.id}:${sid}` : `${station.id}:anon:${Bun.hash(`${ip}|${userAgent}`).toString(36)}`;
    if (station.maxListeners > 0 && !this.live(key)) {
      await this.limits.refresh(station);
      // From here to the new session nothing is awaited, so two players
      // cannot both take the last place.
      if (!this.live(key) && !this.limits.hasRoom(station)) {
        this.limits.turnedAway(station);
        return stationFull();
      }
    }
    const now = Date.now();
    const session = this.live(key);
    const streamId = file.replace(/^v_/, '').replace(/\.m3u8$/, '');
    if (session) {
      session.lastSeen = now;
      session.streamId = streamId;
    } else {
      this.sessions.set(key, {
        id: key,
        stationId: station.id,
        streamId,
        ip,
        userAgent,
        referrer: req.headers.get('referer') ?? req.headers.get('origin') ?? '',
        firstSeen: now,
        lastSeen: now,
      });
    }

    return new Response(req.method === 'HEAD' ? null : disk, {
      headers: { ...CORS, 'Content-Type': type, 'Cache-Control': 'no-cache, max-age=1' },
    });
  }

  report(): HlsSessionsReport {
    this.expire();
    const now = Date.now();
    const stations: HlsSessionsReport['stations'] = {};
    for (const session of this.sessions.values()) {
      const listener: RawListener = {
        id: session.id,
        ip: session.ip,
        userAgent: session.userAgent,
        referrer: session.referrer,
        connectedSec: Math.round((now - session.firstSeen) / 1000),
      };
      const byStream = (stations[session.stationId] ??= {});
      (byStream[session.streamId] ??= []).push(listener);
    }
    return { stations };
  }
}
