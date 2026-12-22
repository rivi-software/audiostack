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

function list(name: string): string[] {
  return (process.env[name] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export const VERSION = '0.1.0';

export const config = {
  port: int('PORT', 3000),
  /** SQLite database and other controller state. */
  dataDir: process.env.DATA_DIR ?? '/data',
  /** Emergency files; the engine reads the same volume. */
  mediaDir: process.env.MEDIA_DIR ?? '/media',
  /** Where icecast.xml is written; the Icecast container reads the same volume. */
  icecastConfigDir: process.env.ICECAST_CONFIG_DIR ?? '/icecast-config',
  /** Built dashboard (static files). */
  webDir: process.env.WEB_DIR ?? '/app/web',

  engine: {
    url: (process.env.ENGINE_URL ?? 'http://engine:9100').replace(/\/+$/, ''),
    token: required('ENGINE_TOKEN'),
  },

  updater: {
    url: (process.env.UPDATER_URL ?? 'http://updater:9200').replace(/\/+$/, ''),
    /** Falls back to the engine's token, as docker-compose.yml does. */
    token: process.env.UPDATER_TOKEN || required('ENGINE_TOKEN'),
  },

  icecast: {
    /** Base URL of Icecast as seen from the controller. */
    url: (process.env.ICECAST_URL ?? 'http://icecast:8000').replace(/\/+$/, ''),
    /** Host and port of Icecast as seen from the engine. */
    host: process.env.ICECAST_HOST ?? 'icecast',
    port: int('ICECAST_PORT', 8000),
    hostname: process.env.ICECAST_HOSTNAME ?? 'localhost',
    sourcePassword: required('ICECAST_SOURCE_PASSWORD'),
    adminPassword: required('ICECAST_ADMIN_PASSWORD'),
    relayPassword: process.env.ICECAST_RELAY_PASSWORD || required('ICECAST_SOURCE_PASSWORD'),
    maxClients: int('ICECAST_MAX_CLIENTS', 5000),
    /** Reverse proxies whose X-Forwarded-For Icecast may trust (fnmatch patterns). */
    trustedProxies: list('ICECAST_TRUSTED_PROXIES'),
  },

  /** Inclusive UDP port range published for SRT inputs. */
  srtPorts: { min: int('SRT_PORT_MIN', 9000), max: int('SRT_PORT_MAX', 9019) },

  /** Defaults shown until the operator fills in the settings page. */
  defaultPublicStreamUrl: process.env.PUBLIC_STREAM_URL ?? '',
  defaultSrtHost: process.env.SRT_HOST ?? '',

  ffmpeg: process.env.FFMPEG_BIN ?? 'ffmpeg',
  ffprobe: process.env.FFPROBE_BIN ?? 'ffprobe',

  /**
   * Needed once, to create the first account. Empty turns the check off,
   * which is only acceptable when the dashboard is not reachable by others.
   */
  setupCode: (process.env.SETUP_CODE ?? '').trim(),

  /** Largest emergency file upload, in megabytes. */
  maxUploadMb: int('MAX_UPLOAD_MB', 300),
  /**
   * The dashboard is reached through a reverse proxy that sets X-Forwarded-*.
   * Turn this off when the port is exposed directly.
   */
  trustProxy: (process.env.TRUST_PROXY ?? 'true') !== 'false',
};
