/**
 * Updating the installation from the dashboard.
 *
 * The `updater` service has the Docker socket. It checks for new versions,
 * pulls or builds the images, and recreates the services whose image changed.
 * The controller passes the dashboard's requests on to it.
 *
 *   GET    /api/updates                         -> UpdateStatus
 *   POST   /api/updates/check   UpdateRequest   -> UpdateStatus  (starts a check)
 *   POST   /api/updates/apply   UpdateRequest   -> UpdateStatus  (starts the update)
 */

/**
 * images: the services run prebuilt images from AUDIOSTACK_REGISTRY, and an
 *         update pulls them.
 * source: the server builds its own images from a git checkout, and an update
 *         fetches the code and builds again.
 */
export type UpdateMode = 'images' | 'source';

export interface UpdateRequest {
  /** Version to check or install. Omitted: the version in use now. */
  version?: string;
}

/** One service of the installation, as it runs now. */
export interface ServiceVersion {
  service: string;
  /** Image reference from docker-compose.yml, such as ghcr.io/x/server:main. */
  image: string;
  /** Commit the image was built from, when the image says so. */
  revision: string | null;
  /** When the image was built (ISO time). */
  created: string | null;
  state: string;
}

/** A service whose image a check found to be different from the running one. */
export interface ServiceChange {
  service: string;
  fromRevision: string | null;
  toRevision: string | null;
  toCreated: string | null;
}

export interface CheckResult {
  version: string;
  /** Services that the update would restart. Empty: up to date. */
  changes: ServiceChange[];
  /** Source mode: commits between the checkout and the version. */
  commitsBehind?: number;
  /** Source mode: the commit the version points to. */
  targetRevision?: string;
}

export type UpdateJobKind = 'check' | 'apply';
export type UpdateJobState = 'running' | 'succeeded' | 'failed';

export interface UpdateJob {
  id: string;
  kind: UpdateJobKind;
  version: string;
  state: UpdateJobState;
  startedAt: string;
  finishedAt: string | null;
  /** The last lines of its output. */
  log: string[];
  /** A finished check, or the check an update did first. */
  result: CheckResult | null;
  /** Why it failed, in one sentence. */
  error: string | null;
  /** The update failed and the previous version was started again. */
  rolledBack: boolean;
}

export interface ReleaseInfo {
  tag: string;
  name: string;
  publishedAt: string;
  url: string;
  prerelease: boolean;
}

export interface UpdateStatus {
  /** False when updates from the dashboard cannot be used; `reason` says why. */
  available: boolean;
  reason: string | null;
  mode: UpdateMode | null;
  /** AUDIOSTACK_VERSION in use (images), or the branch or tag checked out (source). */
  version: string | null;
  registry: string | null;
  services: ServiceVersion[];
  /** Published releases, newest first. Empty when GitHub could not be reached. */
  releases: ReleaseInfo[];
  /** The latest check or update, running or finished. */
  job: UpdateJob | null;
}

/** Services whose restart interrupts what listeners hear. */
export const SERVICES_ON_AIR = ['engine', 'icecast', 'proxy'];

const VERSION_PATTERN = /^(main|latest|v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?|sha-[0-9a-f]{12})$/;

/** Versions the dashboard may ask for: a branch name, a release tag, or a commit's image tag. */
export function isValidVersion(version: string, mode: UpdateMode): boolean {
  if (version.length > 64 || !VERSION_PATTERN.test(version)) return false;
  // A source install follows main or checks out a release tag.
  return mode === 'images' || version === 'main' || version.startsWith('v');
}
