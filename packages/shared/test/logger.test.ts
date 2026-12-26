import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_LOGGER,
  generateStationScript,
  loggerDayPrefixes,
  loggerObjectKey,
  newStationInput,
  normalizePrefix,
  parseLoggerFileName,
  parseLoggerObjectKey,
  runtimeSettings,
  StationInputSchema,
  StationSchema,
  type LoggerSettings,
  type ScriptOptions,
  type Station,
} from '../src/index.ts';

const storage = { ...DEFAULT_LOGGER.storage, bucket: 'radio-logger', accessKeyId: 'key', secretAccessKey: 'secret' };

function station(logger: Partial<LoggerSettings> = {}): Station {
  const now = '2026-01-01T00:00:00.000Z';
  const input = newStationInput('Test', 'test', 9000);
  input.inputs.forEach((item, i) => {
    item.id = `input${i}aa`;
    item.passphrase = 'fixed-passphrase-123';
  });
  input.streams.forEach((stream, i) => (stream.id = `stream${i}aa`));
  input.logger = { ...input.logger, ...logger };
  return StationSchema.parse({ ...input, id: 'test01', slug: 'test', fallback: null, metadataToken: 't', createdAt: now, updatedAt: now });
}

const options: ScriptOptions = {
  libPath: '/app/liq/lib.liq',
  httpPort: 7100,
  runtimePath: '/data/runtime.json',
  hlsDir: '/hls/test01',
  fallbackPath: '/media/test01/fallback.flac',
  loggerDir: '/data/logger/test01',
  icecast: { host: 'icecast', port: 8000, sourcePassword: 'pw' },
};

describe('logger file names and object keys', () => {
  test('reads the start time and format from a finished file', () => {
    expect(parseLoggerFileName('1797687871.mp3')).toEqual({ startedAt: new Date(1797687871_000), format: 'mp3' });
    expect(parseLoggerFileName('1797687871.flac')?.format).toBe('flac');
    expect(parseLoggerFileName('1797687871.wav')).toBeNull();
    expect(parseLoggerFileName('recording')).toBeNull();
    expect(parseLoggerFileName('.audiostack-test.txt')).toBeNull();
  });

  test('normalizes the folder', () => {
    expect(normalizePrefix('')).toBe('');
    expect(normalizePrefix('archive')).toBe('archive/');
    expect(normalizePrefix('/archive/2026/')).toBe('archive/2026/');
    expect(normalizePrefix('//archive//2026//')).toBe('archive//2026/');
    expect(normalizePrefix('///')).toBe('');
  });

  test('builds a key in local time with the UTC offset', () => {
    const start = new Date(2026, 11, 19, 14, 0, 0);
    const key = loggerObjectKey('archive', 'noord', start, 'mp3');
    expect(key).toMatch(/^archive\/noord\/2026\/12\/19\/noord_2026-12-19_14-00-00[+-]\d{4}\.mp3$/);
    expect(loggerObjectKey('', 'noord', start, 'opus')).toStartWith('noord/2026/12/19/');
    expect(loggerObjectKey('', 'noord', start, 'opus')).toEndWith('.opus');
  });
});

describe('finding a stored file again', () => {
  test('reads the start time and format back from a key', () => {
    const start = new Date('2026-12-26T07:21:37Z');
    expect(parseLoggerObjectKey(loggerObjectKey('archive', 'noord', start, 'mp3'))).toEqual({ startedAt: start, format: 'mp3' });
    // Written in another time zone than the server is in now, and in the hour that repeats in autumn.
    expect(parseLoggerObjectKey('noord/2026/12/26/noord_2026-12-26_08-21-37+0100.mp3')).toEqual({ startedAt: start, format: 'mp3' });
    expect(parseLoggerObjectKey('noord/2026/10/25/noord_2026-10-25_02-00-00+0200.flac')?.startedAt.toISOString()).toBe('2026-10-25T00:00:00.000Z');
    expect(parseLoggerObjectKey('noord/2026/10/25/noord_2026-10-25_02-00-00+0100.flac')?.startedAt.toISOString()).toBe('2026-10-25T01:00:00.000Z');
    expect(parseLoggerObjectKey('noord/2026/10/24/noord_2026-10-24_20-00-00-0330.mp3')?.startedAt.toISOString()).toBe('2026-10-24T23:30:00.000Z');
  });

  test('knows what is not a file of the logger', () => {
    for (const key of ['noord/2026/12/26/', 'noord/2026/12/26/notes.txt', 'noord/2026/12/26/noord_2026-12-26_08-21-37+0100.wav', 'noord/2026/12/26/noord_2026-13-46_08-21-37+0100.mp3', '1797687871.mp3']) {
      expect(parseLoggerObjectKey(key)).toBeNull();
    }
  });

  test('names the folders of the days a period touches', () => {
    const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
    expect(loggerDayPrefixes('archive', 'noord', at(26, 9, 30), at(26, 11, 30))).toEqual(['archive/noord/2026/12/26/']);
    // The file that holds the start may have been opened up to an hour before it.
    expect(loggerDayPrefixes('', 'noord', at(26, 0, 30), at(26, 2))).toEqual(['noord/2026/12/25/', 'noord/2026/12/26/']);
    expect(loggerDayPrefixes('', 'noord', at(26, 23, 30), at(27, 0, 10))).toEqual(['noord/2026/12/26/', 'noord/2026/12/27/']);
  });
});

