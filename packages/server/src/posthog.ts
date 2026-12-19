import type { PostHogSettings, PostHogStatus, Station } from '@audiostack/shared';
import { VERSION } from './config.ts';
import { listStations } from './stations.ts';

interface QueuedEvent {
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
  timestamp: string;
}

/** The events of one station on their way to its PostHog project. */
interface Channel {
  queue: QueuedEvent[];
  flushing: boolean;
  retryAt: number;
  retryDelayMs: number;
  sent: number;
  lastError: string | null;
  lastSuccessAt: string | null;
}

const FLUSH_INTERVAL_MS = 10_000;
const BATCH_SIZE = 200;
/** Events kept per station while PostHog is unreachable. Older ones are dropped first. */
const MAX_QUEUE = 20_000;

function ready(settings: PostHogSettings): boolean {
  return settings.enabled && settings.apiKey !== '' && settings.host !== '';
}

async function post(settings: PostHogSettings, batch: QueuedEvent[]): Promise<void> {
  const res = await fetch(`${settings.host.replace(/\/+$/, '')}/batch/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: settings.apiKey, batch }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`PostHog answered HTTP ${res.status}${text ? `: ${text}` : ''}`);
  }
}

/**
 * Sends events to PostHog's batch capture endpoint.
 *
 * Every station has its own PostHog settings, so every station has its own
 * queue: a project that is unreachable or refuses its key holds up no other
 * station. Events are sent in the background, so a slow PostHog never holds up
 * polling. All events are anonymous ($process_person_profile = false):
 * listeners are not people we identify.
 */
class PostHogClient {
  /** Keyed by station id. */
  private readonly channels = new Map<string, Channel>();

  constructor() {
    setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
  }

  private channel(stationId: string): Channel {
    let channel = this.channels.get(stationId);
    if (!channel) {
      channel = { queue: [], flushing: false, retryAt: 0, retryDelayMs: FLUSH_INTERVAL_MS, sent: 0, lastError: null, lastSuccessAt: null };
      this.channels.set(stationId, channel);
    }
    return channel;
  }

  status(station: Station): PostHogStatus {
    const channel = this.channels.get(station.id);
    return {
      enabled: ready(station.posthog),
      lastError: channel?.lastError ?? null,
      lastSuccessAt: channel?.lastSuccessAt ?? null,
      queued: channel?.queue.length ?? 0,
      sent: channel?.sent ?? 0,
    };
  }

  /**
   * Queue an event for the PostHog project of `station`. `ip` is only attached
   * when the station allows it; without it GeoIP is switched off, otherwise
   * PostHog would locate this server.
   */
  capture(station: Station, event: string, distinctId: string, properties: Record<string, unknown>, options: { ip?: string; time?: Date } = {}): void {
    const settings = station.posthog;
    if (!ready(settings)) return;
    const withIp = settings.sendIp && options.ip;
    const channel = this.channel(station.id);
    channel.queue.push({
      event,
      distinct_id: distinctId.slice(0, 200),
      properties: {
        ...properties,
        $process_person_profile: false,
        $lib: 'audiostack',
        $lib_version: VERSION,
        ...(withIp ? { $ip: options.ip, $geoip_disable: false } : { $geoip_disable: true }),
      },
      timestamp: (options.time ?? new Date()).toISOString(),
    });
    if (channel.queue.length > MAX_QUEUE) channel.queue.splice(0, channel.queue.length - MAX_QUEUE);
    if (channel.queue.length >= BATCH_SIZE) void this.flushChannel(channel, station);
  }

  /**
   * Queue an event that is not about one station, such as the engine going
   * down. Stations that share a PostHog project get it once between them.
   */
  captureOncePerProject(stations: Station[], event: string, distinctId: string, properties: Record<string, unknown>): void {
    const told = new Set<string>();
    for (const station of stations) {
      const project = `${station.posthog.host}\n${station.posthog.apiKey}`;
      if (!ready(station.posthog) || told.has(project)) continue;
      told.add(project);
      this.capture(station, event, distinctId, properties);
    }
  }

  private flush(): void {
    if (this.channels.size === 0) return;
    const stations = new Map(listStations().map((s) => [s.id, s]));
    for (const [stationId, channel] of this.channels) {
      const station = stations.get(stationId);
      // A deleted station takes its settings with it: nowhere left to send to.
      if (!station) this.channels.delete(stationId);
      else void this.flushChannel(channel, station);
    }
  }

  private async flushChannel(channel: Channel, station: Station): Promise<void> {
    const settings = station.posthog;
    if (channel.flushing || channel.queue.length === 0) return;
    if (!ready(settings)) {
      channel.queue = [];
      return;
    }
    if (Date.now() < channel.retryAt) return;
    channel.flushing = true;
    try {
      while (channel.queue.length > 0) {
        const batch = channel.queue.slice(0, BATCH_SIZE);
        await post(settings, batch);
        // Only drop what was accepted; new events may have been queued meanwhile.
        channel.queue.splice(0, batch.length);
        channel.sent += batch.length;
        channel.lastSuccessAt = new Date().toISOString();
        channel.lastError = null;
        channel.retryDelayMs = FLUSH_INTERVAL_MS;
      }
    } catch (err) {
      channel.lastError = err instanceof Error ? err.message : String(err);
      channel.retryAt = Date.now() + channel.retryDelayMs;
      channel.retryDelayMs = Math.min(channel.retryDelayMs * 2, 5 * 60_000);
      console.warn(`posthog: ${station.slug}: ${channel.lastError} (${channel.queue.length} events waiting)`);
    } finally {
      channel.flushing = false;
    }
  }

  /** Send one event for `station` right now with the given (possibly unsaved) settings. */
  async test(station: Station, settings: PostHogSettings): Promise<{ ok: boolean; error?: string }> {
    if (!settings.apiKey || !settings.host) return { ok: false, error: 'Fill in the host and the project API key first' };
    try {
      await post(settings, [
        {
          event: 'audiostack_test',
          distinct_id: 'audiostack-test',
          properties: {
            station_id: station.id,
            station_slug: station.slug,
            station_name: station.name,
            $process_person_profile: false,
            $geoip_disable: true,
            $lib: 'audiostack',
            $lib_version: VERSION,
          },
          timestamp: new Date().toISOString(),
        },
      ]);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

export const posthog = new PostHogClient();
