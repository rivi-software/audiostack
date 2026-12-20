// Development helper: writes a sample station script and its runtime file to .dev/liq.
// Usage: bun scripts/dev-gen.ts [icecastHost]
// LOGGER_FORMAT=mp3|aac|opus|flac picks the logger format (default mp3); LOGGER_FORMAT=off leaves the logger out.
import { mkdirSync, writeFileSync } from 'node:fs';
import { generateStationScript, newStationInput, newStream, runtimeSettings, StationSchema, type Station } from '../packages/shared/src/index.ts';

const icecastHost = process.argv[2] ?? '127.0.0.1';
const input = newStationInput('Test "FM" #{1+1} \\ & <co>', 'testfm', 9000);
input.id = 'teststation';
input.inputs[0]!.id = 'studioa';
input.inputs[0]!.passphrase = 'devpassphrase123';
input.inputs.push({ id: 'studiob', name: 'Backup', port: 9001, passphrase: 'devpassphrase456', enabled: true });
input.silence = { enabled: true, thresholdDb: -45, maxSilenceSec: 5, minAudioSec: 2 };
input.streams = [
  newStream({ output: 'icecast', codec: 'mp3', bitrate: 192 }, 'testfm'),
  newStream({ output: 'icecast', codec: 'aac', bitrate: 128 }, 'testfm'),
  newStream({ output: 'icecast', codec: 'he-aac', bitrate: 64, mount: '/testfm-he.aac' }, 'testfm'),
  newStream({ output: 'icecast', codec: 'he-aac-v2', bitrate: 32, mount: '/testfm-hev2.aac' }, 'testfm'),
  newStream({ output: 'icecast', codec: 'opus', bitrate: 96 }, 'testfm'),
  newStream({ output: 'icecast', codec: 'vorbis', bitrate: 128 }, 'testfm'),
  newStream({ output: 'icecast', codec: 'flac' }, 'testfm'),
  newStream({ output: 'hls', codec: 'he-aac', bitrate: 48 }, 'testfm'),
  newStream({ output: 'hls', codec: 'aac', bitrate: 128 }, 'testfm'),
  newStream({ output: 'hls', codec: 'mp3', bitrate: 128 }, 'testfm'),
  ...(process.env.HLS_FLAC ? [newStream({ output: 'hls', codec: 'flac' }, 'testfm')] : []),
];
input.streams.forEach((s, i) => (s.id = `stream${String(i).padStart(2, '0')}`));
const loggerFormat = process.env.LOGGER_FORMAT ?? 'mp3';
if (loggerFormat !== 'off') {
  input.logger = {
    enabled: true,
    format: loggerFormat as Station['logger']['format'],
    bitrate: loggerFormat === 'flac' ? 0 : 128,
    storage: { endpoint: 'http://127.0.0.1:9000', region: 'auto', bucket: 'logger', accessKeyId: 'dev', secretAccessKey: 'devsecret', prefix: '', virtualHostedStyle: false },
  };
}
const now = new Date().toISOString();
const station: Station = StationSchema.parse({ ...input, fallback: null, metadataToken: 'tok', createdAt: now, updatedAt: now });

mkdirSync('.dev/liq', { recursive: true });
writeFileSync(
  '.dev/liq/station.liq',
  generateStationScript(station, {
    libPath: '/app/liq/lib.liq',
    httpPort: 7100,
    runtimePath: '/work/liq/runtime.json',
    hlsDir: '/work/hls/teststation',
    fallbackPath: '/work/media/teststation/fallback.flac',
    loggerDir: '/work/logger/teststation',
    icecast: { host: icecastHost, port: 8000, sourcePassword: 'devsource' },
  }),
);
writeFileSync('.dev/liq/runtime.json', JSON.stringify(runtimeSettings(station, '')));
console.log(Bun.file('.dev/liq/station.liq').size, 'bytes written');
