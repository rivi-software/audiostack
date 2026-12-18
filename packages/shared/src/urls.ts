import type { Station, Stream } from './schema.ts';

function trimBase(base: string): string {
  return base.replace(/\/+$/, '');
}

/** Public URL of the adaptive HLS playlist of a station. */
export function hlsUrl(base: string, station: Pick<Station, 'slug'>): string {
  return `${trimBase(base)}/hls/${station.slug}/master.m3u8`;
}

/** Public URL a listener opens for one stream. HLS renditions share the station master playlist. */
export function listenUrl(base: string, station: Pick<Station, 'slug'>, stream: Pick<Stream, 'output' | 'mount'>): string {
  return stream.output === 'hls' ? hlsUrl(base, station) : `${trimBase(base)}${stream.mount}`;
}

/** URL the Windows client (or any SRT caller) can import. Latency is in milliseconds. */
export function srtUrl(host: string, port: number, passphrase: string, latencyMs = 300): string {
  return `srt://${host}:${port}?passphrase=${encodeURIComponent(passphrase)}&latency=${latencyMs}`;
}

/** Name of the HLS rendition (variant playlist and segment prefix) of a stream. */
export function hlsVariantName(stream: Pick<Stream, 'id'>): string {
  return `v_${stream.id}`;
}

/**
 * Location of a station's emergency file, relative to the media volume that
 * the controller writes and the engine reads. Fixed per station, so the file
 * can be added or replaced without restarting the station.
 */
export function fallbackRelativePath(stationId: string): string {
  return `${stationId}/fallback.flac`;
}
