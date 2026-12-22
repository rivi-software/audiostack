/**
 * Cutting MP3 without decoding it.
 *
 * An MP3 file is a row of frames that each carry their own header and last a
 * fixed time (24 ms at 48 kHz). So a piece of a recording is a range of
 * frames, and several files in a row are their frames one after another: no
 * encoder is needed, and nothing is lost in quality. The engine image has no
 * ffmpeg program, and this needs none.
 *
 * A cut that starts in the middle of a recording can open with a few
 * milliseconds a player cannot decode (a frame may borrow bits from the one
 * before it). Players skip that silently.
 */

/** Reads bytes [start, end) of a file. May return fewer at the end of the file. */
export type RangeReader = (start: number, end: number) => Promise<Uint8Array>;

export interface Mp3Frame {
  /** Bytes of the whole frame, header included. */
  size: number;
  /** Samples per channel in the frame. */
  samples: number;
  sampleRate: number;
  /** 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5, as in the header. */
  version: number;
  mono: boolean;
  /** The header has a CRC after it. */
  crc: boolean;
}

const BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const SAMPLE_RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/** The Layer III frame that starts with these four bytes, or null when they are no frame header. */
export function parseMp3Header(b0: number, b1: number, b2: number, b3: number): Mp3Frame | null {
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const version = (b1 >> 3) & 3;
  const layer = (b1 >> 1) & 3;
  if (version === 1 || layer !== 1) return null;
  const bitrateIndex = b2 >> 4;
  const rateIndex = (b2 >> 2) & 3;
  if (bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const sampleRate = SAMPLE_RATES[version]?.[rateIndex];
  const bitrate = (version === 3 ? BITRATES_V1 : BITRATES_V2)[bitrateIndex];
  if (!sampleRate || !bitrate) return null;
  const samples = version === 3 ? 1152 : 576;
  const padding = (b2 >> 1) & 1;
  return {
    size: Math.floor(((samples / 8) * bitrate * 1000) / sampleRate) + padding,
    samples,
    sampleRate,
    version,
    mono: b3 >> 6 === 3,
    crc: (b1 & 1) === 0,
  };
}

/** Bytes between the header and the audio data: where a Xing or Info tag sits. */
function sideInfoBytes(frame: Pick<Mp3Frame, 'version' | 'mono'>): number {
  if (frame.version === 3) return frame.mono ? 17 : 32;
  return frame.mono ? 9 : 17;
}

/** A piece of a file that holds whole frames, one after another. */
export interface FrameRun {
  offset: number;
  length: number;
}

export interface Mp3Scan {
  /** Audio frames in the whole file. */
  frames: number;
  /** Seconds one frame lasts. 0 for a file without frames. */
  frameSec: number;
  /** The frames that start inside the asked window, as byte ranges. */
  runs: FrameRun[];
  /** How many frames `runs` holds. */
  selected: number;
  /** The four header bytes of the first selected frame. */
  header: Uint8Array | null;
}

const CHUNK = 1024 * 1024;

/**
 * Walk the frames of an MP3 file of `size` bytes, and pick the ones that
 * start at or after `fromSec` and before `toSec`, counted from the start of
 * the file. Skips an ID3 tag, the info frame an encoder puts in front, and
 * anything else that is not a frame. A frame the file ends in the middle of
 * does not count.
 */
export async function scanMp3(read: RangeReader, size: number, fromSec: number, toSec: number): Promise<Mp3Scan> {
  const scan: Mp3Scan = { frames: 0, frameSec: 0, runs: [], selected: 0, header: null };
  let base = 0;
  let buf: Uint8Array = new Uint8Array(0);
  /** Make bytes [pos, pos + need) available, as far as the file has them. */
  const load = async (pos: number, need: number): Promise<boolean> => {
    if (pos >= base && pos + need <= base + buf.length) return true;
    if (pos + need > size) return false;
    base = pos;
    buf = await read(pos, Math.min(size, pos + Math.max(CHUNK, need)));
    return buf.length >= need;
  };
  const headerAt = async (pos: number): Promise<Mp3Frame | null> => {
    if (!(await load(pos, 4))) return null;
    const i = pos - base;
    return parseMp3Header(buf[i] ?? 0, buf[i + 1] ?? 0, buf[i + 2] ?? 0, buf[i + 3] ?? 0);
  };

  let pos = 0;
  // An ID3v2 tag: "ID3", version, flags, and its length in four 7-bit bytes.
  if ((await load(0, 10)) && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    pos = 10 + (((buf[6] ?? 0) & 0x7f) << 21) + (((buf[7] ?? 0) & 0x7f) << 14) + (((buf[8] ?? 0) & 0x7f) << 7) + ((buf[9] ?? 0) & 0x7f);
  }

  let synced = false;
  let first = true;
  let last: FrameRun | undefined;
  while (pos + 4 <= size) {
    const frame = await headerAt(pos);
    if (!frame) {
      synced = false;
      pos += 1;
      continue;
    }
    // The file ends in the middle of this frame.
    if (pos + frame.size > size) break;
    if (!synced) {
      // Two bytes of noise can look like a header: believe it only when a frame follows, or the file ends there.
      const next = pos + frame.size + 4 <= size ? await headerAt(pos + frame.size) : frame;
      if (!next || next.sampleRate !== frame.sampleRate || next.version !== frame.version) {
        pos += 1;
        continue;
      }
      synced = true;
    }
    if (first) {
      first = false;
      scan.frameSec = frame.samples / frame.sampleRate;
      // The encoder's own info frame holds no audio.
      const tag = pos + 4 + (frame.crc ? 2 : 0) + sideInfoBytes(frame);
      if (tag + 4 <= pos + frame.size && (await load(tag, 4))) {
        const word = String.fromCharCode(...buf.subarray(tag - base, tag - base + 4));
        if (word === 'Xing' || word === 'Info') {
          pos += frame.size;
          continue;
        }
      }
    }
    const at = scan.frames * scan.frameSec;
    if (at >= fromSec && at < toSec) {
      if (!scan.header && (await load(pos, 4))) scan.header = buf.slice(pos - base, pos - base + 4);
      if (last && last.offset + last.length === pos) last.length += frame.size;
      else {
        last = { offset: pos, length: frame.size };
        scan.runs.push(last);
      }
      scan.selected += 1;
    }
    scan.frames += 1;
    pos += frame.size;
  }
  return scan;
}

/**
 * The frame a player reads the length of the file from: an "Info" frame that
 * states how many frames and bytes follow. It is a silent frame of the same
 * kind as the audio, so players that do not know it play 24 ms of silence.
 *
 * RadioTools needs it: a file over 32 MiB is only taken when it states its
 * length.
 */
export function infoFrame(header: Uint8Array, frames: number, audioBytes: number): Uint8Array {
  const b0 = header[0] ?? 0;
  // No CRC, so the tag sits right after the side information.
  const b1 = (header[1] ?? 0) | 1;
  const b3 = header[3] ?? 0;
  // The frame must have room for the tag: take the first bitrate, from the audio's own upward, that gives it.
  let b2 = (header[2] ?? 0) & ~0x02;
  let frame = parseMp3Header(b0, b1, b2, b3);
  if (!frame) throw new Error('Not an MP3 frame header');
  const tagAt = 4 + sideInfoBytes(frame);
  for (let index = b2 >> 4; frame.size < tagAt + 16 && index < 14; index++) {
    b2 = ((index + 1) << 4) | (b2 & 0x0f);
    frame = parseMp3Header(b0, b1, b2, b3) ?? frame;
  }
  const out = new Uint8Array(frame.size);
  out.set([b0, b1, b2, b3], 0);
  out.set([0x49, 0x6e, 0x66, 0x6f], tagAt); // "Info"
  const view = new DataView(out.buffer);
  view.setUint32(tagAt + 4, 0x03); // The frame count and the byte count follow.
  view.setUint32(tagAt + 8, frames);
  view.setUint32(tagAt + 12, audioBytes + frame.size);
  return out;
}
