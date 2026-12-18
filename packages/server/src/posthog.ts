import type { Settings } from '@audiostack/shared';
import { VERSION } from './config.ts';
import { getSettings } from './settings.ts';

interface QueuedEvent {
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
  timestamp: string;
}

const FLUSH_INTERVAL_MS = 10_000;
const BATCH_SIZE = 200;
/** Events kept while PostHog is unreachable. Older ones are dropped first. */
const MAX_QUEUE = 20_000;

/**
 * Sends events to PostHog's batch capture endpoint.
 *
 * Events are queued and sent in the background, so a slow or unreachable
 * PostHog never holds up polling. All events are anonymous
 * ($process_person_profile = false): listeners are not people we identify.
 */
class PostHogClient {
  private queue: QueuedEvent[] = [];
  private flushing = false;
  private retryAt = 0;
  private retryDelayMs = FLUSH_INTERVAL_MS;
  sent = 0;
  lastError: string | null = null;
  lastSuccessAt: string | null = null;

  constructor() {
    setInterval(() => void this.flush(), FLUSH_INTERVAL_MS);
  }

  get queued(): number {
    return this.queue.length;
  }

  private get settings(): Settings['posthog'] {
    return getSettings().posthog;
  }

  get enabled(): boolean {
    const s = this.settings;
    return s.enabled && s.apiKey !== '' && s.host !== '';
  }

  /**
   * Queue an event. `ip` is only attached when the operator allows it; without
   * it GeoIP is switched off, otherwise PostHog would locate this server.
   */
  capture(event: string, distinctId: string, properties: Record<string, unknown>, options: { ip?: string; time?: Date } = {}): void {
    if (!this.enabled) return;
    const withIp = this.settings.sendIp && options.ip;
    this.queue.push({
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
    if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE);
    if (this.queue.length >= BATCH_SIZE) void this.flush();
  }

  private async post(batch: QueuedEvent[]): Promise<void> {
    const s = this.settings;
    const res = await fetch(`${s.host.replace(/\/+$/, '')}/batch/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: s.apiKey, batch }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`PostHog answered HTTP ${res.status}${text ? `: ${text}` : ''}`);
    }
  }

  async flush(): Promise<void> {
    if (this.flushing || this.queue.length === 0) return;
    if (!this.enabled) {
      this.queue = [];
      return;
    }
    if (Date.now() < this.retryAt) return;
    this.flushing = true;
    try {
      while (this.queue.length > 0) {
        const batch = this.queue.slice(0, BATCH_SIZE);
        await this.post(batch);
        // Only drop what was accepted; new events may have been queued meanwhile.
        this.queue.splice(0, batch.length);
        this.sent += batch.length;
        this.lastSuccessAt = new Date().toISOString();
        this.lastError = null;
        this.retryDelayMs = FLUSH_INTERVAL_MS;
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.retryAt = Date.now() + this.retryDelayMs;
      this.retryDelayMs = Math.min(this.retryDelayMs * 2, 5 * 60_000);
      console.warn(`posthog: ${this.lastError} (${this.queue.length} events waiting)`);
    } finally {
      this.flushing = false;
    }
  }

  /** Send one event right now with the given (possibly unsaved) settings. */
  async test(settings: Settings['posthog']): Promise<{ ok: boolean; error?: string }> {
    if (!settings.apiKey || !settings.host) return { ok: false, error: 'Fill in the host and the project API key first' };
    try {
      const res = await fetch(`${settings.host.replace(/\/+$/, '')}/batch/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: settings.apiKey,
          batch: [
            {
              event: 'audiostack_test',
              distinct_id: 'audiostack-test',
              properties: { $process_person_profile: false, $geoip_disable: true, $lib: 'audiostack', $lib_version: VERSION },
              timestamp: new Date().toISOString(),
            },
          ],
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) return { ok: true };
      return { ok: false, error: `PostHog answered HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

export const posthog = new PostHogClient();
