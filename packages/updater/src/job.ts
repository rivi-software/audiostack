import { readFile, rename, stat, chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CheckResult, ServiceChange } from '@audiostack/shared';
import { config } from './config.ts';
import { getEnvValue, setEnvValue } from './envfile.ts';
import { CommandError, docker, lastLine, runOk } from './exec.ts';
import { MARK, type JobSpec } from './jobs.ts';
import { imageDetails, runningServices, type ImageDetails, type RunningService } from './project.ts';

/**
 * What a job container does: check for a version, or install it.
 *
 * images: `docker compose pull` with the chosen AUDIOSTACK_VERSION, compare
 *         the pulled images with the running ones, and for an update write
 *         the version to .env and `docker compose up -d`.
 * source: `git fetch`, compare the checkout with the version, and for an
 *         update check it out, `docker compose build` and `up -d`.
 *
 * When the new version does not start, the previous images, .env and
 * checkout are put back and started again.
 */

class JobFailure extends Error {}

const say = (message: string) => console.log(message);
const mark = (kind: string, value = '') => console.log(`${MARK}${kind}${value ? ` ${value}` : ''}`);
const short = (rev: string | null | undefined) => (rev ? rev.slice(0, 12) : 'unknown');

/** Runs a command and copies its output, line by line, into the job's output. */
async function step(cmd: string[], env?: Record<string, string>): Promise<void> {
  const proc = Bun.spawn(cmd, { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
  let last = '';
  const copy = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n|\r/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        // Nothing a command prints may pass for a message from the job.
        console.log(line.startsWith(MARK) ? ` ${line}` : line);
        last = line;
      }
    }
    if (buffer.trim()) {
      console.log(buffer);
      last = buffer;
    }
  };
  const [, , code] = await Promise.all([copy(proc.stdout), copy(proc.stderr), proc.exited]);
  if (code !== 0) throw new JobFailure(last.trim() || `${cmd.slice(0, 3).join(' ')} exited with ${code}`);
}

/** Services whose image differs between what runs and what the version has. */
export function computeChanges(targets: { service: string; image: string }[], running: RunningService[], details: Map<string, ImageDetails>): ServiceChange[] {
  const changes: ServiceChange[] = [];
  for (const target of targets) {
    const next = details.get(target.image);
    if (!next) continue;
    const now = running.find((r) => r.service === target.service);
    if (now && now.imageId === next.id && now.state === 'running') continue;
    changes.push({
      service: target.service,
      fromRevision: now ? (details.get(now.imageId)?.revision ?? null) : null,
      toRevision: next.revision,
      toCreated: next.created,
    });
  }
  return changes.sort((a, b) => a.service.localeCompare(b.service));
}

export class Job {
  private readonly compose: string[];
  private readonly envPath: string;

  constructor(private readonly spec: JobSpec) {
    const p = spec.project;
    this.compose = [
      config.docker,
      'compose',
      '--ansi',
      'never',
      '--progress',
      'plain',
      '--project-name',
      p.name,
      '--project-directory',
      p.workingDir,
      ...p.configFiles.flatMap((file) => ['-f', file]),
      ...p.envFiles.flatMap((file) => ['--env-file', file]),
    ];
    // The last environment file wins, so that is where the version goes.
    this.envPath = p.envFiles[p.envFiles.length - 1] ?? join(p.workingDir, '.env');
  }

  private git(args: string[]): Promise<string> {
    return runOk(['git', '-c', 'safe.directory=*', '-C', this.spec.project.workingDir, ...args]).then((out) => out.trim());
  }

  private gitStep(args: string[]): Promise<void> {
    return step(['git', '-c', 'safe.directory=*', '-C', this.spec.project.workingDir, ...args]);
  }

  private async isGitCheckout(): Promise<boolean> {
    return this.git(['rev-parse', '--is-inside-work-tree']).then(
      (out) => out === 'true',
      () => false,
    );
  }

  private async hasLocalChanges(): Promise<boolean> {
    return (await this.git(['status', '--porcelain', '--untracked-files=no'])) !== '';
  }

