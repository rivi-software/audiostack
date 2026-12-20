import type { ReleaseInfo } from '@audiostack/shared';
import { config, VERSION } from './config.ts';

const TTL_MS = 15 * 60_000;
let cache: { at: number; releases: ReleaseInfo[] } | null = null;

interface GitHubRelease {
  tag_name?: unknown;
  name?: unknown;
  published_at?: unknown;
  html_url?: unknown;
  prerelease?: unknown;
  draft?: unknown;
}

export function parseReleases(body: unknown): ReleaseInfo[] {
  if (!Array.isArray(body)) return [];
  const out: ReleaseInfo[] = [];
  for (const item of body as GitHubRelease[]) {
    if (item.draft === true || typeof item.tag_name !== 'string' || !/^v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(item.tag_name)) continue;
    out.push({
      tag: item.tag_name,
      name: typeof item.name === 'string' && item.name ? item.name : item.tag_name,
      publishedAt: typeof item.published_at === 'string' ? item.published_at : '',
      url: typeof item.html_url === 'string' && item.html_url.startsWith('https://github.com/') ? item.html_url : '',
      prerelease: item.prerelease === true,
    });
  }
  return out;
}

/** Published releases, newest first. Cached; an empty list when GitHub cannot be reached. */
export async function releases(): Promise<ReleaseInfo[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.releases;
  try {
    const res = await fetch(`https://api.github.com/repos/${config.githubRepo}/releases?per_page=20`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': `AudioStack-updater/${VERSION}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    cache = { at: Date.now(), releases: parseReleases(await res.json()) };
  } catch (err) {
    console.warn(`updater: release list not available (${err instanceof Error ? err.message : String(err)})`);
    // Try again in a minute rather than at every request.
    cache = { at: Date.now() - TTL_MS + 60_000, releases: cache?.releases ?? [] };
  }
  return cache.releases;
}
