import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newStationInput, StationSchema, type EngineState, type Station } from '@audiostack/shared';

// The engine reads its configuration from the environment when it is first
// imported, and another test file may have imported it already. So the token
// goes in the environment (it is required) and the rest is set on the config.
const root = mkdtempSync(join(tmpdir(), 'audiostack-engine-'));
process.env.ENGINE_TOKEN ??= 'test-token';

const { config } = await import('../src/config.ts');
Object.assign(config, {
  dataDir: join(root, 'data'),
  hlsDir: join(root, 'hls'),
  mediaDir: join(root, 'media'),
  loggerDir: join(root, 'data', 'logger'),
  libPath: '/app/liq/lib.liq',
  liquidsoapBin: join(import.meta.dir, 'fake-liquidsoap.ts'),
  controlPortBase: 20000 + Math.floor(Math.random() * 20000),
  startStableMs: 900,
});

const { Engine } = await import('../src/engine.ts');

function station(id: string, name: string, change?: (s: Station) => void): Station {
  const now = new Date().toISOString();
  const base = newStationInput(name, id, 9000);
  // newStationInput draws random ids and passphrases; tests need the same script every time.
  base.inputs.forEach((input, i) => {
    input.id = `input${i}aa`;
    input.passphrase = 'fixed-passphrase-123';
  });
  base.streams.forEach((stream, i) => (stream.id = `stream${i}aa`));
  const parsed = StationSchema.parse({ ...base, id, slug: id, fallback: null, metadataToken: 't', createdAt: now, updatedAt: now });
  change?.(parsed);
  return parsed;
}

let revision = 0;
function state(...stations: Station[]): EngineState {
  revision += 1;
  return { revision, icecast: { host: 'icecast', port: 8000, sourcePassword: 'pw' }, stations };
}

