// Development helper: makes sure the dev stack has an admin (admin / audiostack-dev)
// and a station "Demo FM" with an emergency file, then prints how to reach it.
// Usage: scripts/dev-up.sh && bun scripts/dev-seed.ts
import { mkdirSync, readFileSync } from 'node:fs';
import type { Station } from '../packages/shared/src/index.ts';

const root = new URL('..', import.meta.url).pathname;
const sh = (cmd: string[]) => Bun.spawnSync(cmd, { cwd: root, stdout: 'pipe', stderr: 'pipe' }).stdout.toString().trim();
const ip = (name: string) => sh(['scripts/cip.sh', name]);
const SERVER = `http://${ip('as-server')}:3000`;
const credentials = { username: 'admin', password: 'audiostack-dev' };

let cookie = '';
async function api(method: string, path: string, body?: unknown): Promise<any> {
  const isForm = body instanceof FormData;
  const res = await fetch(`${SERVER}${path}`, {
    method,
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0] ?? '';
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)}`);
  return data;
}

const session = await api('GET', '/api/session');
// Without SETUP_CODE the controller makes one and keeps it in its data folder.
const setupCode = () => readFileSync(`${root}.dev/server-data/setup-code`, 'utf8').trim();
await api('POST', session.setupRequired ? '/api/setup' : '/api/login', session.setupRequired ? { ...credentials, setupCode: setupCode() } : credentials);

let station = ((await api('GET', '/api/stations')) as Station[]).find((s) => s.slug === 'demo-fm');
if (!station) station = (await api('POST', '/api/stations', { name: 'Demo FM' })) as Station;
if (!station.fallback) {
  mkdirSync(`${root}.dev/e2e`, { recursive: true });
  sh(['container', 'run', '--rm', '--entrypoint', 'ffmpeg', '-v', `${root}.dev:/work`, 'as-liqdev:dev', '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100:duration=20', '-c:a', 'libmp3lame', '-b:a', '128k', '/work/e2e/emergency.mp3']);
  const form = new FormData();
  form.append('file', new File([await Bun.file(`${root}.dev/e2e/emergency.mp3`).arrayBuffer()], 'emergency.mp3'));
  station = (await api('POST', `/api/stations/${station.id}/fallback`, form)) as Station;
}
const input = station.inputs[0];
console.log(JSON.stringify({
  dashboard: SERVER,
  login: credentials,
  icecast: `http://${ip('as-icecast')}:8000`,
  hls: `http://${ip('as-engine')}:8080/hls/${station.slug}/master.m3u8`,
  mounts: station.streams.filter((s) => s.output === 'icecast').map((s) => s.mount),
  srt: input ? `srt://${ip('as-engine')}:${input.port}?passphrase=${input.passphrase}` : null,
}, null, 2));
