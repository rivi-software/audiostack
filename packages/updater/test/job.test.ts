import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FakeState } from './fake-docker.ts';

process.env.DOCKER_BIN = join(import.meta.dir, 'fake-docker.ts');
const { Job, computeChanges } = await import('../src/job.ts');
type Spec = ConstructorParameters<typeof Job>[0];

const PREFIX = 'reg/audiostack';
const img = (service: string, release: string, revision = `rev-${release}`) => ({ id: `sha256:${service}-${release}`, revision });

let dir: string;
let stateFile: string;
let quiet: ReturnType<typeof spyOn>;

function git(args: string[], cwd = dir): string {
  const out = Bun.spawnSync(['git', '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', ...args], { cwd });
  if (out.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${out.stderr.toString()}`);
  return out.stdout.toString().trim();
}

function state(): FakeState {
  return JSON.parse(readFileSync(stateFile, 'utf8')) as FakeState;
}

function setState(change: (s: FakeState) => void): void {
  const s = state();
  change(s);
  writeFileSync(stateFile, JSON.stringify(s));
}

function spec(kind: 'check' | 'apply', version: string, mode: 'images' | 'source' = 'images'): Spec {
  return { kind, version, mode, registry: PREFIX, project: { name: 'audiostack', workingDir: join(dir, 'install'), configFiles: [join(dir, 'install', 'docker-compose.yml')], envFiles: [], image: 'sha256:updater' } };
}

const env = () => readFileSync(join(dir, 'install', '.env'), 'utf8');
const runningIds = () => Object.fromEntries(state().containers.map((c) => [c.service, c.imageId]));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'updater-'));
  quiet = spyOn(console, 'log').mockImplementation(() => {});
  // A repository on "GitHub" and the server's clone of it.
  git(['init', '--bare', 'origin.git']);
  git(['clone', 'origin.git', 'install']);
  const install = join(dir, 'install');
  writeFileSync(join(install, 'docker-compose.yml'), 'services: {}\n');
  git(['add', '.'], install);
  git(['commit', '-m', 'one'], install);
  git(['push', 'origin', 'HEAD:main'], install);
  writeFileSync(join(install, '.env'), 'ENGINE_TOKEN=secret\nAUDIOSTACK_VERSION=v1\n');
  chmodSync(join(install, '.env'), 0o600);

  stateFile = join(dir, 'state.json');
  process.env.FAKE_DOCKER_STATE = stateFile;
  const v1 = { engine: img('engine', 'v1'), server: img('server', 'v1') };
  const v2 = { engine: img('engine', 'v2'), server: img('server', 'v2') };
  writeFileSync(
    stateFile,
    JSON.stringify({
      project: 'audiostack',
      prefix: PREFIX,
      services: ['engine', 'server'],
      registry: { [`${PREFIX}/engine:v1`]: v1.engine, [`${PREFIX}/server:v1`]: v1.server, [`${PREFIX}/engine:v2`]: v2.engine, [`${PREFIX}/server:v2`]: v2.server },
      local: { [`${PREFIX}/engine:v1`]: v1.engine, [`${PREFIX}/server:v1`]: v1.server },
      containers: ['engine', 'server'].map((service) => ({ service, id: `c-${service}`, imageName: `${PREFIX}/${service}:v1`, imageId: `sha256:${service}-v1`, state: 'running' })),
      calls: [],
    } satisfies FakeState),
  );
});

afterEach(() => {
  quiet.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

describe('images', () => {
  test('a check pulls and reports what would restart, without starting anything', async () => {
    const result = await new Job(spec('check', 'v2')).check();
    expect(result.changes.map((c) => [c.service, c.fromRevision, c.toRevision])).toEqual([
      ['engine', 'rev-v1', 'rev-v2'],
      ['server', 'rev-v1', 'rev-v2'],
    ]);
    expect(runningIds()).toEqual({ engine: 'sha256:engine-v1', server: 'sha256:server-v1' });
    expect(env()).toContain('AUDIOSTACK_VERSION=v1\n');
    expect(state().calls.some((c) => c.includes(' up '))).toBe(false);
  });

  test('checking the running version finds nothing to do', async () => {
    expect((await new Job(spec('check', 'v1')).check()).changes).toEqual([]);
  });

  test('a version that is not in the registry is reported as such', async () => {
    await expect(new Job(spec('check', 'v9')).check()).rejects.toThrow('Version v9 was not found in reg/audiostack.');
  });

  test('an update writes the version to .env and starts the new images', async () => {
    await new Job(spec('apply', 'v2')).apply();
    expect(env()).toBe('ENGINE_TOKEN=secret\nAUDIOSTACK_VERSION=v2\n');
    expect(statSync(join(dir, 'install', '.env')).mode & 0o777).toBe(0o600);
    expect(runningIds()).toEqual({ engine: 'sha256:engine-v2', server: 'sha256:server-v2' });
    expect(state().calls.at(-1)).toBe('image prune -f');
  });

  test('a new build of a moving tag is an update too', async () => {
    setState((s) => {
      s.registry[`${PREFIX}/engine:main`] = img('engine', 'main-2');
      s.registry[`${PREFIX}/server:main`] = img('server', 'main-1');
      s.local[`${PREFIX}/engine:main`] = img('engine', 'main-1');
      s.local[`${PREFIX}/server:main`] = img('server', 'main-1');
      s.containers = ['engine', 'server'].map((service) => ({ service, id: `c-${service}`, imageName: `${PREFIX}/${service}:main`, imageId: `sha256:${service}-main-1`, state: 'running' }));
    });
    writeFileSync(join(dir, 'install', '.env'), 'AUDIOSTACK_VERSION=main\n');
    const result = await new Job(spec('apply', 'main')).apply();
    expect(result.changes.map((c) => c.service)).toEqual(['engine']);
    expect(runningIds()).toEqual({ engine: 'sha256:engine-main-2', server: 'sha256:server-main-1' });
  });

  test('when the new version does not start, the previous one is put back', async () => {
    setState((s) => {
      s.failVersion = 'v2';
    });
    let error: unknown;
    await new Job(spec('apply', 'v2')).apply().catch((err) => (error = err));
    expect(String(error)).toContain('Version v2 did not start, so the previous version was started again.');
    expect(env()).toBe('ENGINE_TOKEN=secret\nAUDIOSTACK_VERSION=v1\n');
    expect(runningIds()).toEqual({ engine: 'sha256:engine-v1', server: 'sha256:server-v1' });
  });

  test('going back after a failed update of a moving tag re-tags the old images', async () => {
    setState((s) => {
      s.registry[`${PREFIX}/engine:main`] = img('engine', 'main-2');
      s.registry[`${PREFIX}/server:main`] = img('server', 'main-2');
      s.local[`${PREFIX}/engine:main`] = img('engine', 'main-1');
      s.local[`${PREFIX}/server:main`] = img('server', 'main-1');
      s.containers = ['engine', 'server'].map((service) => ({ service, id: `c-${service}`, imageName: `${PREFIX}/${service}:main`, imageId: `sha256:${service}-main-1`, state: 'running' }));
      s.failVersion = 'main';
    });
    writeFileSync(join(dir, 'install', '.env'), 'AUDIOSTACK_VERSION=main\n');
    let error: unknown;
    await new Job(spec('apply', 'main')).apply().catch((err) => (error = err));
    expect(String(error)).toContain('did not start');
    expect(runningIds()).toEqual({ engine: 'sha256:engine-main-1', server: 'sha256:server-main-1' });
    expect(state().local[`${PREFIX}/engine:main`]?.id).toBe('sha256:engine-main-1');
  });

  test('the git checkout follows the commit the images were built from', async () => {
    // A newer commit on GitHub, which the v2 images were built from.
    git(['clone', 'origin.git', 'dev']);
    writeFileSync(join(dir, 'dev', 'docker-compose.yml'), 'services: { updater: {} }\n');
    git(['commit', '-am', 'two'], join(dir, 'dev'));
    git(['push', 'origin', 'HEAD:main'], join(dir, 'dev'));
    const two = git(['rev-parse', 'HEAD'], join(dir, 'dev'));
    setState((s) => {
      s.registry[`${PREFIX}/engine:v2`] = img('engine', 'v2', two);
      s.registry[`${PREFIX}/server:v2`] = img('server', 'v2', two);
    });
    await new Job(spec('apply', 'v2')).apply();
    expect(git(['rev-parse', 'HEAD'], join(dir, 'install'))).toBe(two);
  });

  test('a checkout with local changes is left alone', async () => {
    writeFileSync(join(dir, 'install', 'docker-compose.yml'), 'services: { mine: {} }\n');
    const before = git(['rev-parse', 'HEAD'], join(dir, 'install'));
    await new Job(spec('apply', 'v2')).apply();
    expect(git(['rev-parse', 'HEAD'], join(dir, 'install'))).toBe(before);
    expect(readFileSync(join(dir, 'install', 'docker-compose.yml'), 'utf8')).toContain('mine');
    expect(runningIds()).toEqual({ engine: 'sha256:engine-v2', server: 'sha256:server-v2' });
  });
});

describe('source', () => {
  beforeEach(() => {
    setState((s) => {
      s.prefix = 'audiostack';
      s.local = { 'audiostack/engine:local': img('engine', 'local'), 'audiostack/server:local': img('server', 'local') };
      s.containers = ['engine', 'server'].map((service) => ({ service, id: `c-${service}`, imageName: `audiostack/${service}:local`, imageId: `sha256:${service}-local`, state: 'running' }));
    });
    writeFileSync(join(dir, 'install', '.env'), 'ENGINE_TOKEN=secret\n');
    git(['clone', 'origin.git', 'dev']);
    writeFileSync(join(dir, 'dev', 'README'), 'new\n');
    git(['add', '.'], join(dir, 'dev'));
    git(['commit', '-m', 'two'], join(dir, 'dev'));
    git(['push', 'origin', 'HEAD:main'], join(dir, 'dev'));
  });

  test('a check counts the commits on main', async () => {
    const result = await new Job(spec('check', 'main', 'source')).check();
    expect(result.commitsBehind).toBe(1);
    expect(result.changes.map((c) => c.service)).toEqual(['engine', 'server']);
  });

  test('an update fast-forwards main, builds and starts', async () => {
    const two = git(['rev-parse', 'HEAD'], join(dir, 'dev'));
    await new Job(spec('apply', 'main', 'source')).apply();
    expect(git(['rev-parse', 'HEAD'], join(dir, 'install'))).toBe(two);
    expect(git(['symbolic-ref', '--short', 'HEAD'], join(dir, 'install'))).toBe('main');
    expect(runningIds()).toEqual({ engine: `sha256:built-engine-${two}`, server: `sha256:built-server-${two}` });
  });

  test('an update refuses a checkout with local changes', async () => {
    writeFileSync(join(dir, 'install', 'docker-compose.yml'), 'services: { mine: {} }\n');
    await expect(new Job(spec('apply', 'main', 'source')).apply()).rejects.toThrow('local changes');
  });

  test('a release tag is checked out detached', async () => {
    git(['-c', 'tag.gpgSign=false', 'tag', '-a', '-m', 'v1.0.0', 'v1.0.0'], join(dir, 'dev'));
    git(['push', 'origin', 'v1.0.0'], join(dir, 'dev'));
    await new Job(spec('apply', 'v1.0.0', 'source')).apply();
    expect(Bun.spawnSync(['git', '-C', join(dir, 'install'), 'symbolic-ref', '-q', 'HEAD']).exitCode).not.toBe(0);
  });
});

test('changes compare image IDs per service', () => {
  const details = new Map([
    ['a:2', { id: 'x2', created: null, revision: 'r2' }],
    ['b:2', { id: 'y1', created: null, revision: 'r1' }],
    ['x1', { id: 'x1', created: null, revision: 'r1' }],
    ['y1', { id: 'y1', created: null, revision: 'r1' }],
  ]);
  const running = [
    { service: 'a', containerId: '1', imageName: 'a:1', imageId: 'x1', state: 'running' },
    { service: 'b', containerId: '2', imageName: 'b:1', imageId: 'y1', state: 'exited' },
  ];
  const changes = computeChanges(
    [
      { service: 'a', image: 'a:2' },
      { service: 'b', image: 'b:2' },
      { service: 'c', image: 'c:2' },
    ],
    running,
    details,
  );
  // b runs the right image but is not running, so starting it is part of the update.
  expect(changes.map((c) => c.service)).toEqual(['a', 'b']);
});
