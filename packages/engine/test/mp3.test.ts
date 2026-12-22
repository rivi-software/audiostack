import { describe, expect, test } from 'bun:test';
import { infoFrame, parseMp3Header, scanMp3, type RangeReader } from '../src/mp3.ts';
import { concat, encoderPreamble, FRAME_BYTES, FRAME_SEC, frameNumbers, frames, HEADER, hourFile } from './mp3-fixture.ts';

function reader(bytes: Uint8Array): RangeReader {
  return async (start, end) => bytes.subarray(start, end);
}

/** The frames a scan picked, by their number. */
function picked(bytes: Uint8Array, runs: { offset: number; length: number }[]): number[] {
  return runs.flatMap((run) => frameNumbers(bytes.subarray(run.offset, run.offset + run.length)));
}

describe('MP3 frame headers', () => {
  test('gives the size and length of a frame', () => {
    expect(parseMp3Header(0xff, 0xfb, 0x94, 0x00)).toEqual({ size: 384, samples: 1152, sampleRate: 48000, version: 3, mono: false, crc: false });
    // 128 kbps at 44.1 kHz: 417 bytes, and 418 with the padding bit.
    expect(parseMp3Header(0xff, 0xfb, 0x90, 0x00)?.size).toBe(417);
    expect(parseMp3Header(0xff, 0xfb, 0x92, 0x00)?.size).toBe(418);
    // MPEG-2, 64 kbps at 24 kHz, mono.
    expect(parseMp3Header(0xff, 0xf3, 0x84, 0xc0)).toMatchObject({ size: 192, samples: 576, sampleRate: 24000, version: 2, mono: true });
  });

  test('refuses what is no Layer III frame', () => {
    expect(parseMp3Header(0x00, 0xfb, 0x94, 0x00)).toBeNull();
    expect(parseMp3Header(0xff, 0xfd, 0x94, 0x00)).toBeNull(); // Layer II
    expect(parseMp3Header(0xff, 0xfb, 0xf4, 0x00)).toBeNull(); // bitrate 15
    expect(parseMp3Header(0xff, 0xfb, 0x04, 0x00)).toBeNull(); // free bitrate
    expect(parseMp3Header(0xff, 0xfb, 0x9c, 0x00)).toBeNull(); // sample rate 3
    expect(parseMp3Header(0xff, 0xeb, 0x94, 0x00)).toBeNull(); // reserved version
  });
});

describe('scanning an MP3 file', () => {
  test('counts the frames after the tag and the info frame of the encoder', async () => {
    const file = hourFile(1000);
    const scan = await scanMp3(reader(file), file.length, 0, Infinity);
    expect(scan).toMatchObject({ frames: 1000, selected: 1000, frameSec: FRAME_SEC });
    expect(scan.runs).toEqual([{ offset: encoderPreamble().length, length: 1000 * FRAME_BYTES }]);
    expect([...(scan.header ?? [])]).toEqual(HEADER);
  });

  test('picks the frames that start inside the window', async () => {
    const file = hourFile(1000);
    // 2.4 s to 4.8 s: frames 100 to 199.
    const scan = await scanMp3(reader(file), file.length, 2.4, 4.8);
    expect(scan.frames).toBe(1000);
    expect(scan.selected).toBe(100);
    const numbers = picked(file, scan.runs);
    expect(numbers[0]).toBe(100);
    expect(numbers.at(-1)).toBe(199);
  });

  test('a window before or after the file picks nothing, and still counts', async () => {
    const file = hourFile(50);
    expect(await scanMp3(reader(file), file.length, -20, -10)).toMatchObject({ frames: 50, selected: 0, runs: [], header: null });
    expect(await scanMp3(reader(file), file.length, 10, 20)).toMatchObject({ frames: 50, selected: 0, runs: [] });
  });

  test('steps over bytes that are no frame, and leaves a cut-off last frame out', async () => {
    const junk = new Uint8Array(100).fill(0x55);
    // "TAG" and 0xff bytes, as an ID3v1 tag at the end can hold.
    const tail = new Uint8Array(128).fill(0xff);
    tail.set([0x54, 0x41, 0x47], 0);
    const file = concat(frames(10), junk, frames(10, 10), frames(1, 20).subarray(0, 200));
    const scan = await scanMp3(reader(file), file.length, 0, Infinity);
    expect(scan.frames).toBe(20);
    expect(scan.runs).toEqual([
      { offset: 0, length: 10 * FRAME_BYTES },
      { offset: 10 * FRAME_BYTES + 100, length: 10 * FRAME_BYTES },
    ]);
    expect(picked(file, scan.runs)).toEqual([...Array(20).keys()]);

    const tagged = concat(frames(5), tail);
    expect((await scanMp3(reader(tagged), tagged.length, 0, Infinity)).frames).toBe(5);
  });

  test('reads a file larger than one chunk, whatever the reader returns per call', async () => {
    // 3000 frames is 1.1 MiB: more than the megabyte read at a time.
    const file = hourFile(3000);
    let calls = 0;
    const scan = await scanMp3(
      async (start, end) => {
        calls += 1;
        return file.subarray(start, end);
      },
      file.length,
      0,
      Infinity,
    );
    expect(scan.frames).toBe(3000);
    expect(scan.runs).toHaveLength(1);
    expect(calls).toBeGreaterThan(1);
  });

  test('an empty file, and one without frames, hold nothing', async () => {
    expect(await scanMp3(reader(new Uint8Array(0)), 0, 0, Infinity)).toMatchObject({ frames: 0, frameSec: 0, runs: [] });
    const noise = new Uint8Array(5000).fill(0x41);
    expect((await scanMp3(reader(noise), noise.length, 0, Infinity)).frames).toBe(0);
  });
});

describe('the info frame of a cut', () => {
  test('states the frames and bytes, in a frame like the audio', () => {
    const info = infoFrame(new Uint8Array(HEADER), 250_000, 96_000_000);
    expect(info.length).toBe(FRAME_BYTES);
    expect(parseMp3Header(info[0] ?? 0, info[1] ?? 0, info[2] ?? 0, info[3] ?? 0)).toMatchObject({ size: 384, sampleRate: 48000 });
    expect(new TextDecoder().decode(info.subarray(36, 40))).toBe('Info');
    const view = new DataView(info.buffer);
    expect(view.getUint32(40)).toBe(3);
    expect(view.getUint32(44)).toBe(250_000);
    expect(view.getUint32(48)).toBe(96_000_000 + FRAME_BYTES);
  });

  test('is not counted as audio when the cut is scanned again', async () => {
    const audio = frames(40);
    const cut = concat(infoFrame(new Uint8Array(HEADER), 40, audio.length), audio);
    expect((await scanMp3(reader(cut), cut.length, 0, Infinity)).frames).toBe(40);
  });

  test('takes a higher bitrate when the frame of the audio has no room for it', () => {
    // MPEG-2, 8 kbps at 24 kHz: a frame of 24 bytes.
    const info = infoFrame(new Uint8Array([0xff, 0xf3, 0x14, 0x00]), 10, 240);
    const frame = parseMp3Header(info[0] ?? 0, info[1] ?? 0, info[2] ?? 0, info[3] ?? 0);
    expect(frame?.sampleRate).toBe(24000);
    expect(info.length).toBeGreaterThanOrEqual(4 + 17 + 16);
    expect(info.length).toBe(frame?.size ?? 0);
  });
});
