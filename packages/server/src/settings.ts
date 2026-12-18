import { DEFAULT_SETTINGS, SettingsSchema, type Settings } from '@audiostack/shared';
import { config } from './config.ts';
import { kvGet, kvSet } from './db.ts';
import { HttpError, invalid } from './http.ts';

let cached: Settings | null = null;

function merge<T>(base: T, override: unknown): T {
  if (override === null || typeof override !== 'object' || Array.isArray(override)) return (override === undefined ? base : override) as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override)) {
    out[key] = key in out ? merge(out[key], value) : value;
  }
  return out as T;
}

/** Stored settings on top of the defaults, so settings added in a later version get a value. */
export function getSettings(): Settings {
  if (cached) return cached;
  const defaults: Settings = { ...DEFAULT_SETTINGS, publicStreamUrl: config.defaultPublicStreamUrl, srtHost: config.defaultSrtHost };
  const raw = kvGet('settings');
  let settings = defaults;
  if (raw) {
    try {
      const parsed = SettingsSchema.safeParse(merge(defaults, JSON.parse(raw)));
      if (parsed.success) settings = parsed.data;
    } catch {
      // Fall back to defaults; the next save repairs the stored value.
    }
  }
  cached = settings;
  return settings;
}

const listeners: ((settings: Settings) => void)[] = [];

export function onSettingsChange(listener: (settings: Settings) => void): void {
  listeners.push(listener);
}

export function saveSettings(input: unknown): Settings {
  const parsed = SettingsSchema.safeParse(input);
  if (!parsed.success) throw invalid(parsed.error);
  const settings = parsed.data;
  if (settings.posthog.enabled && (!settings.posthog.apiKey || !settings.posthog.host)) {
    throw new HttpError(400, 'PostHog needs a host and a project API key', {
      ...(settings.posthog.apiKey ? {} : { 'posthog.apiKey': 'Required when PostHog is enabled' }),
      ...(settings.posthog.host ? {} : { 'posthog.host': 'Required when PostHog is enabled' }),
    });
  }
  kvSet('settings', JSON.stringify(settings));
  cached = settings;
  for (const listener of listeners) listener(settings);
  return settings;
}
