function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    console.error(`${name} must be a whole number, got "${raw}"`);
    process.exit(1);
  }
  return value;
}

export const VERSION = '0.1.0';

export const config = {
  /** Shared secret the controller presents. Read when serving, not in a job. */
  token: process.env.UPDATER_TOKEN ?? '',
  /** Internal API, on a network that only the controller shares. */
  port: int('UPDATER_PORT', 9200),
  /** WEB_UPDATES=false keeps the status page but refuses checks and updates. */
  enabled: (process.env.WEB_UPDATES ?? 'true').toLowerCase() !== 'false',
  /** Empty: the images are built on this server from a git checkout. */
  registry: (process.env.AUDIOSTACK_REGISTRY ?? '').trim(),
  version: (process.env.AUDIOSTACK_VERSION ?? '').trim() || 'local',
  /**
   * Directory on the host with a Docker client configuration (registry
   * logins), for registries that need a login to pull.
   */
  hostDockerConfig: (process.env.HOST_DOCKER_CONFIG ?? '').trim(),
  /** The Docker socket on the host, which jobs get too. */
  hostDockerSocket: (process.env.HOST_DOCKER_SOCKET ?? '').trim() || '/var/run/docker.sock',
  /** Where the release list comes from. */
  githubRepo: process.env.UPDATER_GITHUB_REPO ?? 'rivi-software/audiostack',
  docker: process.env.DOCKER_BIN ?? 'docker',
  /** Finished jobs whose output is kept. */
  keepJobs: 5,
};
