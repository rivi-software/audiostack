// Development helper: prints an EngineState with one test station.
// Usage: bun scripts/dev-state.ts <icecastHost> [revision] [variant]
import { newStationInput, newStream, StationSchema, type EngineState, type Station } from '../packages/shared/src/index.ts';

const icecastHost = process.argv[2] ?? '127.0.0.1';
const revision = Number(process.argv[3] ?? 1);
const variant = process.argv[4] ?? 'base';

const input = newStationInput('Test FM', 'testfm', 9000);
input.id = 'teststation';
input.inputs[0]!.id = 'studioa';
input.inputs[0]!.passphrase = 'devpassphrase123';
input.inputs.push({ id: 'studiob', name: 'Backup', port: 9001, passphrase: 'devpassphrase456', enabled: true });
input.silence = { enabled: true, thresholdDb: -45, maxSilenceSec: variant === 'silence' ? 8 : 5, minAudioSec: 2 };
input.streams = [
  newStream({ output: 'icecast', codec: 'mp3', bitrate: variant === 'bitrate' ? 128 : 192 }, 'testfm'),
  newStream({ output: 'icecast', codec: 'aac', bitrate: 128 }, 'testfm'),
  newStream({ output: 'icecast', codec: 'he-aac', bitrate: 64, mount: '/testfm-he.aac' }, 'testfm'),
  newStream({ output: 'icecast', codec: 'opus', bitrate: 96 }, 'testfm'),
  newStream({ output: 'icecast', codec: 'flac' }, 'testfm'),
  newStream({ output: 'hls', codec: 'he-aac', bitrate: 48 }, 'testfm'),
  newStream({ output: 'hls', codec: 'aac', bitrate: 128 }, 'testfm'),
];
input.streams.forEach((s, i) => (s.id = `stream${String(i).padStart(2, '0')}`));
if (variant === 'broken') input.inputs[1]!.port = 9000; // port clash: type-checks, fails at start
const now = new Date().toISOString();
const base = { ...input, fallback: null, metadataToken: 'tok', createdAt: now, updatedAt: now };
const station: Station = variant === 'broken' ? (base as Station) : StationSchema.parse(base);
const state: EngineState = { revision, icecast: { host: icecastHost, port: 8000, sourcePassword: 'devsource' }, stations: [station] };
console.log(JSON.stringify(state));
