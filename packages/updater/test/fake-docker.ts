#!/usr/bin/env bun
/**
 * Stands in for the docker CLI in the job tests. Its world is a JSON file
 * (FAKE_DOCKER_STATE): a registry, the local images, and the containers.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface FakeImage {
  id: string;
  revision: string;
}
export interface FakeContainer {
  service: string;
  id: string;
  imageName: string;
  imageId: string;
  state: string;
}
export interface FakeState {
  project: string;
  prefix: string;
  services: string[];
  registry: Record<string, FakeImage>;
  local: Record<string, FakeImage>;
  containers: FakeContainer[];
  /** `up` fails when it would start this version. */
  failVersion?: string;
  calls: string[];
}

const file = process.env.FAKE_DOCKER_STATE ?? '';
const state = JSON.parse(readFileSync(file, 'utf8')) as FakeState;
const args = process.argv.slice(2);
state.calls.push(args.join(' '));
const save = () => writeFileSync(file, JSON.stringify(state, null, 2));
const fail = (message: string): never => {
  save();
  console.error(message);
  process.exit(1);
};

function option(name: string, list = args): string | undefined {
  const i = list.indexOf(name);
  return i === -1 ? undefined : list[i + 1];
}

function version(): string {
  if (process.env.AUDIOSTACK_VERSION) return process.env.AUDIOSTACK_VERSION;
  const envFile = option('--env-file') ?? join(option('--project-directory') ?? '.', '.env');
  const text = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
  return /^AUDIOSTACK_VERSION=(.*)$/m.exec(text)?.[1] ?? 'local';
}

const imageName = (service: string) => `${state.prefix}/${service}:${version()}`;
const findImage = (ref: string) => state.local[ref] ?? Object.values(state.local).find((image) => image.id === ref);

if (args[0] === 'compose') {
  const sub = args.find((a) => ['pull', 'config', 'up', 'build'].includes(a));
  if (sub === 'pull') {
    for (const service of state.services) {
      const name = imageName(service);
      const image = state.registry[name];
      if (!image) fail(`Error response from daemon: manifest unknown: ${name}`);
      else {
        // The image the name pointed to stays, without a name, as in Docker.
        const old = state.local[name];
        if (old && old.id !== image.id) state.local[`<none>@${old.id}`] = old;
        state.local[name] = image;
      }
      console.log(`${service} Pulled`);
    }
  } else if (sub === 'config') {
    console.log(JSON.stringify({ services: Object.fromEntries(state.services.map((s) => [s, { image: imageName(s) }])) }));
  } else if (sub === 'build') {
    for (const service of state.services) state.local[imageName(service)] = { id: `sha256:built-${service}-${process.env.AUDIOSTACK_COMMIT}`, revision: process.env.AUDIOSTACK_COMMIT ?? '' };
  } else if (sub === 'up') {
    if (state.failVersion && version() === state.failVersion && args.includes('--wait')) fail(`container ${state.project}-engine-1 is unhealthy`);
    state.containers = state.services.map((service) => {
      const name = imageName(service);
      const image = state.local[name] ?? fail(`No image ${name}`);
      return { service, id: `c-${service}-${image.id}`, imageName: name, imageId: image.id, state: 'running' };
    });
  }
} else if (args[0] === 'ps') {
  console.log(state.containers.map((c) => c.id).join('\n'));
} else if (args[0] === 'container' && args[1] === 'inspect') {
  const out = args.slice(2).map((id) => {
    const c = state.containers.find((x) => x.id === id) ?? fail(`No such container: ${id}`);
    return {
      Id: c.id,
      Image: c.imageId,
      Name: `/${state.project}-${c.service}-1`,
      Created: '2026-12-20T10:00:00Z',
      Config: { Image: c.imageName, Labels: { 'com.docker.compose.project': state.project, 'com.docker.compose.service': c.service } },
      State: { Status: c.state, Running: c.state === 'running', ExitCode: 0, StartedAt: '', FinishedAt: '' },
    };
  });
  console.log(JSON.stringify(out));
} else if (args[0] === 'image' && args[1] === 'inspect') {
  const image = findImage(args[2] ?? '') ?? fail(`No such image: ${args[2]}`);
  console.log(JSON.stringify([{ Id: image.id, Created: '2026-12-20T09:00:00Z', Config: { Labels: { 'org.opencontainers.image.revision': image.revision } } }]));
} else if (args[0] === 'tag') {
  const image = findImage(args[1] ?? '') ?? fail(`No such image: ${args[1]}`);
  state.local[args[2] ?? ''] = image;
} else if (args[0] === 'image' && args[1] === 'prune') {
  console.log('Total reclaimed space: 0B');
} else {
  fail(`fake docker: unknown command ${args.join(' ')}`);
}
save();
