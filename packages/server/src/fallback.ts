import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fallbackRelativePath, newId, type FallbackFile } from '@audiostack/shared';
import { config } from './config.ts';
import { HttpError } from './http.ts';

const CONVERT_TIMEOUT_MS = 5 * 60_000;
const MAX_DURATION_SEC = 6 * 3600;

export function fallbackPath(stationId: string): string {
  return join(config.mediaDir, fallbackRelativePath(stationId));
}

async function run(cmd: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  let proc;
  try {
    proc = Bun.spawn(cmd, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  } catch (err) {
    throw new HttpError(500, `Cannot run ${cmd[0]}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { code, stdout, stderr };
}

/**
 * Take an uploaded audio file of any common format and store it as the
 * station's emergency file.
 *
 * It is always converted to 48 kHz stereo FLAC at a fixed path. That proves
 * the upload is decodable before it is ever needed on air, spares the station
 * any resampling at the worst possible moment, and lets the file be replaced
 * without restarting the station.
 *
 * `beforeReplace` runs after the conversion, just before the file is put in
 * place; it throws to stop the change.
 */
export async function storeFallback(stationId: string, upload: File, beforeReplace: () => void = () => {}): Promise<FallbackFile> {
  if (upload.size === 0) throw new HttpError(400, 'The file is empty');
  if (upload.size > config.maxUploadMb * 1024 * 1024) throw new HttpError(413, `The file is larger than ${config.maxUploadMb} MB`);

  const target = fallbackPath(stationId);
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });
  const raw = join(dir, `upload-${newId(8)}`);
  const part = `${target}.part`;

  try {
    await Bun.write(raw, upload);

    const probe = await run(
      [config.ffprobe, '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name:format=duration', '-of', 'json', raw],
      30_000,
    );
    let info: { streams?: { codec_name?: string }[]; format?: { duration?: string } } = {};
    try {
      info = JSON.parse(probe.stdout || '{}') as typeof info;
    } catch {
      // Treated as "no audio" below.
    }
    if (probe.code !== 0 || !info.streams?.length) throw new HttpError(400, 'This file does not contain audio that can be decoded');
    const duration = Number(info.format?.duration ?? 0);
    if (!Number.isFinite(duration) || duration < 2) throw new HttpError(400, 'The emergency file must be at least 2 seconds long');
    if (duration > MAX_DURATION_SEC) throw new HttpError(400, 'The emergency file can be at most 6 hours long');

    const convert = await run(
      // -f flac: the ".part" suffix hides the format from ffmpeg.
      [config.ffmpeg, '-v', 'error', '-y', '-i', raw, '-map', '0:a:0', '-vn', '-ac', '2', '-ar', '48000', '-sample_fmt', 's16', '-c:a', 'flac', '-f', 'flac', part],
      CONVERT_TIMEOUT_MS,
    );
    if (convert.code !== 0) {
      throw new HttpError(400, `The file could not be converted: ${convert.stderr.trim().split('\n').pop() ?? 'unknown error'}`);
    }
    // The conversion took a while: the caller checks that the change is still allowed.
    beforeReplace();
    // Atomic: a station that is playing the old file keeps its open copy.
    await rename(part, target);
    return {
      name: upload.name.slice(0, 255) || 'emergency audio',
      size: Bun.file(target).size,
      durationSec: Math.round(duration * 10) / 10,
      uploadedAt: new Date().toISOString(),
      version: newId(8),
    };
  } finally {
    await rm(raw, { force: true });
    await rm(part, { force: true });
  }
}

export async function removeFallback(stationId: string): Promise<void> {
  await rm(fallbackPath(stationId), { force: true });
}

export async function removeStationMedia(stationId: string): Promise<void> {
  await rm(dirname(fallbackPath(stationId)), { recursive: true, force: true });
}
