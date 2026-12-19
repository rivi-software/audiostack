import { CODEC_INFO, type Codec } from './codecs.ts';
import type { Station, Stream } from './schema.ts';

export interface IcecastConfigOptions {
  hostname: string;
  port: number;
  sourcePassword: string;
  relayPassword: string;
  adminUser: string;
  adminPassword: string;
  /** Server-wide connection limit. */
  maxClients: number;
  /** Addresses (fnmatch patterns) of reverse proxies whose X-Forwarded-For header is trusted. */
  trustedProxies: string[];
  /**
   * Where Icecast asks whether a station with a listener limit has room for
   * one more listener: the engine, at LISTENER_CHECK_PATH. Without it, station
   * limits are not applied to Icecast mounts.
   */
  listenerCheck?: { url: string; username: string; password: string };
  /** Installation paths inside the Icecast container. */
  paths: { base: string; log: string; webroot: string; adminroot: string };
}

function xml(value: string | number): string {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Codecs whose streams are plain frame sequences, which Icecast can serve from a file at a fixed rate. */
const FILE_FALLBACK_CODECS: ReadonlySet<Codec> = new Set<Codec>(['mp3', 'aac', 'he-aac', 'he-aac-v2']);

/**
 * Name of the emergency copy Icecast plays on a mount while its source is gone
 * (station restart, crash, engine update). Null when the mount has none.
 *
 * The copy is encoded exactly like the stream, so the file name carries
 * everything that makes two copies differ. Ogg-based codecs are left out:
 * Icecast cannot pace an Ogg file reliably, so those mounts simply drop.
 */
export function icecastFallbackFile(station: Pick<Station, 'id' | 'fallback' | 'icecastFallback' | 'enabled'>, stream: Stream): string | null {
  if (!station.enabled || !station.icecastFallback || !station.fallback) return null;
  if (!stream.enabled || stream.output !== 'icecast' || !FILE_FALLBACK_CODECS.has(stream.codec)) return null;
  const format = [stream.codec, stream.bitrate, stream.sampleRate, stream.channels].join('-');
  return `${station.id}-${stream.id}-${format}-${station.fallback.version}.${CODEC_INFO[stream.codec].ext}`;
}

/** Every emergency copy the given stations need, by file name. */
export function wantedFallbackCopies(stations: Station[]): Map<string, { station: Station; stream: Stream }> {
  const wanted = new Map<string, { station: Station; stream: Stream }>();
  for (const station of stations) {
    for (const stream of station.streams) {
      const name = icecastFallbackFile(station, stream);
      if (name) wanted.set(name, { station, stream });
    }
  }
  return wanted;
}

/** Path below the Icecast webroot where emergency copies are stored. */
export const ICECAST_FALLBACK_DIR = 'fallback';

/** Path on the engine's internal API that Icecast calls before it lets a listener onto a mount. */
export const LISTENER_CHECK_PATH = '/icecast/listener';
/** Answer headers Icecast-KH understands: let the listener in, or turn them away with "403 Station is full". */
export const LISTENER_CHECK_ALLOW: Record<string, string> = { 'icecast-auth-user': '1' };
export const LISTENER_CHECK_REFUSE: Record<string, string> = { 'icecast-auth-message': '403 Station is full' };

/**
 * Icecast counts listeners per mount. A station's limit covers all its mounts
 * and HLS together, so Icecast asks the engine before it lets a listener onto
 * a mount of such a station.
 *
 * Only an explicit refusal keeps a listener out. When the engine does not
 * answer (it is restarting, or being updated), listeners get in:
 * "presume_innocent" asks for that. "rejected_mount" names the mount itself, so
 * a listener Icecast would turn away for any other reason lands on the mount
 * after all. That covers the seconds after a failed request, during which
 * Icecast-KH kh23 does not ask at all and would answer 401 instead.
 */
function listenerCheckLines(mount: string, check: NonNullable<IcecastConfigOptions['listenerCheck']>): string[] {
  const option = (name: string, value: string | number) => `            <option name="${name}" value="${xml(value)}"/>`;
  return [
    `        <authentication type="url">`,
    option('listener_add', check.url),
    option('username', check.username),
    option('password', check.password),
    // Seconds a listener waits for an engine that does not answer before
    // being let in, and how long Icecast then lets everyone in without asking.
    option('timeout', 2),
    option('on_error_wait', 10),
    option('presume_innocent', 'yes'),
    option('rejected_mount', mount),
    `        </authentication>`,
  ];
}

/**
 * Render icecast.xml for Icecast-KH.
 * `readyFallbacks` lists the emergency copies that exist on disk; a mount only
 * refers to a copy that is really there.
 */
export function generateIcecastConfig(stations: Station[], opts: IcecastConfigOptions, readyFallbacks: ReadonlySet<string> = new Set()): string {
  const mounts: string[] = [];
  let sources = 0;

  for (const station of stations) {
    if (!station.enabled) continue;
    for (const stream of station.streams) {
      if (!stream.enabled || stream.output !== 'icecast') continue;
      sources += 1;
      const lines = [`    <mount>`, `        <mount-name>${xml(stream.mount)}</mount-name>`, `        <charset>UTF8</charset>`];
      if (stream.maxListeners > 0) lines.push(`        <max-listeners>${stream.maxListeners}</max-listeners>`);
      if (station.maxListeners > 0 && opts.listenerCheck) lines.push(...listenerCheckLines(stream.mount, opts.listenerCheck));
      const fallback = icecastFallbackFile(station, stream);
      if (fallback && readyFallbacks.has(fallback)) {
        // Icecast-KH needs the rate to pace a file like a live stream.
        lines.push(
          `        <fallback>`,
          `            <mount>/${ICECAST_FALLBACK_DIR}/${xml(fallback)}</mount>`,
          `            <rate>${stream.bitrate * 1000}</rate>`,
          `        </fallback>`,
          `        <fallback-override>1</fallback-override>`,
        );
      }
      lines.push(`    </mount>`);
      mounts.push(lines.join('\n'));
    }
  }

  const proxies = opts.trustedProxies.map((p) => `        <x-forwarded-for>${xml(p)}</x-forwarded-for>`).join('\n');

  return `<!-- Generated by AudioStack. Do not edit: this file is overwritten on every change. -->
<icecast>
    <location>AudioStack</location>
    <admin>admin@${xml(opts.hostname)}</admin>
    <hostname>${xml(opts.hostname)}</hostname>

    <limits>
        <clients>${opts.maxClients}</clients>
        <sources>${Math.max(16, sources + 8)}</sources>
        <workers>2</workers>
        <queue-size>524288</queue-size>
        <client-timeout>30</client-timeout>
        <header-timeout>15</header-timeout>
        <source-timeout>10</source-timeout>
        <burst-size>65535</burst-size>
    </limits>

    <authentication>
        <source-password>${xml(opts.sourcePassword)}</source-password>
        <relay-password>${xml(opts.relayPassword)}</relay-password>
        <admin-user>${xml(opts.adminUser)}</admin-user>
        <admin-password>${xml(opts.adminPassword)}</admin-password>
    </authentication>

    <listen-socket>
        <port>${opts.port}</port>
    </listen-socket>

${mounts.join('\n\n')}

    <fileserve>1</fileserve>

    <paths>
        <basedir>${xml(opts.paths.base)}</basedir>
        <logdir>${xml(opts.paths.log)}</logdir>
        <webroot>${xml(opts.paths.webroot)}</webroot>
        <adminroot>${xml(opts.paths.adminroot)}</adminroot>
${proxies}
        <alias source="/" dest="/status.xsl"/>
    </paths>

    <logging>
        <accesslog>access.log</accesslog>
        <errorlog>-</errorlog>
        <loglevel>3</loglevel>
        <logsize>10000</logsize>
    </logging>

    <security>
        <chroot>0</chroot>
    </security>
</icecast>
`;
}

export interface IcecastListener {
  id: string;
  ip: string;
  userAgent: string;
  referrer: string;
  connectedSec: number;
}

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

function tag(block: string, name: string): string {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i').exec(block);
  return match?.[1] ? decodeXml(match[1].trim()) : '';
}

/** Parse the XML of /admin/listclients?mount=... */
export function parseListClients(body: string): IcecastListener[] {
  const listeners: IcecastListener[] = [];
  for (const match of body.matchAll(/<listener(?:\s[^>]*)?>([\s\S]*?)<\/listener>/gi)) {
    const block = match[1] ?? '';
    const idAttr = /<listener\s+id="([^"]+)"/i.exec(match[0]);
    const id = tag(block, 'ID') || idAttr?.[1] || '';
    if (!id) continue;
    listeners.push({
      id,
      ip: tag(block, 'IP'),
      userAgent: tag(block, 'UserAgent'),
      referrer: tag(block, 'Referer'),
      connectedSec: Number(tag(block, 'Connected')) || 0,
    });
  }
  return listeners;
}

