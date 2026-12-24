import { execFileSync } from 'node:child_process';
import { extractPublishedSha } from './desktop-preview-decide.mjs';
import { extractReleasePublishedSha, NSH_BUNDLE_PATHS } from './nsh-preview-decide.mjs';

export const DESKTOP_PLATFORMS = ['macos-aarch64', 'windows-x86_64'];
export const DESKTOP_RELEASE_LAG_LIMIT_MS = 24 * 60 * 60 * 1000;
const MANIFEST_URL =
  'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json';
const RELEASE_API_URL =
  'https://api.github.com/repos/cairn-workspace/cairn/releases/tags/nsh-preview';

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
    detail: `published ${published.slice(0, 9)} is missing app bundle changes that landed ${hours}h ago (limit ${limitMs / 3_600_000}h); check the nsh-build runs`,
  };
}

export function firstUnpublishedBundleCommitMs({ publishedSha, git }) {
  const out = git([
    'log',
    '--format=%ct',
    '--reverse',
    `${publishedSha}..origin/main`,
    '--',
    ...NSH_BUNDLE_PATHS,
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
  let manifest = null;
  try {
    const res = await fetchImpl(MANIFEST_URL, { signal: AbortSignal.timeout(10_000) });
    if (res.ok) manifest = await res.json();
  } catch {
    manifest = null;
  }
  const needsReleaseSha =
    manifest !== null &&
    DESKTOP_PLATFORMS.some(
      (platform) =>
        Boolean(manifest.platforms?.[platform]) && extractPublishedSha(manifest, platform) === null,
    );
  if (needsReleaseSha) {
    try {
      const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
      const headers = { Accept: 'application/vnd.github+json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetchImpl(RELEASE_API_URL, {
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const releaseSha = extractReleasePublishedSha(await res.json());
        if (releaseSha !== null) {
          manifest = { ...manifest, cairn_sha: releaseSha };
        }
      }
    } catch {}
  }
  for (const platform of DESKTOP_PLATFORMS) {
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
