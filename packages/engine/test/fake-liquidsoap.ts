#!/usr/bin/env bun
// Stand-in for the liquidsoap binary in engine tests. It behaves like a
// station process as far as the engine can tell: it type-checks, serves the
// control API of lib.liq, and misbehaves when the script contains a marker.
const args = process.argv.slice(2);

if (args[0] === '--version') {
  console.log('Liquidsoap 2.4.7');
  process.exit(0);
}

const scriptPath = args[0] === '--check' ? args[1] : args[0];
const script = await Bun.file(scriptPath ?? '').text();

if (args[0] === '--check') {
  if (script.includes('TYPE_ERROR')) {
    console.error('At station.liq, line 3: Error 5: this value has type string but it should be int');
    process.exit(1);
  }
  process.exit(0);
}

const port = Number(/let HTTP_PORT = (\d+)/.exec(script)?.[1]);
const started = Date.now();
let runtime = { silence_enabled: true, threshold_db: -45, max_silence: 15, min_audio: 5, forced: '' };
let nowPlaying = { title: '', artist: '' };

if (script.includes('CRASH_AT_START')) {
  console.error('Fatal error: exception Failure("boom at start")');
  process.exit(2);
}
if (script.includes('CRASH_AFTER_STATUS')) {
  setTimeout(() => {
    console.error('Fatal error: exception Error(Eduplisten, Another socket is already listening on the same port)');
    process.exit(2);
  }, 400);
}

const level = { left: -20, right: -20, active: true };
Bun.serve({
  port,
  hostname: '127.0.0.1',
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/status') {
      return Response.json({
        station_id: 'x',
        uptime: (Date.now() - started) / 1000,
        ready: true,
        forced: runtime.forced,
        active: runtime.forced || 'fallback',
        silence_enabled: runtime.silence_enabled,
        fallback_file: true,
        inputs: [],
        program: { rms: level, peak: level },
        icecast: [],
        hls: { enabled: false, error: '', last_update_age: null, variants: [] },
        now_playing: nowPlaying,
      });
    }
    if (path === '/runtime') {
      runtime = (await req.json()) as typeof runtime;
      return Response.json({ ok: true, message: 'ok' });
    }
    if (path === '/metadata') {
      nowPlaying = { title: '', artist: '', ...((await req.json()) as object) };
      return Response.json({ ok: true, message: 'ok' });
    }
    return Response.json({ ok: true, message: 'ok' });
  },
});
console.log(`fake liquidsoap listening on ${port}`);
process.on('SIGTERM', () => process.exit(0));
