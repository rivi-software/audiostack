import type { Station } from './schema.ts';

/** Identifier of the emergency file in source lists and force commands. */
export const FALLBACK_SOURCE = 'fallback';
/** Reported as the active source when nothing at all is producing audio. */
export const NO_SOURCE = 'none';

/** Stereo level in dBFS, null when there is no signal to measure. */
export type StereoLevel = [number, number] | null;

export interface InputStatus {
  id: string;
  /** An SRT caller is connected to this input. */
  connected: boolean;
  /** Connected, but below the silence threshold for longer than the limit. */
  silent: boolean;
  /** Buffered and eligible to go on air. */
  ready: boolean;
  bufferSec: number;
  /** Playback-rate correction applied to follow the studio clock, in parts per million. */
  driftPpm: number;
  rms: StereoLevel;
  peak: StereoLevel;
  srt: {
    peer: string;
    rttMs: number | null;
    latencyMs: number | null;
    receiveBufferMs: number | null;
    droppedPackets: number | null;
  } | null;
}

export interface IcecastOutputStatus {
  streamId: string;
  mount: string;
  connected: boolean;
}

/** The audio logger inside the station process. */
export interface LoggerOutputStatus {
  recording: boolean;
  /** File being written now, "" when none. */
  file: string;
  /** Last write error, "" when writing works. */
  error: string;
}

/** The audio logger of one station: recording, and uploads to object storage. */
export interface LoggerStatus {
  /** Storage is set up, so the station script has a logger. */
  configured: boolean;
  recording: boolean;
  /** Last write error of the recorder, "" when writing works. */
  writeError: string;
  /** Finished files on the engine's disk, waiting for upload. */
  pendingFiles: number;
  pendingBytes: number;
  /** Uploaded since the engine started. */
  uploadedFiles: number;
  lastUploadAt: string | null;
  /** Object key of the last upload. */
  lastUploadKey: string | null;
  /** Null once an upload works again. */
  lastError: string | null;
  lastErrorAt: string | null;
  /** Files deleted without upload because the backlog on disk grew too large, since the engine started. */
  droppedFiles: number;
}

/** Something the RadioTools connection has to tell: it becomes an event. */
export interface OnDemandNotice {
  /** Increases with every notice, also over a restart of the engine. */
  id: number;
  level: 'info' | 'warning';
  /** Event type: ondemand_attached, ondemand_skipped, ondemand_failed or ondemand_recovered. */
  type: string;
  message: string;
}

/** Recordings for RadioTools, cut from the logger's hour files. Only present while the connection is on. */
export interface OnDemandStatus {
  /** When RadioTools' planning was last read. Null until it worked once since the engine started. */
  scheduleReadAt: string | null;
  /**
   * Shows that ask for their recordings in RadioTools, from the last planning read. At 0 no
   * broadcast gets one. Null until the planning was read; missing from an engine that does not count them.
   */
  shows?: number | null;
  /** What does not work now: the planning read, a cut or an upload. Null when all is well. */
  lastError: string | null;
  lastErrorAt: string | null;
  /** Recordings added since the engine started. */
  attached: number;
  lastAttachedAt: string | null;
  /** Title of the broadcast that got the last recording. */
  lastAttachedTitle: string | null;
  /** Broadcasts that are over or on air and still have to get their recording. */
  waiting: number;
  /** Hour files that are stored already, kept on the server for a broadcast that still needs them. */
  keptFiles: number;
  keptBytes: number;
  /** The latest notices, oldest first. */
  notices: OnDemandNotice[];
}

export interface HlsOutputStatus {
  enabled: boolean;
  /** Seconds since a playlist was last written. Null before the first write. */
  lastUpdateAgeSec: number | null;
  variants: string[];
}

/** What a running station process reports about itself, once per second. */
export interface LiveStatus {
  /** Seconds since the process started. */
  uptimeSec: number;
  /** The program bus is producing audio. */
  ready: boolean;
  mode: 'auto' | 'forced';
  /** Source forced by an operator, "" in auto mode. */
  forced: string;
  /** Input id, "fallback", or "none". */
  active: string;
  silenceDetection: boolean;
  fallbackFile: boolean;
  inputs: InputStatus[];
  program: { rms: StereoLevel; peak: StereoLevel };
  icecast: IcecastOutputStatus[];
  hls: HlsOutputStatus;
  /** Missing from engines older than the logger. */
  logger?: LoggerOutputStatus;
  nowPlaying: { title: string; artist: string } | null;
}

export type ProcessState =
  /** Station is disabled or has nothing to do. */
  | 'stopped'
  /** Process is up but has not answered a status request yet. */
  | 'starting'
  | 'running'
  /** Process exited; a restart is scheduled. */
  | 'crashed'
  /** The newest configuration failed validation; the previous one keeps running (if any). */
  | 'invalid';

export interface StationRuntime {
  stationId: string;
  state: ProcessState;
  pid: number | null;
  startedAt: string | null;
  /** Unplanned restarts since the engine started. */
  restarts: number;
  /** Last validation or crash message. */
  error: string | null;
  /** Hash of the script that is actually running. */
  runningHash: string | null;
  /** Hash of the script the latest configuration produces. */
  desiredHash: string | null;
  live: LiveStatus | null;
  /**
   * Listeners turned away because the station had reached its listener limit,
   * counted since the engine started. Missing from engines older than the limit.
   */
  refusedListeners?: number;
  /** Missing from engines older than the logger. */
  logger?: LoggerStatus;
  /** Missing while the station has no RadioTools connection. */
  onDemand?: OnDemandStatus;
}

/** Desired state the controller pushes to the engine. */
export interface EngineState {
  /** Increases with every change; lets both sides detect stale pushes. */
  revision: number;
  icecast: {
    host: string;
    port: number;
    sourcePassword: string;
    /**
     * Lets the engine read listener counts from Icecast, which it needs to
     * hold stations to their listener limit. Missing from a state that an
     * older controller saved; limits then only count HLS listeners.
     */
    adminUser?: string;
    adminPassword?: string;
  };
  /**
   * What Icecast presents when it asks the engine whether a station has room
   * for one more listener (see LISTENER_CHECK_PATH).
   */
  listenerCheck?: { username: string; password: string };
  stations: Station[];
}

export interface EngineStatus {
  version: string;
  startedAt: string;
  revision: number;
  liquidsoapVersion: string | null;
  stations: StationRuntime[];
  /** Emergency copies for Icecast mounts that exist on disk (file names). */
  fallbackCopies: string[];
}

export interface ApplyResult {
  revision: number;
  results: { stationId: string; action: 'started' | 'restarted' | 'stopped' | 'unchanged' | 'rejected'; error?: string }[];
}

/** One listener as seen by the HLS server or by Icecast. */
export interface RawListener {
  /** Unique within its source for the lifetime of the connection or session. */
  id: string;
  ip: string;
  userAgent: string;
  referrer: string;
  connectedSec: number;
}

export interface HlsSessionsReport {
  /** Keyed by station id, then by rendition (stream) id. */
  stations: Record<string, Record<string, RawListener[]>>;
}
