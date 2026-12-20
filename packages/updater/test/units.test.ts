import { describe, expect, test } from 'bun:test';
import { isValidVersion } from '@audiostack/shared';
import { getEnvValue, setEnvValue } from '../src/envfile.ts';
import { parseReleases } from '../src/github.ts';
import { MARK, parseJob } from '../src/jobs.ts';
import { projectFromLabels, projectMounts } from '../src/project.ts';

describe('versions', () => {
  test('images accept branches, releases and commit tags', () => {
    for (const v of ['main', 'latest', 'v1.2.0', 'v1.2.0-rc.1', 'sha-0123456789ab']) expect(isValidVersion(v, 'images')).toBe(true);
    for (const v of ['', 'local', 'v1.2', 'sha-0123', 'main;rm', '../x', 'v1.2.0 ', 'feature/x']) expect(isValidVersion(v, 'images')).toBe(false);
  });

  test('a source install follows main or a release tag', () => {
    expect(isValidVersion('main', 'source')).toBe(true);
    expect(isValidVersion('v1.2.0', 'source')).toBe(true);
    expect(isValidVersion('latest', 'source')).toBe(false);
    expect(isValidVersion('sha-0123456789ab', 'source')).toBe(false);
  });
});

describe('.env', () => {
  const text = '# Images\nSTREAM_DOMAIN=stream.example.com\n#AUDIOSTACK_VERSION=old\nAUDIOSTACK_VERSION="v1.0.0"\nSECRET=a#b\n';

  test('reads a value, without quotes, past commented lines', () => {
    expect(getEnvValue(text, 'AUDIOSTACK_VERSION')).toBe('v1.0.0');
    expect(getEnvValue(text, 'SECRET')).toBe('a#b');
    expect(getEnvValue('X=1 # note\n', 'X')).toBe('1');
    expect(getEnvValue(text, 'MISSING')).toBeNull();
  });

  test('replaces the line that sets it and keeps everything else', () => {
    const out = setEnvValue(text, 'AUDIOSTACK_VERSION', 'v1.1.0');
    expect(out).toBe(text.replace('AUDIOSTACK_VERSION="v1.0.0"', 'AUDIOSTACK_VERSION=v1.1.0'));
  });

  test('adds a line when the value is not set', () => {
    expect(setEnvValue('A=1', 'AUDIOSTACK_VERSION', 'main')).toBe('A=1\nAUDIOSTACK_VERSION=main\n');
    expect(setEnvValue('', 'AUDIOSTACK_VERSION', 'main')).toBe('AUDIOSTACK_VERSION=main\n');
  });

  test('refuses values that could add lines', () => {
    expect(() => setEnvValue('', 'AUDIOSTACK_VERSION', 'main\nENGINE_TOKEN=x')).toThrow();
  });
});

describe('project', () => {
  const labels = {
    'com.docker.compose.project': 'audiostack',
    'com.docker.compose.project.working_dir': '/opt/audiostack',
    'com.docker.compose.project.config_files': '/opt/audiostack/docker-compose.yml,/etc/audiostack/override.yml',
    'com.docker.compose.service': 'updater',
  };

  test('comes from the labels Compose put on the container', () => {
    expect(projectFromLabels(labels, 'sha256:abc')).toEqual({
      name: 'audiostack',
      workingDir: '/opt/audiostack',
      configFiles: ['/opt/audiostack/docker-compose.yml', '/etc/audiostack/override.yml'],
      envFiles: [],
      image: 'sha256:abc',
    });
    expect(() => projectFromLabels({}, 'x')).toThrow();
  });

  test('a job mounts the installation and any directory outside it', () => {
    expect(projectMounts(projectFromLabels(labels, 'x'))).toEqual(['/opt/audiostack', '/etc/audiostack']);
  });
});

describe('jobs', () => {
  const container = { id: 'abcdef0123456789', labels: { 'audiostack.update.kind': 'apply', 'audiostack.update.version': 'v1.1.0' }, running: false, exitCode: 0, startedAt: '2026-12-20T10:00:00Z', finishedAt: '2026-12-20T10:01:00Z' };
  const result = { version: 'v1.1.0', changes: [{ service: 'server', fromRevision: 'a', toRevision: 'b', toCreated: null }] };

  test('output becomes a log, a result and an error', () => {
    const output = ['Pulling', `${MARK}result ${JSON.stringify(result)}`, 'Starting', `${MARK}rolled-back`, `${MARK}error It did not start.`, ''].join('\n');
    const job = parseJob({ ...container, exitCode: 1 }, output);
    expect(job).toMatchObject({ id: 'abcdef012345', kind: 'apply', version: 'v1.1.0', state: 'failed', log: ['Pulling', 'Starting'], result, error: 'It did not start.', rolledBack: true });
  });

  test('a running job has no end time, and one that stopped without saying why is a failure', () => {
    expect(parseJob({ ...container, running: true, finishedAt: '0001-01-01T00:00:00Z' }, 'x')).toMatchObject({ state: 'running', finishedAt: null, error: null });
    expect(parseJob({ ...container, exitCode: 137 }, 'x')).toMatchObject({ state: 'failed', error: 'The job stopped before it finished.' });
  });
});

describe('releases', () => {
  test('keeps published version tags only', () => {
    const list = parseReleases([
      { tag_name: 'v1.1.0', name: 'AudioStack 1.1.0', published_at: '2026-12-20T00:00:00Z', html_url: 'https://github.com/x/y/releases/v1.1.0', prerelease: false },
      { tag_name: 'v1.2.0-rc.1', prerelease: true, html_url: 'javascript:alert(1)' },
      { tag_name: 'v1.3.0', draft: true },
      { tag_name: 'nightly' },
    ]);
    expect(list.map((r) => r.tag)).toEqual(['v1.1.0', 'v1.2.0-rc.1']);
    expect(list[1]).toMatchObject({ name: 'v1.2.0-rc.1', url: '', prerelease: true });
    expect(parseReleases({ message: 'rate limited' })).toEqual([]);
  });
});
