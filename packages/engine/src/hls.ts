import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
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
  /** The client address group, see addressGroup(). */
  group: string;
  userAgent: string;
  referrer: string;
  firstSeen: number;
  lastSeen: number;
}

/** A listener that stops fetching playlists for this long has left. */
const SESSION_TTL_MS = 40_000;

/**
 * Most sessions one client address (an IPv4 address or an IPv6 /64) may hold
 * on one station. Many real listeners can share an address behind NAT, so this
 * is generous; it stops one machine from taking every place of a station.
 */
export const MAX_SESSIONS_PER_ADDRESS = 50;
/** Most sessions in total, so the map cannot grow without end. */
export const MAX_SESSIONS = 100_000;
/** Longest User-Agent or Referer kept for a session. */
const MAX_HEADER_LENGTH = 512;

/** Key for the sids of this process. Sessions live for seconds, so a restart may forget it. */
const SID_KEY = randomBytes(32);
const NONCE_BYTES = 12;
const MAC_BYTES = 12;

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

/**
 * The part of a client address that a sid is bound to: an IPv4 address as it
 * is, an IPv6 address by its /64 (one subscriber usually gets a whole /64 and
 * its devices change addresses inside it).
 */
export function addressGroup(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1] as string;
  if (isIP(ip) !== 6) return ip;
  const [head = '', tail = ''] = ip.toLowerCase().split('%')[0]!.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === '' ? [] : tail.split(':');
  const groups = ip.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

function mac(stationId: string, group: string, nonce: string): string {
  return createHmac('sha256', SID_KEY).update(`${stationId}|${group}|${nonce}`).digest().subarray(0, MAC_BYTES).toString('base64url');
}

/** A new sid for one listener of one station at one client address. */
function issueSid(stationId: string, group: string): string {
  const nonce = randomBytes(NONCE_BYTES).toString('base64url');
  return nonce + mac(stationId, group, nonce);
}

const NONCE_LENGTH = Math.ceil((NONCE_BYTES * 4) / 3);
const SID_PATTERN = new RegExp(`^[A-Za-z0-9_-]{${NONCE_LENGTH + Math.ceil((MAC_BYTES * 4) / 3)}}$`);

/** Whether this engine issued `sid` for this station and client address. */
function validSid(sid: string, stationId: string, group: string): boolean {
  if (!SID_PATTERN.test(sid)) return false;
  const expected = Buffer.from(mac(stationId, group, sid.slice(0, NONCE_LENGTH)));
  const given = Buffer.from(sid.slice(NONCE_LENGTH));
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Add `?sid=` to every URI of a playlist: the lines that are not tags, and the URI of #EXT-X-MAP. */
function withSid(playlist: string, sid: string): string {
  const add = (uri: string) => `${uri}${uri.includes('?') ? '&' : '?'}sid=${sid}`;
  return playlist
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed === '') return line;
      if (!trimmed.startsWith('#')) return add(trimmed);
      if (trimmed.startsWith('#EXT-X-MAP:')) return line.replace(/URI="([^"]*)"/, (_, uri: string) => `URI="${add(uri)}"`);
      return line;
    })
    .join('\n');
}

function clip(value: string): string {
  return value.length > MAX_HEADER_LENGTH ? value.slice(0, MAX_HEADER_LENGTH) : value;
}

/** The request is not from a listener that this server let in. */
function notAListener(): Response {
  return new Response('Not a listener of this station', { status: 403, headers: { ...CORS, 'Cache-Control': 'no-store' } });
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
 * A sid is signed for its station and the client address it was handed to
 * (see addressGroup), so a client cannot make up sids, and a sid that is
 * passed on to players elsewhere does not get them in. A sid that does not
 * check out is ignored: the player is counted by its address and user agent,
 * as a player that sends no sid is.
 *
 * A station with a listener limit starts no new session once it is full.
 * Sessions that exist go on. On such a station a segment is served only to a
 * live session, so the rendition playlists carry the sid on each segment.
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

  /** Live sessions of one client address group on one station. */
  private sessionsOf(stationId: string, group: string): number {
    const cutoff = Date.now() - SESSION_TTL_MS;
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.stationId === stationId && session.group === group && session.lastSeen >= cutoff) count += 1;
    }
    return count;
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

    const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    const ip = forwarded || socketIp;
    const group = addressGroup(ip);
    const userAgent = clip(req.headers.get('user-agent') ?? '');
    const requestedSid = url.searchParams.get('sid') ?? '';
    const sid = validSid(requestedSid, station.id, group) ? requestedSid : '';
    // A player without a (valid) sid is known by its address and user agent.
    const key = sid ? `${station.id}:${sid}` : `${station.id}:anon:${Bun.hash(`${ip}|${userAgent}`).toString(36)}`;

    if (ext !== 'm3u8') {
      // A station with a limit serves its audio to the listeners it let in only.
      if (station.maxListeners > 0 && !this.live(key)) return notAListener();
      // Segment names are unique, so they can be cached for as long as they exist.
      return new Response(req.method === 'HEAD' ? null : disk, {
        headers: { ...CORS, 'Content-Type': type, 'Content-Length': String(disk.size), 'Cache-Control': 'public, max-age=600, immutable' },
      });
    }

    if (file === 'master.m3u8') {
      const own = sid || issueSid(station.id, group);
      // A full station says so here, before the player asks for a rendition.
      if (station.maxListeners > 0 && !this.live(`${station.id}:${own}`)) {
        await this.limits.refresh(station);
        if (!this.limits.hasRoom(station)) {
          this.limits.turnedAway(station);
          return stationFull();
        }
      }
      const body = withSid(await disk.text(), own);
      return new Response(req.method === 'HEAD' ? null : body, {
        headers: { ...CORS, 'Content-Type': type, 'Cache-Control': 'no-store' },
      });
    }

    if (station.maxListeners > 0 && !this.live(key)) await this.limits.refresh(station);
    // From here to the new session nothing is awaited, so two players cannot
    // both take the last place.
    if (!this.live(key)) {
      // A new listener. One address may not take every place, nor fill the map.
      if (this.sessionsOf(station.id, group) >= MAX_SESSIONS_PER_ADDRESS) return stationFull();
      if (this.sessions.size >= MAX_SESSIONS) {
        this.expire();
        if (this.sessions.size >= MAX_SESSIONS) return stationFull();
      }
      if (station.maxListeners > 0 && !this.limits.hasRoom(station)) {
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
        group,
        userAgent,
        referrer: clip(req.headers.get('referer') ?? req.headers.get('origin') ?? ''),
        firstSeen: now,
        lastSeen: now,
      });
    }

    // The segments carry the sid, so a station with a limit can check them.
    if (sid && station.maxListeners > 0) {
      const body = withSid(await disk.text(), sid);
      return new Response(req.method === 'HEAD' ? null : body, {
        headers: { ...CORS, 'Content-Type': type, 'Cache-Control': 'no-cache, max-age=1' },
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
