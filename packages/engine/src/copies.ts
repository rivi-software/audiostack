import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fallbackRelativePath, generateFallbackCopyScript, wantedFallbackCopies, type Station } from '@audiostack/shared';
import { config } from './config.ts';

const ENCODE_TIMEOUT_MS = 10 * 60_000;

/**
 * Keeps one copy of the emergency file per Icecast mount, encoded exactly like
 * the mount's stream. Icecast plays that copy to connected listeners while the
 * station process itself is away, so a restart does not disconnect them.
 *
 * Liquidsoap does the encoding, with the same encoder settings as the live
 * stream, which is what makes the switch seamless for players.
 */
export class FallbackCopies {
  private ready = new Set<string>();
  private wanted: Station[] = [];
  private running = false;
  private again = false;
  private available = true;

  list(): string[] {
    return [...this.ready].sort();
  }

  /** Bring the copies on disk in line with what these stations need. Returns immediately. */
  sync(stations: Station[]): void {
    this.wanted = stations;
    if (this.running) {
      this.again = true;
      return;
    }
    void this.run();
  }

  private async run(): Promise<void> {
    this.running = true;
    try {
      do {
        this.again = false;
        await this.reconcile(this.wanted);
      } while (this.again);
    } catch (err) {
      console.error('copies: reconcile failed:', err);
    } finally {
      this.running = false;
    }
  }

  private async reconcile(stations: Station[]): Promise<void> {
    const dir = config.icecastFallbackDir;
    try {
      await mkdir(dir, { recursive: true });
    } catch {
      if (this.available) console.warn(`copies: ${dir} is not writable, Icecast emergency copies are off`);
      this.available = false;
      return;
    }
    this.available = true;

    const wanted = wantedFallbackCopies(stations);
    const onDisk = new Set(await readdir(dir));

    // Remove what nobody refers to any more (old versions, deleted streams, leftovers).
    for (const name of onDisk) {
      if (!wanted.has(name)) {
        await rm(join(dir, name), { force: true });
        onDisk.delete(name);
      }
    }
    this.ready = new Set([...onDisk].filter((name) => wanted.has(name)));

    for (const [name, { station, stream }] of wanted) {
      if (onDisk.has(name)) continue;
      const source = join(config.mediaDir, fallbackRelativePath(station.id));
      if (!(await Bun.file(source).exists())) continue;
      const target = join(dir, name);
      const part = `${target}.part`;
      const scriptPath = join(config.dataDir, `copy-${station.id}-${stream.id}.liq`);
      await Bun.write(scriptPath, generateFallbackCopyScript(stream, source, part));
      const proc = Bun.spawn([config.liquidsoapBin, scriptPath], { stdout: 'ignore', stderr: 'pipe' });
      const timer = setTimeout(() => proc.kill('SIGKILL'), ENCODE_TIMEOUT_MS);
      const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      clearTimeout(timer);
      await rm(scriptPath, { force: true });
      const size = (await Bun.file(part).exists()) ? Bun.file(part).size : 0;
      if (code === 0 && size > 0) {
        await rename(part, target);
        this.ready.add(name);
        console.log(`copies: ${name} ready (${size} bytes)`);
      } else {
        await rm(part, { force: true });
        console.warn(`copies: encoding ${name} failed (exit ${code}): ${stderr.trim().split('\n').slice(-2).join(' | ')}`);
      }
      // A newer desired state supersedes the rest of this pass.
      if (this.again) return;
    }
  }
}
