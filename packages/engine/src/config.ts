function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is not set`);
    process.exit(1);
  }
  return value;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    console.error(`${name} must be a whole number, got "${raw}"`);
    process.exit(1);
  }
  return value;
}

export const VERSION = '0.1.0';

export const config = {
  /** Shared secret the controller presents on the internal API. */
  token: required('ENGINE_TOKEN'),
  /** Internal API, reachable by the controller only. */
  apiPort: int('ENGINE_PORT', 9100),
  /** Public HLS server (behind the reverse proxy). */
  hlsPort: int('HLS_PORT', 8080),
  /** Persisted desired state and generated scripts. */
  dataDir: process.env.DATA_DIR ?? '/data',
  /** HLS playlists and segments, one directory per station. */
  hlsDir: process.env.HLS_DIR ?? '/hls',
  /** Emergency files, written by the controller. */
  mediaDir: process.env.MEDIA_DIR ?? '/media',
  /** Emergency copies for Icecast mounts; the same volume is Icecast's webroot/fallback. */
  icecastFallbackDir: process.env.ICECAST_FALLBACK_DIR ?? '/icecast-fallback',
  /** Hourly logger files, one directory per station, kept until they are uploaded, and until RadioTools has the recordings cut from them. */
  loggerDir: process.env.LOGGER_DIR ?? `${process.env.DATA_DIR ?? '/data'}/logger`,
  /** Most a station's logger may keep on disk, while uploads fail or for RadioTools; the oldest files go first. */
  loggerBacklogBytes: int('LOGGER_BACKLOG_MB', 10_240) * 1024 * 1024,
  /** How often finished logger files are looked for. */
  loggerScanMs: int('LOGGER_SCAN_MS', 20_000),
  /** How often RadioTools' planning is read for the broadcasts that get a recording. */
  onDemandPollMs: int('ONDEMAND_POLL_MS', 300_000),
  libPath: process.env.LIQ_LIB ?? '/app/liq/lib.liq',
  liquidsoapBin: process.env.LIQUIDSOAP_BIN ?? 'liquidsoap',
  /** First local control port handed to a station process. */
  controlPortBase: int('CONTROL_PORT_BASE', 7100),
  /** A started station must stay up this long before the change counts as applied. */
  startStableMs: int('START_STABLE_MS', 4000),
};
