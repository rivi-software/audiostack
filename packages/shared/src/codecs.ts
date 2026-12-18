/**
 * Codec catalog. One place that says what each codec can do, which outputs it
 * supports and how it is announced to players. The Liquidsoap generator, the
 * API validation and the dashboard forms all read from here.
 */

export const CODECS = ['mp3', 'aac', 'he-aac', 'he-aac-v2', 'opus', 'vorbis', 'flac'] as const;
export type Codec = (typeof CODECS)[number];

export const OUTPUT_KINDS = ['icecast', 'hls'] as const;
export type OutputKind = (typeof OUTPUT_KINDS)[number];

export interface CodecInfo {
  label: string;
  /** Short note shown next to the codec in the dashboard. */
  hint: string;
  lossless: boolean;
  /** Selectable bitrates in kbps. Empty for lossless codecs. */
  bitrates: number[];
  defaultBitrate: number;
  sampleRates: number[];
  channels: number[];
  outputs: OutputKind[];
  /** Suggested mount extension, e.g. "/station.mp3". */
  ext: string;
  /** Content-Type sent to Icecast. */
  mime: string;
  /** RFC 6381 codec string for the HLS master playlist. */
  hlsCodec?: string;
}

export const CODEC_INFO: Record<Codec, CodecInfo> = {
  mp3: {
    label: 'MP3',
    hint: 'Plays everywhere. Use 128 to 192 kbps.',
    lossless: false,
    bitrates: [64, 96, 128, 160, 192, 256, 320],
    defaultBitrate: 192,
    sampleRates: [44100, 48000],
    channels: [1, 2],
    outputs: ['icecast', 'hls'],
    ext: 'mp3',
    mime: 'audio/mpeg',
    hlsCodec: 'mp4a.40.34',
  },
  aac: {
    label: 'AAC-LC',
    hint: 'Better than MP3 at the same bitrate. Good default for apps and HLS.',
    lossless: false,
    bitrates: [64, 96, 128, 160, 192, 256, 320],
    defaultBitrate: 128,
    sampleRates: [44100, 48000],
    channels: [1, 2],
    outputs: ['icecast', 'hls'],
    ext: 'aac',
    mime: 'audio/aac',
    hlsCodec: 'mp4a.40.2',
  },
  'he-aac': {
    label: 'HE-AAC v1',
    hint: 'For mobile data. Sounds good from 48 to 96 kbps.',
    lossless: false,
    bitrates: [32, 48, 64, 80, 96, 128],
    defaultBitrate: 64,
    sampleRates: [44100, 48000],
    channels: [1, 2],
    outputs: ['icecast', 'hls'],
    ext: 'aac',
    mime: 'audio/aacp',
    hlsCodec: 'mp4a.40.5',
  },
  'he-aac-v2': {
    label: 'HE-AAC v2',
    hint: 'Lowest bitrates, stereo only. Use 24 to 48 kbps.',
    lossless: false,
    bitrates: [16, 24, 32, 48, 56],
    defaultBitrate: 32,
    sampleRates: [44100, 48000],
    channels: [2],
    outputs: ['icecast', 'hls'],
    ext: 'aac',
    mime: 'audio/aacp',
    hlsCodec: 'mp4a.40.29',
  },
  opus: {
    label: 'Opus',
    hint: 'Best quality per bit. Works in browsers, not in most hardware radios.',
    lossless: false,
    bitrates: [32, 48, 64, 96, 128, 160, 192, 256],
    defaultBitrate: 96,
    sampleRates: [48000],
    channels: [1, 2],
    outputs: ['icecast'],
    ext: 'opus',
    mime: 'audio/ogg',
  },
  vorbis: {
    label: 'Ogg Vorbis',
    hint: 'Open format, mostly for legacy players.',
    lossless: false,
    bitrates: [64, 96, 128, 160, 192, 256, 320],
    defaultBitrate: 128,
    sampleRates: [44100, 48000],
    channels: [1, 2],
    outputs: ['icecast'],
    ext: 'ogg',
    mime: 'audio/ogg',
  },
  flac: {
    label: 'FLAC (lossless)',
    hint: 'Lossless, about 700 to 1000 kbps. For rebroadcast links and archiving.',
    lossless: true,
    bitrates: [],
    defaultBitrate: 0,
    sampleRates: [44100, 48000],
    channels: [1, 2],
    outputs: ['icecast', 'hls'],
    ext: 'flac',
    mime: 'audio/ogg',
    hlsCodec: 'fLaC',
  },
};

/** Rough network bitrate in bits per second, used for HLS BANDWIDTH and for display. */
export function nominalBitsPerSecond(codec: Codec, bitrateKbps: number, sampleRate: number, channels: number): number {
  if (CODEC_INFO[codec].lossless) {
    // 16-bit PCM compressed to roughly 60 %.
    return Math.round(sampleRate * channels * 16 * 0.6);
  }
  return bitrateKbps * 1000;
}

export function describeStreamFormat(codec: Codec, bitrateKbps: number): string {
  const info = CODEC_INFO[codec];
  return info.lossless ? info.label : `${info.label} ${bitrateKbps} kbps`;
}
