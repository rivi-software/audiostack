import { dirname } from 'node:path';
import type { ServiceVersion } from '@audiostack/shared';
import { config } from './config.ts';
import { docker } from './exec.ts';

const COMPOSE = 'com.docker.compose.';
export const REVISION_LABEL = 'org.opencontainers.image.revision';

/** The Docker Compose project this updater belongs to, as Compose recorded it on our own container. */
export interface Project {
  name: string;
  /** Installation directory, as a path on the host. */
  workingDir: string;
  /** docker-compose.yml and any override files, as paths on the host. */
  configFiles: string[];
  /** Environment files Compose was started with; empty means the .env in workingDir. */
  envFiles: string[];
  /** Image ID of this container. Jobs run in it. */
  image: string;
}

interface Inspected {
  Id: string;
  Image: string;
  Config: { Image: string; Labels: Record<string, string> | null };
  State: { Status: string; Running: boolean; ExitCode: number; StartedAt: string; FinishedAt: string };
  Created: string;
  Name: string;
}

export async function inspectContainers(ids: string[]): Promise<Inspected[]> {
  if (ids.length === 0) return [];
  return JSON.parse(await docker(['container', 'inspect', ...ids])) as Inspected[];
}

const split = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

export function projectFromLabels(labels: Record<string, string>, image: string): Project {
  const name = labels[`${COMPOSE}project`];
  const workingDir = labels[`${COMPOSE}project.working_dir`];
  if (!name || !workingDir) throw new Error('This container was not started by Docker Compose');
  return {
    name,
    workingDir,
    configFiles: split(labels[`${COMPOSE}project.config_files`]),
    envFiles: split(labels[`${COMPOSE}project.environment_file`]),
    image,
  };
}

let cached: Project | null = null;

/** Our own container is the one whose ID starts with our host name. */
export async function discoverProject(): Promise<Project> {
  if (cached) return cached;
  const self = process.env.HOSTNAME ?? '';
  if (!self) throw new Error('HOSTNAME is not set');
  const [me] = await inspectContainers([self]);
  if (!me) throw new Error('Cannot find the updater container');
  cached = projectFromLabels(me.Config.Labels ?? {}, me.Image);
  return cached;
}

/** Host directories a job needs, each mounted at the same path. */
export function projectMounts(project: Project): string[] {
  const dirs = new Set([project.workingDir]);
  for (const file of [...project.configFiles, ...project.envFiles]) {
    const dir = dirname(file);
    if (!dir.startsWith(`${project.workingDir}/`) && dir !== project.workingDir) dirs.add(dir);
  }
  return [...dirs];
}

export interface RunningService {
  service: string;
  containerId: string;
  /** The image reference the container was created from. */
  imageName: string;
  imageId: string;
  state: string;
}

/** The project's service containers, without one-off containers. */
export async function runningServices(projectName: string): Promise<RunningService[]> {
  const ids = (await docker(['ps', '-aq', '--no-trunc', '--filter', `label=${COMPOSE}project=${projectName}`])).split('\n').filter(Boolean);
  const containers = await inspectContainers(ids);
  const out: RunningService[] = [];
  for (const c of containers) {
    const labels = c.Config.Labels ?? {};
    const service = labels[`${COMPOSE}service`];
    if (!service || labels[`${COMPOSE}oneoff`] === 'True') continue;
    out.push({ service, containerId: c.Id, imageName: c.Config.Image, imageId: c.Image, state: c.State.Status });
  }
  return out.sort((a, b) => a.service.localeCompare(b.service));
}

export interface ImageDetails {
  id: string;
  created: string | null;
  revision: string | null;
}

/** Details of images, by ID or reference. Images that do not exist are left out. */
export async function imageDetails(refs: string[]): Promise<Map<string, ImageDetails>> {
  const out = new Map<string, ImageDetails>();
  const unique = [...new Set(refs)];
  if (unique.length === 0) return out;
  // `docker image inspect` fails as a whole when one image is missing, so ask one by one.
  await Promise.all(
    unique.map(async (ref) => {
      try {
        const [image] = JSON.parse(await docker(['image', 'inspect', ref])) as { Id: string; Created?: string; Config?: { Labels?: Record<string, string> | null } }[];
        if (!image) return;
        out.set(ref, { id: image.Id, created: image.Created ?? null, revision: image.Config?.Labels?.[REVISION_LABEL] || null });
      } catch {
        // Not there.
      }
    }),
  );
  return out;
}

export async function serviceVersions(projectName: string): Promise<ServiceVersion[]> {
  const services = await runningServices(projectName);
  const details = await imageDetails(services.map((s) => s.imageId));
  return services.map((s) => ({
    service: s.service,
    image: s.imageName,
    revision: details.get(s.imageId)?.revision ?? null,
    created: details.get(s.imageId)?.created ?? null,
    state: s.state,
  }));
}

export const isImagesMode = () => config.registry !== '';
