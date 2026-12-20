import { CODEC_INFO, nominalBitsPerSecond } from './codecs.ts';
import { LOGGER_FILE_INFO } from './logger.ts';
import { LOGGER_CODEC, loggerConfigured, type LoggerSettings, type Station, type Stream } from './schema.ts';
import { hlsVariantName } from './urls.ts';

export interface ScriptOptions {
  /** Absolute path of lib.liq inside the engine container. */
  libPath: string;
  /** Local control port of this station process. */
  httpPort: number;
  /** JSON file with live-tunable settings (see RuntimeSettings). */
  runtimePath: string;
  /** Directory this station writes HLS playlists and segments to. */
  hlsDir: string;
  /** Where the emergency file lives, whether or not it exists yet. */
  fallbackPath: string;
  /** Directory this station's logger writes its hourly files to. */
  loggerDir: string;
  icecast: { host: string; port: number; sourcePassword: string };
}

/** Settings a running station accepts without a restart. Mirrors the record parsed in lib.liq. */
export interface RuntimeSettings {
  silence_enabled: boolean;
  threshold_db: number;
  max_silence: number;
  min_audio: number;
  /** "" for automatic source selection. */
  forced: string;
  /** Record with the logger. Only has an effect when the script has a logger output. */
  logger: boolean;
}

export function runtimeSettings(station: Pick<Station, 'silence' | 'logger'>, forced: string): RuntimeSettings {
  return {
    silence_enabled: station.silence.enabled,
    threshold_db: station.silence.thresholdDb,
    max_silence: station.silence.maxSilenceSec,
    min_audio: station.silence.minAudioSec,
    forced,
    logger: station.logger.enabled && loggerConfigured(station.logger),
  };
}

/**
 * Quote a value as a Liquidsoap string literal.
 * Besides quotes and backslashes this neutralises "#{", which Liquidsoap would
 * otherwise evaluate as code inside the string.
 */
export function liqString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '#') out += '\\x23';
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

/** Liquidsoap floats need a decimal point. */
export function liqFloat(value: number): string {
  if (!Number.isFinite(value)) throw new Error(`Not a finite number: ${value}`);
  const text = String(value);
  return /[.e]/.test(text) ? text : `${text}.0`;
}

function audioEncoder(stream: Stream): string {
  const rate = `ar=${stream.sampleRate}, ac=${stream.channels}`;
  const bitrate = `b="${stream.bitrate}k"`;
  switch (stream.codec) {
    case 'mp3':
      return `%audio(codec="libmp3lame", ${bitrate}, ${rate})`;
    case 'aac':
      return `%audio(codec="libfdk_aac", ${bitrate}, ${rate}, profile="aac_low")`;
    case 'he-aac':
      return `%audio(codec="libfdk_aac", ${bitrate}, ${rate}, profile="aac_he")`;
    case 'he-aac-v2':
      return `%audio(codec="libfdk_aac", ${bitrate}, ${rate}, profile="aac_he_v2")`;
    case 'opus':
      return `%audio(codec="libopus", ${bitrate}, ${rate})`;
    case 'vorbis':
      return `%audio(codec="libvorbis", ${bitrate}, ${rate})`;
    case 'flac':
      return `%audio(codec="flac", sample_format="s16", ${rate})`;
  }
}

/**
 * Encoder expression for an Icecast mount.
 * `toFile` is for emergency copies: a bare frame stream without the ID3 tag and
 * Xing header a seekable MP3 file would otherwise start with.
 */
export function icecastEncoder(stream: Stream, toFile = false): string {
  const audio = audioEncoder(stream);
  switch (stream.codec) {
    case 'mp3':
      return toFile ? `%ffmpeg(format="mp3", id3v2_version=0, write_xing=0, ${audio})` : `%ffmpeg(format="mp3", ${audio})`;
    case 'aac':
    case 'he-aac':
    case 'he-aac-v2':
      return `%ffmpeg(format="adts", ${audio})`;
    case 'opus':
    case 'vorbis':
    case 'flac':
      return `%ffmpeg(format="ogg", ${audio})`;
  }
}

/** Encoder expression for an HLS rendition, including the fields of its master playlist entry. */
export function hlsEncoder(stream: Stream): string {
  const audio = audioEncoder(stream);
  const info = CODEC_INFO[stream.codec];
  // Container overhead on top of the audio bitrate.
  const bandwidth = Math.round(nominalBitsPerSecond(stream.codec, stream.bitrate, stream.sampleRate, stream.channels) * 1.1) + 4000;
  if (stream.codec === 'flac') {
    // FLAC is only valid in fragmented MP4 segments.
    return (
      `%ffmpeg(format="mp4", movflags="+dash+skip_sidx+skip_trailer+frag_custom", frag_duration=10, strict="-2", ${audio})` +
      `.{bandwidth = ${bandwidth}, codecs = "${info.hlsCodec}", extname = "m4s"}`
    );
  }
  return `%ffmpeg(format="mpegts", ${audio}).{bandwidth = ${bandwidth}, codecs = "${info.hlsCodec}"}`;
}

