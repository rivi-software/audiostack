/**
 * HTTP API contract between the controller and the dashboard.
 * All routes live under /api and exchange JSON unless noted.
 *
 * Errors: non-2xx with body `ApiError`. 401 means "not logged in".
 *
 *   GET    /api/session                         -> SessionInfo
 *   POST   /api/setup            SetupRequest   -> SessionInfo     (only while no user exists)
 *   POST   /api/login            LoginRequest   -> SessionInfo
 *   POST   /api/logout                          -> { ok: true }
 *
 *   GET    /api/system                          -> SystemInfo
 *   GET    /api/status                          -> LiveSnapshot
 *   GET    /api/live                            -> text/event-stream, `data:` = LiveSnapshot, about once per second
 *
 *   GET    /api/stations                        -> Station[]
 *   POST   /api/stations         CreateStationRequest -> Station
 *   GET    /api/stations/:id                    -> Station
 *   PUT    /api/stations/:id     StationInput   -> SaveStationResponse
 *   DELETE /api/stations/:id                    -> { ok: true }
 *   POST   /api/stations/:id/fallback           multipart/form-data, field "file" -> Station
 *   DELETE /api/stations/:id/fallback           -> Station
 *   GET    /api/stations/:id/fallback/audio     -> audio file (for the preview player)
 *   POST   /api/stations/:id/source   ForceSourceRequest -> { ok: true }
 *   POST   /api/stations/:id/restart            -> { ok: true }
 *   POST   /api/stations/:id/metadata NowPlayingRequest  -> { ok: true }
 *   GET    /api/stations/:id/logs               -> { lines: string[] }
 *   GET    /api/stations/:id/script             -> text/plain (generated Liquidsoap script)
 *   GET    /api/stations/:id/inputs/:inputId/client-config -> ClientConfig (download)
 *   POST   /api/stations/:id/posthog/test       -> TestResult
 *   POST   /api/stations/:id/logger/test        -> TestResult (writes a test object to the logger's storage)
 *   POST   /api/stations/:id/radiotools/test    -> TestResult (reads today's planning from RadioTools)
 *
 *   GET    /api/listeners/current               -> CurrentListener[]
 *   GET    /api/listeners/history?range=&stationId= -> ListenerHistory
 *   GET    /api/listeners/summary?range=&stationId= -> ListenerSummary
 *
 *   GET    /api/events?stationId=&limit=        -> EventRecord[]
 *
 *   GET    /api/settings                        -> Settings
 *   PUT    /api/settings         Settings       -> Settings
 *   POST   /api/settings/webhook/test           -> TestResult
 *
 *   GET    /api/users                           -> User[]
 *   POST   /api/users            CreateUserRequest -> User
 *   DELETE /api/users/:id                       -> { ok: true }
 *   PUT    /api/users/:id/password { password } -> { ok: true }
 *
 *   GET    /api/updates                         -> UpdateStatus (see updates.ts)
 *   POST   /api/updates/check    UpdateRequest  -> UpdateStatus
 *   POST   /api/updates/apply    UpdateRequest  -> UpdateStatus
 *
 * Machine endpoint, authenticated with the station's metadata token instead of a login:
 *   POST   /api/public/stations/:slug/metadata  NowPlayingRequest, header "Authorization: Bearer <token>"
 */

import type { Codec, OutputKind } from './codecs.ts';
import type { Station } from './schema.ts';
import type { StationRuntime } from './status.ts';

export interface ApiError {
  error: string;
  /** Field-level problems for form validation, keyed by dotted path ("streams.0.mount"). */
  fields?: Record<string, string>;
}

export interface User {
  id: number;
  username: string;
  createdAt: string;
}

export interface SessionInfo {
  user: User | null;
  /** True on a fresh install: the admin account still has to be created. */
  setupRequired: boolean;
  /**
   * Creating the first account needs the setup code from the installation
   * (SETUP_CODE in .env), so a stranger who finds the address first cannot
   * claim the dashboard.
   */
  setupCodeRequired: boolean;
}

export interface LoginRequest {
  username: string;
  password: string;
}
export type CreateUserRequest = LoginRequest;

export interface SetupRequest extends LoginRequest {
  /** Required when SessionInfo.setupCodeRequired is true. */
  setupCode?: string;
}

export interface CreateStationRequest {
  name: string;
  /** Optional; derived from the name when missing. */
  slug?: string;
}

export interface SaveStationResponse {
  station: Station;
  /** How the engine reacted to the change. Null if the engine could not be reached. */
  apply: { action: 'started' | 'restarted' | 'stopped' | 'unchanged' | 'rejected'; error?: string } | null;
}

export interface ForceSourceRequest {
  /** "auto", an input id, or "fallback". */
  source: string;
}

export interface NowPlayingRequest {
  title: string;
  artist?: string;
}

/** Imported by the Windows client ("AudioStack Link"). */
export interface ClientConfig {
  audiostack: 1;
  name: string;
  host: string;
  port: number;
  passphrase: string;
  latencyMs: number;
  streamId: string;
}

/** How the delivery of one station's events to PostHog is going. */
export interface PostHogStatus {
  /** Switched on for the station, with a host and a key. */
  enabled: boolean;
  lastError: string | null;
  lastSuccessAt: string | null;
  /** Events waiting to be sent. */
  queued: number;
  sent: number;
}

export interface SystemInfo {
  version: string;
  /** Inclusive UDP port range published for SRT inputs. */
  srtPorts: { min: number; max: number };
  /** Ports already used by any station input. */
  usedSrtPorts: number[];
  /** Base URL used to build listen URLs (settings value, or a guess from the request). */
  publicStreamUrl: string;
  srtHost: string;
  engine: { ok: boolean; version: string | null; liquidsoapVersion: string | null; error: string | null };
  icecast: { ok: boolean; version: string | null; error: string | null };
  /** Keyed by station id. */
  posthog: Record<string, PostHogStatus>;
}

export interface StreamListeners {
  streamId: string;
  listeners: number;
}

export interface LiveSnapshot {
  time: string;
  engineOk: boolean;
  icecastOk: boolean;
  /** Keyed by station id. */
  stations: Record<string, StationRuntime>;
  /** Current listeners per station id. */
  listeners: Record<string, { total: number; streams: StreamListeners[] }>;
}

export interface CurrentListener {
  stationId: string;
  streamId: string;
  protocol: OutputKind;
  codec: Codec;
  ip: string;
  userAgent: string;
  /** Player or app family, for example "VLC" or "Chrome". */
  client: string;
  connectedSec: number;
}

export type HistoryRange = '1h' | '24h' | '7d' | '30d';

export interface ListenerHistory {
  range: HistoryRange;
  /** Bucket width in seconds. */
  stepSec: number;
  /** Bucket start times (ISO 8601). */
  times: string[];
  series: { stationId: string; streamId: string | null; values: number[] }[];
}

export interface ListenerSummary {
  range: HistoryRange;
  sessions: number;
  uniqueListeners: number;
  listeningHours: number;
  avgSessionSec: number;
  peakListeners: number;
  peakAt: string | null;
  topClients: { client: string; sessions: number; hours: number }[];
  byStream: { stationId: string; streamId: string; sessions: number; hours: number }[];
}

export type EventLevel = 'info' | 'warning' | 'error';

export interface EventRecord {
  id: number;
  time: string;
  stationId: string | null;
  level: EventLevel;
  /** Machine name, for example "failover", "input_connected", "config_applied". */
  type: string;
  message: string;
}

export interface TestResult {
  ok: boolean;
  error?: string;
  /** The test passed, but something still has to be done before this has any effect. */
  warning?: string;
}
