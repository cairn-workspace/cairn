import { execFileSync } from 'node:child_process';
import { DESKTOP_BUNDLE_PATHS, extractPublishedSha } from './desktop-preview-decide.mjs';

export const DESKTOP_PLATFORMS = ['darwin-aarch64', 'windows-x86_64'];
export const DESKTOP_RELEASE_LAG_LIMIT_MS = 24 * 60 * 60 * 1000;
const MANIFEST_BASE = 'https://github.com/cairn-workspace/cairn/releases/download/desktop-preview';

export function evaluateDesktopReleaseLag({
  platform,
  manifest,
  firstUnpublishedBundleCommitMs,
  now = Date.now(),
  limitMs = DESKTOP_RELEASE_LAG_LIMIT_MS,
}) {
  const id = `desktop-release-current:${platform}`;
  const published = extractPublishedSha(manifest, platform);
  if (published === null) {
    return { id, ok: false, detail: `no published ${platform} preview build` };
  }
  if (firstUnpublishedBundleCommitMs === null) {
    return {
      id,
      ok: true,
      detail: `published ${published.slice(0, 9)} has every app bundle change on main`,
    };
  }
  const lagMs = now - firstUnpublishedBundleCommitMs;
  const hours = Math.floor(lagMs / 3_600_000);
  return {
    id,
    ok: lagMs <= limitMs,
    detail: `published ${published.slice(0, 9)} is missing app bundle changes that landed ${hours}h ago (limit ${limitMs / 3_600_000}h); check the tauri-${platform.startsWith('darwin') ? 'mac' : 'win'}-build runs`,
  };
}

export function firstUnpublishedBundleCommitMs({ publishedSha, git }) {
  const out = git([
    'log',
    '--format=%ct',
    '--reverse',
    `${publishedSha}..origin/main`,
    '--',
    ...DESKTOP_BUNDLE_PATHS,
  ]);
  const first = out.split('\n').find((line) => line.trim() !== '');
  return first === undefined ? null : Number(first) * 1000;
}

export async function probeDesktopReleaseLag({
  repoRoot,
  fetchImpl = fetch,
  git = (args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }),
  now = Date.now(),
}) {
  const checks = [];
  for (const platform of DESKTOP_PLATFORMS) {
    let manifest = null;
    try {
      const res = await fetchImpl(`${MANIFEST_BASE}/latest-${platform}.json`, {
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) manifest = await res.json();
    } catch {
      manifest = null;
    }
    const published = extractPublishedSha(manifest, platform);
    let unpublishedMs = null;
    if (published !== null) {
      try {
        unpublishedMs = firstUnpublishedBundleCommitMs({ publishedSha: published, git });
      } catch {
        checks.push({
          id: `desktop-release-current:${platform}`,
          ok: false,
          detail: `published ${published.slice(0, 9)} is not in the local repository history`,
        });
        continue;
      }
    }
    checks.push(
      evaluateDesktopReleaseLag({
        platform,
        manifest,
        firstUnpublishedBundleCommitMs: unpublishedMs,
        now,
      }),
    );
  }
  return checks;
}