/** Encoder expression for the logger's files. Always 48 kHz stereo, like the program bus. */
export function loggerEncoder(logger: Pick<LoggerSettings, 'format' | 'bitrate'>): string {
  const codec = LOGGER_CODEC[logger.format];
  const audio = audioEncoder({ codec, bitrate: logger.bitrate, sampleRate: 48000, channels: 2 } as Stream);
  switch (logger.format) {
    case 'mp3':
      return `%ffmpeg(format="mp3", ${audio})`;
    case 'aac':
      return `%ffmpeg(format="adts", ${audio})`;
    case 'opus':
      return `%ffmpeg(format="ogg", ${audio})`;
    case 'flac':
      return `%ffmpeg(format="flac", ${audio})`;
  }
}

/**
 * Build the Liquidsoap script of one station.
 * Everything that differs between stations is in here; the behaviour lives in lib.liq.
 * Two scripts are equal exactly when a running station needs no restart.
 */
export function generateStationScript(station: Station, opts: ScriptOptions): string {
  const inputs = station.inputs.filter((i) => i.enabled);
  const icecast = station.streams.filter((s) => s.enabled && s.output === 'icecast');
  const hls = station.streams.filter((s) => s.enabled && s.output === 'hls');

  const lines: string[] = [
    `# Generated by AudioStack. Do not edit: this file is overwritten on every change.`,
    `let STATION_ID = ${liqString(station.id)}`,
    `let STATION_NAME = ${liqString(station.name)}`,
    `let STATION_DESCRIPTION = ${liqString(station.description)}`,
    `let STATION_GENRE = ${liqString(station.genre)}`,
    `let STATION_URL = ${liqString(station.website)}`,
    `let HTTP_PORT = ${opts.httpPort}`,
    `let RUNTIME_PATH = ${liqString(opts.runtimePath)}`,
    `let FALLBACK_PATH = ${liqString(opts.fallbackPath)}`,
    `let ICECAST_HOST = ${liqString(opts.icecast.host)}`,
    `let ICECAST_PORT = ${opts.icecast.port}`,
    `let ICECAST_PASSWORD = ${liqString(opts.icecast.sourcePassword)}`,
    ``,
    `%include ${liqString(opts.libPath)}`,
    ``,
  ];

  for (const input of inputs) {
    lines.push(`let in_${input.id} = create_input(input_id=${liqString(input.id)}, port=${input.port}, passphrase=${liqString(input.passphrase)})`);
  }
  const inputList = inputs.map((i) => `(${liqString(i.id)}, in_${i.id})`).join(', ');
  lines.push(`let radio = create_radio(inputs=[${inputList}])`, ``);

  for (const stream of icecast) {
    const mime = CODEC_INFO[stream.codec].mime;
    lines.push(
      `output_icecast(stream_id=${liqString(stream.id)}, mount=${liqString(stream.mount)}, mime=${liqString(mime)}, send_icy=${mime !== 'audio/ogg'}, ${icecastEncoder(stream)}, radio)`,
    );
  }

  if (hls.length > 0) {
    lines.push(
      `output_hls(`,
      `  dir=${liqString(opts.hlsDir)},`,
      `  segment_duration=${liqFloat(station.hls.segmentDuration)},`,
      `  segments=${station.hls.segments},`,
      `  [`,
      hls.map((s) => `    (${liqString(hlsVariantName(s))}, ${hlsEncoder(s)})`).join(',\n'),
      `  ],`,
      `  radio`,
      `)`,
    );
  }

  // Only the format is part of the script. Recording on and off, and where the
  // files go, change without a restart.
  if (loggerConfigured(station.logger)) {
    lines.push(
      ``,
      `output_logger(dir=${liqString(opts.loggerDir)}, ext=${liqString(LOGGER_FILE_INFO[station.logger.format].ext)}, ${loggerEncoder(station.logger)}, radio)`,
    );
  }

  lines.push(``, `start_control_api(radio)`, ``);
  return lines.join('\n');
}

/**
 * A one-shot script that encodes the emergency file exactly like `stream`,
 * as fast as the machine allows, and then exits.
 */
export function generateFallbackCopyScript(stream: Stream, sourcePath: string, targetPath: string): string {
  return [
    `# Generated by AudioStack: emergency copy for an Icecast mount.`,
    `settings.log.stdout := true`,
    `settings.log.file := false`,
    `settings.log.level := 2`,
    `settings.init.allow_root := true`,
    `settings.frame.audio.samplerate := 48000`,
    `let s = once(single(${liqString(sourcePath)}))`,
    `let o = output.file(fallible=true, ${icecastEncoder(stream, true)}, ${liqString(targetPath)}, s)`,
    `o.on_stop(synchronous=true, fun () -> shutdown())`,
    `clock.assign_new(sync="none", [o])`,
    ``,
  ].join('\n');
}