describe('engine', () => {
  const engine = new Engine();

  beforeAll(async () => {
    await engine.prepare();
  });

  afterAll(async () => {
    await engine.stopAll();
    rmSync(root, { recursive: true, force: true });
  });

  const runtime = (id: string) => engine.status().stations.find((s) => s.stationId === id);

  test('starts a station and reports it running', async () => {
    const result = await engine.apply(state(station('alpha1', 'Alpha')));
    expect(result.results).toEqual([{ stationId: 'alpha1', action: 'started' }]);
    expect(runtime('alpha1')?.state).toBe('running');
    expect(runtime('alpha1')?.live?.active).toBe('fallback');
    expect(engine.liquidsoapVersion).toBe('2.4.7');
  });

  test('the same configuration changes nothing', async () => {
    const pid = runtime('alpha1')?.pid;
    const result = await engine.apply(state(station('alpha1', 'Alpha')));
    expect(result.results[0]?.action).toBe('unchanged');
    expect(runtime('alpha1')?.pid).toBe(pid);
  });

  test('silence settings are applied live, without a restart', async () => {
    const pid = runtime('alpha1')?.pid;
    const changed = station('alpha1', 'Alpha', (s) => {
      s.silence = { enabled: false, thresholdDb: -30, maxSilenceSec: 60, minAudioSec: 10 };
    });
    const result = await engine.apply(state(changed));
    expect(result.results[0]?.action).toBe('unchanged');
    expect(runtime('alpha1')?.pid).toBe(pid);
    await engine.process('alpha1')?.poll();
    expect(runtime('alpha1')?.live?.silenceDetection).toBe(false);
  });

  test('forcing a source is live, and unknown sources are refused', async () => {
    const pid = runtime('alpha1')?.pid;
    expect((await engine.setSource('alpha1', 'nope')).ok).toBe(false);
    expect((await engine.setSource('alpha1', 'fallback')).ok).toBe(true);
    await engine.process('alpha1')?.poll();
    expect(runtime('alpha1')?.live?.mode).toBe('forced');
    expect(runtime('alpha1')?.pid).toBe(pid);
    expect((await engine.setSource('alpha1', 'auto')).ok).toBe(true);
  });

  test('a structural change restarts the station', async () => {
    const pid = runtime('alpha1')?.pid;
    const result = await engine.apply(state(station('alpha1', 'Alpha renamed')));
    expect(result.results[0]?.action).toBe('restarted');
    expect(runtime('alpha1')?.pid).not.toBe(pid);
    expect(runtime('alpha1')?.state).toBe('running');
  });

  test('a configuration that fails the type check is refused and the old one stays on air', async () => {
    const pid = runtime('alpha1')?.pid;
    const result = await engine.apply(state(station('alpha1', 'TYPE_ERROR')));
    expect(result.results[0]?.action).toBe('rejected');
    expect(result.results[0]?.error).toContain('Error 5');
    expect(runtime('alpha1')?.pid).toBe(pid);
    expect(runtime('alpha1')?.state).toBe('invalid');
    expect(runtime('alpha1')?.live).not.toBeNull();
  });

  test('a configuration that crashes at start is rolled back', async () => {
    const before = runtime('alpha1')?.runningHash;
    const result = await engine.apply(state(station('alpha1', 'CRASH_AT_START')));
    expect(result.results[0]?.action).toBe('rejected');
    expect(result.results[0]?.error).toContain('previous configuration is back on air');
    expect(runtime('alpha1')?.runningHash).toBe(before);
    expect(runtime('alpha1')?.state).toBe('invalid');
    expect(runtime('alpha1')?.live?.ready).toBe(true);
  });

  test('a configuration that answers once and then dies is rolled back too', async () => {
    const before = runtime('alpha1')?.runningHash;
    const result = await engine.apply(state(station('alpha1', 'CRASH_AFTER_STATUS')));
    expect(result.results[0]?.action).toBe('rejected');
    expect(result.results[0]?.error).toContain('already listening');
    expect(runtime('alpha1')?.runningHash).toBe(before);
  });

  test('a refused configuration is not retried until it changes', async () => {
    const pid = runtime('alpha1')?.pid;
    const result = await engine.apply(state(station('alpha1', 'CRASH_AFTER_STATUS')));
    expect(result.results[0]?.action).toBe('rejected');
    expect(runtime('alpha1')?.pid).toBe(pid);
    const fixed = await engine.apply(state(station('alpha1', 'Alpha fixed')));
    expect(fixed.results[0]?.action).toBe('restarted');
    expect(runtime('alpha1')?.state).toBe('running');
    expect(runtime('alpha1')?.error).toBeNull();
  });

  test('stations are independent: a second one starts without touching the first', async () => {
    const pid = runtime('alpha1')?.pid;
    const result = await engine.apply(state(station('alpha1', 'Alpha fixed'), station('bravo2', 'Bravo')));
    expect(result.results.find((r) => r.stationId === 'alpha1')?.action).toBe('unchanged');
    expect(result.results.find((r) => r.stationId === 'bravo2')?.action).toBe('started');
    expect(runtime('alpha1')?.pid).toBe(pid);
    expect(runtime('bravo2')?.state).toBe('running');
  });

  test('a crashed station is restarted by the supervisor', async () => {
    const pid = runtime('bravo2')?.pid;
    expect(pid).toBeGreaterThan(0);
    process.kill(pid as number, 'SIGKILL');
    await Bun.sleep(400);
    expect(['crashed', 'starting']).toContain(runtime('bravo2')?.state as string);
    for (let i = 0; i < 40 && runtime('bravo2')?.state !== 'running'; i++) await Bun.sleep(200);
    expect(runtime('bravo2')?.state).toBe('running');
    expect(runtime('bravo2')?.restarts).toBe(1);
    expect(runtime('bravo2')?.pid).not.toBe(pid);
  });

  test('disabling stops a station and removing it forgets it', async () => {
    const disabled = station('bravo2', 'Bravo', (s) => (s.enabled = false));
    const result = await engine.apply(state(station('alpha1', 'Alpha fixed'), disabled));
    expect(result.results.find((r) => r.stationId === 'bravo2')?.action).toBe('stopped');
    expect(runtime('bravo2')?.state).toBe('stopped');
    expect(engine.stationBySlug('bravo2')).toBeUndefined();

    const removed = await engine.apply(state(station('alpha1', 'Alpha fixed')));
    expect(removed.results.find((r) => r.stationId === 'bravo2')?.action).toBe('stopped');
    expect(runtime('bravo2')).toBeUndefined();
  });

  test('a new engine restores the saved state on its own', async () => {
    await engine.stopAll();
    const second = new Engine();
    await second.prepare();
    await second.restore();
    const restored = second.status().stations.find((s) => s.stationId === 'alpha1');
    expect(restored?.state).toBe('running');
    expect(second.status().revision).toBe(revision);
    await second.stopAll();
  });

  test('a state from the controller that arrives before the restore runs wins over the saved state', async () => {
    // state.json holds alpha1 (from the test above). The controller has removed it since.
    const third = new Engine();
    await third.prepare();
    const pushed = third.applyFromController(state(station('charlie3', 'Charlie')));
    const restored = third.restore();
    await Promise.all([pushed, restored]);
    expect(third.status().revision).toBe(revision);
    expect(third.status().stations.map((s) => s.stationId)).toEqual(['charlie3']);
    expect(third.stationBySlug('alpha1')).toBeUndefined();
    await third.stopAll();
  });
});
