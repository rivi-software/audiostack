import type { CheckResult, UpdateJob, UpdateJobKind, UpdateMode } from '@audiostack/shared';
import { config } from './config.ts';
import { docker, run } from './exec.ts';
import { discoverProject, inspectContainers, projectMounts, type Project } from './project.ts';

/**
 * A check or an update runs in a container of its own, started from the
 * updater's image. An update recreates the updater too, and a job in a
 * separate container outlives that. Its output and exit code stay with the
 * container, so the new updater can still report how it went.
 */

export interface JobSpec {
  kind: UpdateJobKind;
  version: string;
  mode: UpdateMode;
  registry: string;
  project: Project;
}

const JOB_LABEL = 'audiostack.update.job';

/** A job reports to the updater with lines that start with this. */
export const MARK = '@@audiostack ';

export class JobBusyError extends Error {}

async function jobContainers() {
  const ids = (await docker(['ps', '-aq', '--no-trunc', '--filter', `label=${JOB_LABEL}=1`])).split('\n').filter(Boolean);
  const containers = await inspectContainers(ids);
  return containers.sort((a, b) => b.Created.localeCompare(a.Created));
}

export interface JobContainer {
  id: string;
  labels: Record<string, string>;
  running: boolean;
  exitCode: number;
  startedAt: string;
  finishedAt: string;
}

/** Turns a job container and its output into what the dashboard shows. */
export function parseJob(container: JobContainer, output: string): UpdateJob {
  const log: string[] = [];
  let result: CheckResult | null = null;
  let error: string | null = null;
  let rolledBack = false;
  for (const line of output.split('\n')) {
    if (!line.startsWith(MARK)) {
      if (line.trim()) log.push(line.replace(/\r$/, ''));
      continue;
    }
    const rest = line.slice(MARK.length);
    const space = rest.indexOf(' ');
    const kind = space === -1 ? rest : rest.slice(0, space);
    const value = space === -1 ? '' : rest.slice(space + 1);
    if (kind === 'result') {
      try {
        result = JSON.parse(value) as CheckResult;
      } catch {
        // Ignore a damaged line.
      }
    } else if (kind === 'error') error = value;
    else if (kind === 'rolled-back') rolledBack = true;
  }
  const state = container.running ? 'running' : container.exitCode === 0 ? 'succeeded' : 'failed';
  if (state === 'failed' && !error) error = 'The job stopped before it finished.';
  const kind = container.labels['audiostack.update.kind'] === 'apply' ? 'apply' : 'check';
  return {
    id: container.id.slice(0, 12),
    kind,
    version: container.labels['audiostack.update.version'] ?? '',
    state,
    startedAt: container.startedAt,
    finishedAt: state === 'running' || container.finishedAt.startsWith('0001-') ? null : container.finishedAt,
    log: log.slice(-300),
    result,
    error,
    rolledBack,
  };
}

/** The latest job, running or finished. */
export async function latestJob(): Promise<UpdateJob | null> {
  const [latest] = await jobContainers();
  if (!latest) return null;
  const logs = await run([config.docker, 'logs', '--tail', '1000', latest.Id]);
  return parseJob(
    {
      id: latest.Id,
      labels: latest.Config.Labels ?? {},
      running: latest.State.Running,
      exitCode: latest.State.ExitCode,
      startedAt: latest.State.StartedAt,
      finishedAt: latest.State.FinishedAt,
    },
    logs.stdout + logs.stderr,
  );
}

export async function startJob(kind: UpdateJobKind, version: string, mode: UpdateMode): Promise<void> {
  const project = await discoverProject();
  const jobs = await jobContainers();
  if (jobs.some((job) => job.State.Running)) throw new JobBusyError('A check or update is already running');
  // Keep the output of the last few, for the dashboard and for whoever looks with docker.
  const old = jobs.slice(config.keepJobs - 1).map((job) => job.Id);
  if (old.length > 0) await docker(['rm', '-f', ...old]).catch(() => undefined);

  const spec: JobSpec = { kind, version, mode, registry: config.registry, project };
  // The job uses the project's files at their paths on the host, which is
  // where Compose expects them.
  const volumes = projectMounts(project).flatMap((dir) => ['-v', `${dir}:${dir}`]);
  if (config.hostDockerConfig) volumes.push('-v', `${config.hostDockerConfig}:/root/.docker:ro`);
  await docker([
    'run',
    '-d',
    '--name',
    `${project.name}-update-${Date.now()}`,
    '--label',
    `${JOB_LABEL}=1`,
    '--label',
    `audiostack.update.kind=${kind}`,
    '--label',
    `audiostack.update.version=${version}`,
    '--no-healthcheck',
    '--log-opt',
    'max-size=10m',
    '-v',
    `${config.hostDockerSocket}:/var/run/docker.sock`,
    ...volumes,
    '-e',
    'DOCKER_CONFIG=/root/.docker',
    '-e',
    `AUDIOSTACK_JOB=${JSON.stringify(spec)}`,
    project.image,
    'job',
  ]);
}
