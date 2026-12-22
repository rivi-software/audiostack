import {
  DEFAULT_HLS,
  DEFAULT_LOGGER,
  DEFAULT_POSTHOG,
  DEFAULT_RADIOTOOLS,
  DEFAULT_SILENCE,
  StationInputSchema,
  StationSchema,
  newId,
  newStationInput,
  slugify,
  SlugSchema,
  type CreateStationRequest,
  type FallbackFile,
  type Station,
} from '@audiostack/shared';
import { config } from './config.ts';
import { db } from './db.ts';
import { HttpError, invalid } from './http.ts';

interface StationRow {
  id: string;
  slug: string;
  config: string;
  created_at: string;
  updated_at: string;
}

function hydrateLogger(stored: unknown): Station['logger'] {
  const logger = (stored ?? {}) as Partial<Station['logger']>;
  return { ...DEFAULT_LOGGER, ...logger, storage: { ...DEFAULT_LOGGER.storage, ...logger.storage } };
}

/** Stored documents may predate a field; give those fields their default. */
function hydrate(row: StationRow): Station | null {
  try {
    const stored = JSON.parse(row.config) as Record<string, unknown>;
    const candidate = {
      description: '',
      genre: '',
      website: '',
      enabled: true,
      inputs: [],
      streams: [],
      silence: DEFAULT_SILENCE,
      maxListeners: 0,
      hls: DEFAULT_HLS,
      icecastFallback: true,
      fallback: null,
      metadataToken: '',
      ...stored,
      posthog: { ...DEFAULT_POSTHOG, ...(stored.posthog as object | undefined) },
      logger: hydrateLogger(stored.logger),
      radiotools: { ...DEFAULT_RADIOTOOLS, ...(stored.radiotools as object | undefined) },
      id: row.id,
      slug: row.slug,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    const parsed = StationSchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
    console.error(`stations: stored config of ${row.slug} is invalid:`, parsed.error.issues[0]);
    return null;
  } catch (err) {
    console.error(`stations: cannot read ${row.slug}:`, err);
    return null;
  }
}

export function listStations(): Station[] {
  const rows = db.query('SELECT * FROM stations ORDER BY created_at, id').all() as StationRow[];
  return rows.map(hydrate).filter((s): s is Station => s !== null);
}

export function getStation(id: string): Station {
  const row = db.query('SELECT * FROM stations WHERE id = ?').get(id) as StationRow | null;
  const station = row ? hydrate(row) : null;
  if (!station) throw new HttpError(404, 'Unknown station');
  return station;
}

export function findStationBySlug(slug: string): Station | null {
  const row = db.query('SELECT * FROM stations WHERE slug = ?').get(slug) as StationRow | null;
  return row ? hydrate(row) : null;
}

function save(station: Station): Station {
  const { id, slug, createdAt, updatedAt, ...rest } = station;
  db.query(
    `INSERT INTO stations (id, slug, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET slug = excluded.slug, config = excluded.config, updated_at = excluded.updated_at`,
  ).run(id, slug, JSON.stringify(rest), createdAt, updatedAt);
  return station;
}

/** SRT ports taken by any input, optionally ignoring one station. */
export function usedSrtPorts(exceptStationId?: string): number[] {
  return listStations()
    .filter((s) => s.id !== exceptStationId)
    .flatMap((s) => s.inputs.map((i) => i.port));
}

export function nextFreeSrtPort(taken: Iterable<number>): number | null {
  const used = new Set(taken);
  for (let port = config.srtPorts.min; port <= config.srtPorts.max; port++) {
    if (!used.has(port)) return port;
  }
  return null;
}

function usedMounts(exceptStationId?: string): Set<string> {
  return new Set(
    listStations()
      .filter((s) => s.id !== exceptStationId)
      .flatMap((s) => s.streams.filter((x) => x.output === 'icecast').map((x) => x.mount.toLowerCase())),
  );
}

export function createStation(request: CreateStationRequest): Station {
  const name = typeof request.name === 'string' ? request.name.trim() : '';
  if (name.length < 1 || name.length > 80) throw new HttpError(400, 'Give the station a name (max 80 characters)', { name: 'Required' });

  let slug = request.slug?.trim() || slugify(name);
  const parsedSlug = SlugSchema.safeParse(slug);
  if (!parsedSlug.success) throw new HttpError(400, parsedSlug.error.issues[0]?.message ?? 'Invalid slug', { slug: 'Invalid' });
  const slugs = new Set(listStations().map((s) => s.slug));
  if (request.slug && slugs.has(slug)) throw new HttpError(409, 'Another station uses this short name', { slug: 'Already in use' });
  for (let n = 2; slugs.has(slug); n++) slug = `${slugify(name).slice(0, 36)}-${n}`;

  const port = nextFreeSrtPort(usedSrtPorts());
  const input = newStationInput(name, slug, port ?? config.srtPorts.min);
  // Without a free port the station starts without an input; the dashboard explains why.
  if (port === null) input.inputs = [];

  const mounts = usedMounts();
  for (const stream of input.streams) {
    if (stream.output !== 'icecast') continue;
    const ext = stream.mount.slice(stream.mount.lastIndexOf('.'));
    for (let n = 2; mounts.has(stream.mount.toLowerCase()); n++) stream.mount = `/${slug}-${n}${ext}`;
    mounts.add(stream.mount.toLowerCase());
  }

  const now = new Date().toISOString();
  const station = StationSchema.parse({ ...input, fallback: null, metadataToken: newId(24), createdAt: now, updatedAt: now });
  return save(station);
}

export function updateStation(id: string, body: unknown): Station {
  const existing = getStation(id);
  const parsed = StationInputSchema.safeParse(body);
  if (!parsed.success) throw invalid(parsed.error);
  const input = parsed.data;
  if (input.id !== id) throw new HttpError(400, 'The station id cannot be changed');

  const fields: Record<string, string> = {};
  const other = findStationBySlug(input.slug);
  if (other && other.id !== id) fields.slug = 'Another station uses this short name';

  const takenPorts = new Set(usedSrtPorts(id));
  input.inputs.forEach((item, i) => {
    if (item.port < config.srtPorts.min || item.port > config.srtPorts.max) {
      fields[`inputs.${i}.port`] = `Use a port from ${config.srtPorts.min} to ${config.srtPorts.max}`;
    } else if (takenPorts.has(item.port)) {
      fields[`inputs.${i}.port`] = 'Another station uses this port';
    }
  });

  const takenMounts = usedMounts(id);
  input.streams.forEach((stream, i) => {
    if (stream.output === 'icecast' && takenMounts.has(stream.mount.toLowerCase())) {
      fields[`streams.${i}.mount`] = 'Another station uses this mount';
    }
  });

  const first = Object.entries(fields)[0];
  if (first) throw new HttpError(400, `${first[0]}: ${first[1]}`, fields);

  return save({
    ...input,
    // HLS renditions have no mount; keep the stored value clean.
    streams: input.streams.map((s) => (s.output === 'hls' ? { ...s, mount: '', maxListeners: 0 } : s)),
    fallback: existing.fallback,
    metadataToken: existing.metadataToken,
    createdAt: existing.createdAt,
    updatedAt: new Date().toISOString(),
  });
}

export function setStationFallback(id: string, fallback: FallbackFile | null): Station {
  const station = getStation(id);
  return save({ ...station, fallback, updatedAt: new Date().toISOString() });
}

/** A new now-playing token, or '' to turn the public endpoint off. */
export function setStationMetadataToken(id: string, token: string): Station {
  const station = getStation(id);
  return save({ ...station, metadataToken: token, updatedAt: new Date().toISOString() });
}

export function deleteStation(id: string): void {
  const result = db.query('DELETE FROM stations WHERE id = ?').run(id);
  if (result.changes === 0) throw new HttpError(404, 'Unknown station');
}