/**
 * Listener counts from the XML of /admin/stats, by name: a mount
 * ("/station.mp3"), or "fallback-/fallback/<file>" for an emergency copy that
 * is standing in for a mount whose source is away.
 */
export function parseStatsListeners(body: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const match of body.matchAll(/<source\s+mount="([^"]*)"\s*>([\s\S]*?)<\/source>/gi)) {
    const listeners = Number(tag(match[2] ?? '', 'listeners'));
    counts.set(decodeXml(match[1] ?? ''), Number.isFinite(listeners) && listeners > 0 ? Math.round(listeners) : 0);
  }
  return counts;
}

/**
 * Icecast listeners of one station in such a listing: the ones on its mounts,
 * and the ones hearing an emergency copy while the station restarts.
 */
export function stationIcecastListeners(station: Pick<Station, 'id' | 'streams'>, counts: ReadonlyMap<string, number>): number {
  let total = 0;
  for (const stream of station.streams) {
    if (stream.output === 'icecast') total += counts.get(stream.mount) ?? 0;
  }
  // Emergency copies are named after the station (see icecastFallbackFile); ids contain no dash.
  const copies = `fallback-/${ICECAST_FALLBACK_DIR}/${station.id}-`;
  for (const [name, listeners] of counts) {
    if (name.startsWith(copies)) total += listeners;
  }
  return total;
}

/** Where the Icecast-KH image keeps its files. */
export const ICECAST_PATHS: IcecastConfigOptions['paths'] = {
  base: '/usr/local/share/icecast-kh',
  log: '/var/log/icecast',
  webroot: '/usr/local/share/icecast-kh/web',
  adminroot: '/usr/local/share/icecast-kh/admin',
};
