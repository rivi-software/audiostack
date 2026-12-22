/**
 * MP3 for tests, without an encoder: silent frames with a real header.
 * 128 kbps, 48 kHz, stereo: 384 bytes and 24 ms per frame.
 */
export const FRAME_BYTES = 384;
export const FRAME_SEC = 0.024;
export const HEADER = [0xff, 0xfb, 0x94, 0x00];

/** `count` frames. Each carries its number in its last four bytes, so a test can tell which frames a cut holds. */
export function frames(count: number, first = 0): Uint8Array {
  const out = new Uint8Array(count * FRAME_BYTES);
  const view = new DataView(out.buffer);
  for (let i = 0; i < count; i++) {
    out.set(HEADER, i * FRAME_BYTES);
    view.setUint32((i + 1) * FRAME_BYTES - 4, first + i);
  }
  return out;
}

/** The numbers of the frames in `bytes`, which must be whole frames. */
export function frameNumbers(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numbers: number[] = [];
  for (let at = 0; at + FRAME_BYTES <= bytes.length; at += FRAME_BYTES) numbers.push(view.getUint32(at + FRAME_BYTES - 4));
  return numbers;
}

/** What ffmpeg puts in front of a file it cannot seek back in: an ID3v2 tag and an "Info" frame without counts. */
export function encoderPreamble(): Uint8Array {
  const id3 = new Uint8Array(45);
  id3.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 35], 0);
  const info = new Uint8Array(FRAME_BYTES);
  info.set(HEADER, 0);
  info.set([0x49, 0x6e, 0x66, 0x6f], 36);
  return concat(id3, info);
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** An hour file as the logger writes it: preamble, then `count` frames. */
export function hourFile(count: number, first = 0): Uint8Array {
  return concat(encoderPreamble(), frames(count, first));
}