  private async writeEnv(text: string): Promise<void> {
    // Write next to it and rename, so .env is never half written. Keep its mode: it holds secrets.
    const mode = (await stat(this.envPath)).mode & 0o777;
    const temp = `${this.envPath}.update-${process.pid}`;
    await writeFile(temp, text, { mode });
    await chmod(temp, mode);
    await rename(temp, this.envPath);
  }

  // -------------------------------------------------------------------------
  // Checking
  // -------------------------------------------------------------------------

  private async checkImages(): Promise<CheckResult> {
    const { version, registry } = this.spec;
    const env = { AUDIOSTACK_VERSION: version };
    say(`Pulling the images of version ${version} from ${registry}`);
    try {
      await step([...this.compose, 'pull'], env);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (/manifest unknown|not found|does not exist/i.test(reason)) throw new JobFailure(`Version ${version} was not found in ${registry}.`);
      if (/unauthorized|denied|authentication required/i.test(reason)) {
        throw new JobFailure(`The registry ${registry} refused access. Log in to it on the server and set AUDIOSTACK_DOCKER_CONFIG in .env (see .env.example).`);
      }
      throw new JobFailure(`Pulling the images failed: ${reason}`);
    }
    const project = JSON.parse(await runOk([...this.compose, 'config', '--format', 'json'], env)) as { services?: Record<string, { image?: string }> };
    const targets = Object.entries(project.services ?? {}).flatMap(([service, s]) => (s.image ? [{ service, image: s.image }] : []));
    const running = await runningServices(this.spec.project.name);
    const details = await imageDetails([...targets.map((t) => t.image), ...running.map((r) => r.imageId)]);
    return { version, changes: computeChanges(targets, running, details) };
  }

  private remoteRef(): string {
    return this.spec.version === 'main' ? 'refs/remotes/origin/main' : `refs/tags/${this.spec.version}`;
  }

