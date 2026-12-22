import { generateStationScript, StationInputSchema, type Station, type StationInput } from '@audiostack/shared';
import { createContext, useContext } from 'react';
import { fieldErrors } from '../../lib/validation.ts';

/** The editable part of a station, in a fixed key order so two drafts can be compared as text. */
export function toInput(station: Station): StationInput {
  return {
    id: station.id,
    slug: station.slug,
    name: station.name,
    description: station.description,
    genre: station.genre,
    website: station.website,
    enabled: station.enabled,
    inputs: station.inputs,
    silence: station.silence,
    streams: station.streams,
    maxListeners: station.maxListeners,
    hls: station.hls,
    icecastFallback: station.icecastFallback,
    posthog: station.posthog,
    logger: station.logger,
    radiotools: station.radiotools,
  };
}

/** Run the same validation the server runs. Returns messages keyed by dotted path. */
export function validateDraft(draft: StationInput): Record<string, string> {
  const result = StationInputSchema.safeParse(draft);
  if (result.success) return {};
  return fieldErrors(result.error.issues);
}

const SCRIPT_OPTIONS = {
  libPath: 'lib.liq',
  httpPort: 0,
  runtimePath: 'runtime.json',
  hlsDir: 'hls',
  fallbackPath: 'fallback',
  loggerDir: 'logger',
  icecast: { host: 'icecast', port: 8000, sourcePassword: '' },
};

/**
 * What saving `draft` does to the running station. The engine restarts a
 * station exactly when its generated script changes, so this compares the
 * scripts instead of guessing which fields matter.
 */
export function saveEffect(station: Station, draft: StationInput): 'live' | 'restart' | 'start' | 'stop' {
  if (station.enabled !== draft.enabled) return draft.enabled ? 'start' : 'stop';
  if (!draft.enabled) return 'live';
  try {
    const before = generateStationScript(station, SCRIPT_OPTIONS);
    const after = generateStationScript({ ...station, ...draft }, SCRIPT_OPTIONS);
    return before === after ? 'live' : 'restart';
  } catch {
    // A draft that cannot be rendered yet (half-typed number) is treated as a restart.
    return 'restart';
  }
}

export type StationTab = 'live' | 'inputs' | 'streams' | 'emergency' | 'analytics' | 'logger' | 'settings' | 'logs';

const TAB_PREFIXES: Record<StationTab, string[]> = {
  live: [],
  inputs: ['inputs'],
  streams: ['streams', 'hls', 'maxListeners'],
  emergency: ['silence', 'icecastFallback'],
  analytics: ['posthog'],
  logger: ['logger', 'radiotools'],
  settings: ['name', 'slug', 'description', 'genre', 'website', 'enabled', 'id'],
  logs: [],
};

export function errorCount(errors: Record<string, string>, tab: StationTab): number {
  const prefixes = TAB_PREFIXES[tab];
  return Object.keys(errors).filter((path) => prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}.`))).length;
}

export function firstTabWithErrors(errors: Record<string, string>): StationTab | null {
  const order: StationTab[] = ['inputs', 'streams', 'emergency', 'analytics', 'logger', 'settings'];
  return order.find((tab) => errorCount(errors, tab) > 0) ?? null;
}

export interface DraftValue {
  /** The saved station, as the server last returned it. */
  station: Station;
  /** Local edits, not saved yet. */
  draft: StationInput;
  update: (change: (draft: StationInput) => StationInput) => void;
  errors: Record<string, string>;
  dirty: boolean;
}

export const DraftContext = createContext<DraftValue | null>(null);

export function useDraft(): DraftValue {
  const value = useContext(DraftContext);
  if (!value) throw new Error('useDraft must be used inside a station page');
  return value;
}
