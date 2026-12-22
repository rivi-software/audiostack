/** Updates in the mock: a check takes a few seconds, an update a few more, and both write output as they go. */
import type { CheckResult, ReleaseInfo, ServiceVersion, UpdateJob, UpdateStatus } from '@audiostack/shared';

const REVISIONS: Record<string, string> = {
  'v0.1.0': '5d1f0a6c2b9e4f7a8c3d2e1f0a9b8c7d6e5f4a3b',
  'v0.2.0': '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b',
  main: 'd543682aa1b2c3d4e5f60718293a4b5c6d7e8f90',
  latest: '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b',
};
const RELEASES: ReleaseInfo[] = [
  { tag: 'v0.2.0', name: 'AudioStack 0.2.0', publishedAt: '2026-12-19T12:00:00Z', url: 'https://github.com/rivi-software/audiostack/releases/tag/v0.2.0', prerelease: false },
  { tag: 'v0.1.0', name: 'AudioStack 0.1.0', publishedAt: '2026-12-01T12:00:00Z', url: 'https://github.com/rivi-software/audiostack/releases/tag/v0.1.0', prerelease: false },
];
const SERVICES = ['engine', 'icecast', 'proxy', 'server', 'updater'];

let version = 'v0.1.0';
let job: UpdateJob | null = null;
/** MOCK: a version whose update fails, to see the rollback. */
const FAILING = 'main';

function services(): ServiceVersion[] {
  return SERVICES.map((service) => ({
    service,
    image: `ghcr.io/rivi-software/audiostack/${service}:${version}`,
    // Icecast did not change between the mock versions.
    revision: service === 'icecast' ? REVISIONS['v0.1.0']! : REVISIONS[version]!,
    created: '2026-12-19T11:40:00Z',
    state: 'running',
  }));
}

function result(target: string): CheckResult {
  const changes = REVISIONS[target] === REVISIONS[version] ? [] : SERVICES.filter((s) => s !== 'icecast').map((service) => ({ service, fromRevision: REVISIONS[version]!, toRevision: REVISIONS[target]!, toCreated: '2026-12-19T11:40:00Z' }));
  return { version: target, changes };
}

function run(kind: 'check' | 'apply', target: string, steps: [number, string, (() => void)?][]): void {
  job = { id: Math.random().toString(16).slice(2, 14), kind, version: target, state: 'running', startedAt: new Date().toISOString(), finishedAt: null, log: [], result: null, error: null, rolledBack: false };
  const mine = job;
  let delay = 0;
  for (const [ms, line, effect] of steps) {
    delay += ms;
    setTimeout(() => {
      if (line) mine.log.push(line);
      effect?.();
    }, delay);
  }
}

export function mockUpdateStatus(): UpdateStatus {
  return { available: true, reason: null, mode: 'images', version, registry: 'ghcr.io/rivi-software/audiostack', services: services(), releases: RELEASES, job };
}

export function mockStartUpdate(kind: 'check' | 'apply', target: string | undefined): UpdateStatus | string {
  const v = target || version;
  if (!(v in REVISIONS)) return `Version ${v} was not found`;
  if (job?.state === 'running') return 'A check or update is already running';
  const pulled: [number, string][] = SERVICES.map((s) => [400, `${s} Pulled`]);
  const finish = (fail?: string) => () => {
    if (!job) return;
    job.state = fail ? 'failed' : 'succeeded';
    job.finishedAt = new Date().toISOString();
    job.error = fail ?? null;
    job.rolledBack = Boolean(fail);
  };
  if (kind === 'check') {
    run('check', v, [[100, `Check for version ${v} started`], [300, `Pulling the images of version ${v} from ghcr.io/rivi-software/audiostack`], ...pulled, [200, 'done', () => (job!.result = result(v))], [10, '', finish()]]);
  } else if (v === FAILING) {
    run('apply', v, [[100, `Update for version ${v} started`], ...pulled, [100, '', () => (job!.result = result(v))], [300, 'Starting the new version. Services whose image changed are restarted.'], [3000, 'container audiostack-engine-1 is unhealthy'], [500, 'Going back to the previous version.'], [1500, 'The previous version runs again.', finish(`Version ${v} did not start, so the previous version was started again.`)]]);
  } else {
    run('apply', v, [
      [100, `Update for version ${v} started`],
      ...pulled,
      [100, '', () => (job!.result = result(v))],
      [300, `AUDIOSTACK_VERSION is now ${v} in /opt/audiostack/.env.`],
      [300, 'Starting the new version. Services whose image changed are restarted.'],
      ...SERVICES.filter((s) => s !== 'icecast').map((s): [number, string] => [700, `Container audiostack-${s}-1 Recreated`]),
      [2000, 'Removing images that are no longer used.'],
      [300, `Updated to ${v}.`, () => (version = v)],
      [10, '', finish()],
    ]);
  }
  return mockUpdateStatus();
}