  private async checkSource(): Promise<CheckResult & { head: string; targetRevision: string }> {
    const { version } = this.spec;
    if (!(await this.isGitCheckout())) {
      throw new JobFailure(
        'The installation directory is not a git checkout, so the dashboard cannot update it. Use prebuilt images (AUDIOSTACK_REGISTRY in .env), or update by hand.',
      );
    }
    say(`Fetching the code from ${await this.git(['remote', 'get-url', 'origin']).catch(() => 'origin')}`);
    try {
      await this.gitStep(['fetch', '--tags', '--force', '--prune', 'origin']);
    } catch (err) {
      throw new JobFailure(`git fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const target = await this.git(['rev-parse', '--verify', '--quiet', `${this.remoteRef()}^{commit}`]).catch(() => '');
    if (!target) throw new JobFailure(`Version ${version} does not exist in the repository.`);
    const head = await this.git(['rev-parse', 'HEAD']);
    const behind = Number(await this.git(['rev-list', '--count', `HEAD..${target}`]));
    const running = await runningServices(this.spec.project.name);
    const details = await imageDetails(running.map((r) => r.imageId));
    const changes: ServiceChange[] =
      head === target
        ? []
        : running.map((r) => ({ service: r.service, fromRevision: details.get(r.imageId)?.revision ?? head, toRevision: target, toCreated: null }));
    return { version, changes, commitsBehind: behind, targetRevision: target, head };
  }

  async check(): Promise<CheckResult> {
    const result = this.spec.mode === 'images' ? await this.checkImages() : await this.checkSource();
    const { head: _head, ...clean } = result as CheckResult & { head?: string };
    this.report(clean);
    return clean;
  }

  private report(result: CheckResult): void {
    if (result.changes.length === 0) say(`Version ${result.version} is what runs now.`);
    else {
      if (result.commitsBehind) say(`Version ${result.version} is ${result.commitsBehind} commit(s) ahead of the checkout.`);
      say(`An update to ${result.version} restarts: ${result.changes.map((c) => c.service).join(', ')}`);
    }
    mark('result', JSON.stringify(result));
  }

  // -------------------------------------------------------------------------
  // Updating
  // -------------------------------------------------------------------------

  /**
   * Images mode: bring the git checkout, if there is one, to the commit the
   * images were built from, so docker-compose.yml matches them. Never fails
   * the update; returns how to undo it.
   */
  private async syncCheckout(revision: string | null): Promise<(() => Promise<void>) | null> {
    const keep = (why: string) => {
      say(`${why}: docker-compose.yml stays as it is.`);
      return null;
    };
    if (!(await this.isGitCheckout())) return keep('The installation directory is not a git checkout');
    if (!revision) return keep('The images do not say which commit they were built from');
    if (await this.hasLocalChanges()) return keep('The git checkout has local changes');
    try {
      await this.gitStep(['fetch', '--tags', '--force', 'origin']);
      await this.git(['cat-file', '-e', `${revision}^{commit}`]);
    } catch {
      return keep(`Commit ${short(revision)} is not in the git repository`);
    }
    const head = await this.git(['rev-parse', 'HEAD']);
    if (head === revision) return null;
    return this.moveCheckout(head, revision, this.spec.version === 'main' || this.spec.version.startsWith('sha-') ? 'fast-forward' : 'detach');
  }

  /**
   * Moves the checkout to `target`. Returns how to undo it.
   *
   * follow-main: be on branch main, fast-forwarded to `target`.
   * fast-forward: fast-forward the current branch when it can, else detach.
   * detach: a detached checkout of `target`, as for a release tag.
   */
  private async moveCheckout(head: string, target: string, how: 'follow-main' | 'fast-forward' | 'detach'): Promise<() => Promise<void>> {
    const branch = await this.git(['symbolic-ref', '-q', '--short', 'HEAD']).catch(() => '');
    const undo = async () => {
      if (branch) {
        await this.gitStep(['checkout', branch]);
        await this.gitStep(['reset', '--keep', head]);
      } else {
        await this.gitStep(['checkout', '--detach', head]);
      }
      say(`Checked out ${short(head)} again.`);
    };
    const isAncestor = (rev: string) =>
      this.git(['merge-base', '--is-ancestor', rev, target]).then(
        () => true,
        () => false,
      );
    try {
      if (how === 'follow-main') {
        if (branch !== 'main') {
          const hasMain = await this.git(['rev-parse', '--verify', '--quiet', 'refs/heads/main']).then(
            () => true,
            () => false,
          );
          await this.gitStep(hasMain ? ['checkout', 'main'] : ['checkout', '-b', 'main', '--track', 'origin/main']);
        }
        if (!(await isAncestor('HEAD'))) throw new JobFailure('The local main branch has commits that are not on origin/main. Update by hand.');
        await this.gitStep(['merge', '--ff-only', target]);
      } else if (how === 'fast-forward' && branch && (await isAncestor(head))) {
        await this.gitStep(['merge', '--ff-only', target]);
      } else {
        await this.gitStep(['checkout', '--detach', target]);
      }
    } catch (err) {
      await undo().catch(() => undefined);
      throw err instanceof JobFailure ? err : new JobFailure(`Could not check out ${short(target)}: ${err instanceof Error ? err.message : String(err)}`);
    }
    say(`Checked out ${short(target)} (was ${short(head)}).`);
    return undo;
  }

  private async rollBack(running: RunningService[], envText: string | null, undoGit: (() => Promise<void>) | null, previousVersion: string | null): Promise<void> {
    say('Going back to the previous version.');
    // Point every image name at the image that ran before; a pull or build has moved it.
    for (const r of running) await docker(['tag', r.imageId, r.imageName]).catch(() => undefined);
    if (envText !== null) await this.writeEnv(envText).catch((err) => say(`Could not restore .env: ${String(err)}`));
    if (undoGit) await undoGit().catch((err) => say(`Could not restore the git checkout: ${err instanceof Error ? err.message : String(err)}`));
    try {
      await step([...this.compose, 'up', '-d', '--no-build'], previousVersion ? { AUDIOSTACK_VERSION: previousVersion } : undefined);
      mark('rolled-back');
      say('The previous version runs again.');
    } catch (err) {
      say(`Starting the previous version failed as well: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async start(env: Record<string, string>): Promise<void> {
    say('Starting the new version. Services whose image changed are restarted.');
    // --wait: an update only counts once every service is up and healthy.
    await step([...this.compose, 'up', '-d', '--no-build', '--wait', '--wait-timeout', '300'], env);
  }

  private async cleanUp(): Promise<void> {
    say('Removing images that are no longer used.');
    await step([config.docker, 'image', 'prune', '-f']).catch((err) => say(`Could not remove old images: ${String(err)}`));
  }

  private async applyImages(): Promise<CheckResult> {
    const { version } = this.spec;
    const envText = await readFile(this.envPath, 'utf8').catch(() => {
      throw new JobFailure(`Cannot read ${this.envPath}.`);
    });
    const previousVersion = getEnvValue(envText, 'AUDIOSTACK_VERSION') || 'local';
    const running = await runningServices(this.spec.project.name);
    const result = await this.checkImages();
    this.report(result);
    if (result.changes.length === 0 && previousVersion === version) {
      say('Already up to date. Nothing was restarted.');
      return result;
    }
    const revision = result.changes.find((c) => c.toRevision)?.toRevision ?? null;
    const undoGit = await this.syncCheckout(revision).catch((err) => {
      say(`Could not update the git checkout (${err instanceof Error ? err.message : String(err)}): docker-compose.yml stays as it is.`);
      return null;
    });
    if (previousVersion !== version) {
      await this.writeEnv(setEnvValue(envText, 'AUDIOSTACK_VERSION', version));
      say(`AUDIOSTACK_VERSION is now ${version} in ${this.envPath}.`);
    }
    try {
      await this.start({ AUDIOSTACK_VERSION: version });
    } catch (err) {
      say(`The new version did not start: ${err instanceof Error ? err.message : String(err)}`);
      await this.rollBack(running, previousVersion !== version ? envText : null, undoGit, previousVersion);
      throw new JobFailure(`Version ${version} did not start, so the previous version was started again.`);
    }
    await this.cleanUp();
    say(`Updated to ${version}.`);
    return result;
  }

  private async applySource(): Promise<CheckResult> {
    const { version } = this.spec;
    const running = await runningServices(this.spec.project.name);
    const { head, targetRevision, ...result } = await this.checkSource();
    this.report(result);
    if (head === targetRevision) {
      say('Already up to date. Nothing was rebuilt.');
      return result;
    }
    if (await this.hasLocalChanges()) {
      throw new JobFailure('The git checkout has local changes, see "git status" in the installation directory. Commit or undo them, then try again.');
    }
    const undoGit = await this.moveCheckout(head, targetRevision, version === 'main' ? 'follow-main' : 'detach');
    say('Building the images. On a small server this takes several minutes; everything keeps running meanwhile.');
    try {
      await step([...this.compose, 'build'], { AUDIOSTACK_COMMIT: targetRevision });
    } catch (err) {
      say(`Building failed: ${err instanceof Error ? err.message : String(err)}`);
      for (const r of running) await docker(['tag', r.imageId, r.imageName]).catch(() => undefined);
      await undoGit().catch(() => undefined);
      throw new JobFailure(`Building version ${version} failed. Nothing was restarted.`);
    }
    try {
      await this.start({});
    } catch (err) {
      say(`The new version did not start: ${err instanceof Error ? err.message : String(err)}`);
      await this.rollBack(running, null, undoGit, null);
      throw new JobFailure(`Version ${version} did not start, so the previous version was started again.`);
    }
    await this.cleanUp();
    say(`Updated to ${version} (${short(targetRevision)}).`);
    return result;
  }

  apply(): Promise<CheckResult> {
    return this.spec.mode === 'images' ? this.applyImages() : this.applySource();
  }
}

/** Entry point of a job container. */
export async function runJob(): Promise<never> {
  let spec: JobSpec;
  try {
    spec = JSON.parse(process.env.AUDIOSTACK_JOB ?? '') as JobSpec;
  } catch {
    mark('error', 'The job has no valid AUDIOSTACK_JOB.');
    process.exit(2);
  }
  const job = new Job(spec);
  say(`${spec.kind === 'apply' ? 'Update' : 'Check'} for version ${spec.version} started ${new Date().toISOString()}`);
  try {
    if (spec.kind === 'apply') await job.apply();
    else await job.check();
    process.exit(0);
  } catch (err) {
    const message = err instanceof JobFailure || err instanceof CommandError ? err.message : `Unexpected error: ${err instanceof Error ? err.message : String(err)}`;
    say(message);
    mark('error', lastLine(message) || message);
    process.exit(1);
  }
}
