import { config, VERSION } from './config.ts';
import { runJob } from './job.ts';
import { handle } from './server.ts';

const command = process.argv[2] ?? 'serve';

if (command === 'job') await runJob();

if (command === 'healthcheck') {
  const ok = await fetch(`http://127.0.0.1:${config.port}/health`, { signal: AbortSignal.timeout(3000) })
    .then((res) => res.ok)
    .catch(() => false);
  process.exit(ok ? 0 : 1);
}

if (command !== 'serve') {
  console.error(`Unknown command "${command}". Use serve, job or healthcheck.`);
  process.exit(2);
}

if (!config.token) {
  console.error('UPDATER_TOKEN is not set');
  process.exit(1);
}

console.log(`audiostack-updater ${VERSION}`);
const server = Bun.serve({ port: config.port, fetch: handle, idleTimeout: 60 });
console.log(
  `updater: internal API on :${server.port}, ${config.registry ? `images from ${config.registry}, version ${config.version}` : 'images built from the git checkout'}${config.enabled ? '' : ', updates turned off'}`,
);

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
