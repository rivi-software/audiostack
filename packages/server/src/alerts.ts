import type { EventRecord } from '@audiostack/shared';
import { onEvent } from './events.ts';
import { posthog } from './posthog.ts';
import { getSettings } from './settings.ts';
import { listStations } from './stations.ts';

/** Good news worth a notification, next to every warning and error. */
const RECOVERIES = new Set(['on_air', 'input_connected', 'input_audio', 'output_up', 'engine_up', 'icecast_up']);

async function postWebhook(url: string, body: unknown): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'AudioStack' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok ? { ok: true } : { ok: false, error: `The webhook answered HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function payload(event: Pick<EventRecord, 'time' | 'level' | 'type' | 'message'>, station: { id: string; slug: string; name: string } | null) {
  const text = `${event.level === 'info' ? 'OK' : event.level === 'warning' ? 'WARNING' : 'ALERT'} ${station ? `[${station.name}] ` : ''}${event.message}`;
  return {
    source: 'audiostack',
    time: event.time,
    level: event.level,
    type: event.type,
    message: event.message,
    station,
    // The same sentence under the names chat webhooks look for (Slack, Mattermost, Discord).
    text,
    content: text,
  };
}

export function testWebhook(url: string): Promise<{ ok: boolean; error?: string }> {
  return postWebhook(url, payload({ time: new Date().toISOString(), level: 'info', type: 'test', message: 'Test alert from AudioStack' }, null));
}

/** Forward events to the alert webhook and, as operational events, to PostHog. */
export function startAlerts(): void {
  onEvent((event) => {
    if (event.type.startsWith('config_') && event.level === 'info') return;
    const settings = getSettings();
    const match = event.stationId ? listStations().find((s) => s.id === event.stationId) : undefined;
    const station = match ? { id: match.id, slug: match.slug, name: match.name } : null;

    if (settings.alerts.webhookUrl && (event.level !== 'info' || RECOVERIES.has(event.type))) {
      void postWebhook(settings.alerts.webhookUrl, payload(event, station)).then((result) => {
        if (!result.ok) console.warn(`alerts: webhook failed: ${result.error}`);
      });
    }

    if (settings.posthog.operationalEvents) {
      posthog.capture('station_event', station ? `station:${station.slug}` : 'audiostack', {
        type: event.type,
        level: event.level,
        message: event.message,
        station_id: station?.id ?? '',
        station_slug: station?.slug ?? '',
        station_name: station?.name ?? '',
      });
    }
  });
}