describe('logger settings', () => {
  test('a new station has the logger off and no storage', () => {
    const input = newStationInput('Test', 'test', 9000);
    expect(input.logger.enabled).toBe(false);
    expect(input.logger.storage.bucket).toBe('');
    expect(StationInputSchema.safeParse(input).success).toBe(true);
  });

  test('switching the logger on needs storage', () => {
    const input = newStationInput('Test', 'test', 9000);
    input.logger.enabled = true;
    const result = StationInputSchema.safeParse(input);
    expect(result.success).toBe(false);
    const paths = result.error?.issues.map((i) => i.path.join('.')) ?? [];
    expect(paths).toEqual(['logger.storage.bucket', 'logger.storage.accessKeyId', 'logger.storage.secretAccessKey']);
    input.logger.storage = storage;
    expect(StationInputSchema.safeParse(input).success).toBe(true);
  });

  test('half filled storage is refused even with the logger off', () => {
    const input = newStationInput('Test', 'test', 9000);
    input.logger.storage = { ...storage, secretAccessKey: '' };
    const result = StationInputSchema.safeParse(input);
    expect(result.error?.issues.map((i) => i.path.join('.'))).toEqual(['logger.storage.secretAccessKey']);
  });

  test('the bitrate has to suit the format', () => {
    const input = newStationInput('Test', 'test', 9000);
    input.logger.bitrate = 100;
    expect(StationInputSchema.safeParse(input).error?.issues[0]?.path.join('.')).toBe('logger.bitrate');
    input.logger = { ...input.logger, format: 'flac', bitrate: 0 };
    expect(StationInputSchema.safeParse(input).success).toBe(true);
  });

  test('bucket names follow the S3 rules', () => {
    const input = newStationInput('Test', 'test', 9000);
    input.logger.storage = { ...storage, bucket: 'Has_Capitals' };
    expect(StationInputSchema.safeParse(input).error?.issues[0]?.path.join('.')).toBe('logger.storage.bucket');
  });
});

describe('logger in the station script', () => {
  test('no logger output without storage', () => {
    expect(generateStationScript(station(), options)).not.toContain('output_logger');
  });

  test('a logger output once storage is set, whether or not it records', () => {
    const off = generateStationScript(station({ storage }), options);
    const on = generateStationScript(station({ storage, enabled: true }), options);
    expect(off).toContain('output_logger(dir="/data/logger/test01", ext="mp3", %ffmpeg(format="mp3", %audio(codec="libmp3lame", b="128k", ar=48000, ac=2)), radio)');
    // Recording on and off is a runtime setting: the script, and so the running process, stays the same.
    expect(on).toBe(off);
    // Storage details are not in the script either.
    expect(generateStationScript(station({ storage: { ...storage, bucket: 'other-bucket', secretAccessKey: 'x' } }), options)).toBe(off);
    expect(off).not.toContain('secret');
  });

  test('the format is part of the script', () => {
    const flac = generateStationScript(station({ storage, format: 'flac', bitrate: 0 }), options);
    expect(flac).toContain('ext="flac", %ffmpeg(format="flac", %audio(codec="flac"');
    const opus = generateStationScript(station({ storage, format: 'opus', bitrate: 96 }), options);
    expect(opus).toContain('ext="opus", %ffmpeg(format="ogg", %audio(codec="libopus", b="96k"');
  });

  test('the runtime setting records only with storage', () => {
    expect(runtimeSettings(station({ enabled: true, storage }), '').logger).toBe(true);
    expect(runtimeSettings(station({ enabled: false, storage }), '').logger).toBe(false);
    expect(runtimeSettings({ silence: station().silence, logger: { ...DEFAULT_LOGGER, enabled: true } }, '').logger).toBe(false);
  });
});
