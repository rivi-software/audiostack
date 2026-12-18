import { FALLBACK_SOURCE, NO_SOURCE, type Input, type LiveStatus, type Station, type StationRuntime } from '@audiostack/shared';

export type Tone = 'good' | 'warning' | 'critical' | 'neutral' | 'info';

export type StationCondition =
  | 'studio'
  | 'backup'
  | 'emergency'
  | 'silence'
  | 'starting'
  | 'down'
  | 'invalid'
  | 'stopped'
  | 'disabled'
  | 'unknown';

export interface StationState {
  condition: StationCondition;
  tone: Tone;
  /** Short status line, for example "On air: Studio". */
  label: string;
  /** One sentence of context for the operator. */
  detail: string;
  /** A second thing to know while the station is otherwise fine (for example a rejected change). */
  notice: string | null;
}

export function sourceName(station: Pick<Station, 'inputs'>, source: string): string {
  if (source === FALLBACK_SOURCE) return 'Emergency file';
  if (source === NO_SOURCE || source === '') return 'Silence';
  return station.inputs.find((i) => i.id === source)?.name ?? 'Unknown input';
}

function firstEnabledInput(station: Pick<Station, 'inputs'>): Input | undefined {
  return station.inputs.find((i) => i.enabled);
}

function onAirState(station: Station, live: LiveStatus): Omit<StationState, 'notice'> {
  if (live.active === FALLBACK_SOURCE) {
    const reason = live.mode === 'forced' && live.forced === FALLBACK_SOURCE ? 'Forced by an operator.' : 'No studio input is delivering audio.';
    return live.fallbackFile
      ? { condition: 'emergency', tone: 'warning', label: 'Emergency file on air', detail: reason }
      : { condition: 'silence', tone: 'critical', label: 'Silence on air', detail: 'No studio input is delivering audio and there is no emergency file.' };
  }
  if (live.active === NO_SOURCE || !live.ready) {
    return { condition: 'silence', tone: 'critical', label: 'Silence on air', detail: 'No studio input is delivering audio and there is no emergency file.' };
  }
  const name = sourceName(station, live.active);
  const primary = firstEnabledInput(station);
  if (primary && primary.id !== live.active && !(live.mode === 'forced' && live.forced === live.active)) {
    return { condition: 'backup', tone: 'good', label: `On air: ${name}`, detail: `${primary.name} is not available. A lower-priority input is on air.` };
  }
  return {
    condition: 'studio',
    tone: 'good',
    label: `On air: ${name}`,
    detail: live.mode === 'forced' ? 'Forced by an operator.' : 'Selected automatically.',
  };
}

/** One answer to "is this station OK right now?", from configuration plus what the engine reports. */
export function stationState(station: Station, runtime: StationRuntime | null, engineOk: boolean, liveKnown: boolean): StationState {
  if (!station.enabled) {
    return { condition: 'disabled', tone: 'neutral', label: 'Disabled', detail: 'This station is switched off. Nothing is on air.', notice: null };
  }
  if (!liveKnown) {
    return { condition: 'unknown', tone: 'neutral', label: 'Waiting for status', detail: 'No live data received yet.', notice: null };
  }
  if (!engineOk) {
    return {
      condition: 'unknown',
      tone: 'critical',
      label: 'Engine unreachable',
      detail: 'The dashboard cannot reach the audio engine. Stations may still be on air.',
      notice: null,
    };
  }
  if (!runtime) {
    return { condition: 'unknown', tone: 'warning', label: 'Not running', detail: 'The engine has no process for this station yet.', notice: null };
  }

  const rejected = runtime.state === 'invalid';
  const notice = rejected ? 'The last change was rejected by the engine. The previous configuration is still running.' : null;

  if (runtime.live && (runtime.state === 'running' || rejected)) {
    return { ...onAirState(station, runtime.live), notice };
  }
  switch (runtime.state) {
    case 'invalid':
      return { condition: 'invalid', tone: 'critical', label: 'Configuration rejected', detail: runtime.error ?? 'The engine refused this configuration. Nothing is on air.', notice: null };
    case 'crashed':
      return { condition: 'down', tone: 'critical', label: 'Down, restarting', detail: runtime.error ?? 'The station process stopped. The engine is restarting it.', notice: null };
    case 'starting':
      return { condition: 'starting', tone: 'info', label: 'Starting', detail: 'The station process is starting up.', notice: null };
    case 'stopped':
      return { condition: 'stopped', tone: 'neutral', label: 'Stopped', detail: 'The station process is not running.', notice: null };
    default:
      return { condition: 'starting', tone: 'info', label: 'Starting', detail: 'Waiting for the first status report.', notice: null };
  }
}

/** Stations in a stable order, so colours and positions never depend on live values. */
export function stationOrder(stations: Station[]): Station[] {
  return [...stations].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}
