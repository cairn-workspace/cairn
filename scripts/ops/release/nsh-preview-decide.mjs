#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import {
  computePreviewVersion,
  decideDesktopPreview,
  EXEC_MAX_BUFFER,
  selectGreenCandidate,
} from './desktop-preview-decide.mjs';

export const DEFAULT_NSH_CHANNEL = 'stable';
const MAX_BACKTRACK_COMMITS = 50;

export const NSH_BUNDLE_PATHS = [
  'apps/nsh/',
  'apps/server/',
  'apps/daemon/',
  'packages/shared/',
  'packages/oar-runtime/',
  'package.json',
  'pnpm-lock.yaml',
  '.github/workflows/nsh-build.yml',
  'scripts/release/nsh-stamp-release.mjs',
  'scripts/ops/release/nsh-preview-decide.mjs',
  'scripts/testing/install-nsh.mjs',
  ':(exclude)apps/*/test/*',
  ':(exclude)apps/nsh/*.test.tsx',
  ':(exclude)apps/nsh/test/**/*.test.*',
  ':(exclude)packages/*/test/*',
  ':(exclude)*.md',
];

export function nshChannelReleaseTag(channel = DEFAULT_NSH_CHANNEL) {
  const clean = String(channel ?? '').trim() || DEFAULT_NSH_CHANNEL;
  return `nsh-${clean}`;
}

export function collectCandidateEntries({
  tipSha,
  minAgeHours = 0,
  nowSec = Math.floor(Date.now() / 1000),
  git,
}) {
  const hours = Number(minAgeHours);
  const args = ['rev-list', '--first-parent'];
  if (Number.isFinite(hours) && hours > 0) {
    const cutoffSec = nowSec - Math.floor(hours * 3600);
    args.push(`--before=${cutoffSec}`);
  }
  args.push('-n', String(MAX_BACKTRACK_COMMITS), '--format=%H:%ct', tipSha);
  return git(args)
    .split('\n')
    .map((line) => {
      const m = /^([0-9a-f]{40}):(\d+)$/i.exec(line.trim());
      return m ? { sha: m[1].toLowerCase(), commitTimeSec: Number(m[2]) } : null;
    })
    .filter(Boolean);
}

export function filterCandidatesByAge({
  entries,
  minAgeHours = 0,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  const hours = Number(minAgeHours);
  const minAgeSec = Number.isFinite(hours) && hours > 0 ? hours * 3600 : 0;
  return entries
    .filter((entry) => {
      if (!entry || typeof entry.sha !== 'string') return false;
      if (minAgeSec <= 0) return true;
      return Number.isFinite(entry.commitTimeSec) && nowSec - entry.commitTimeSec >= minAgeSec;
    })
    .map((entry) => entry.sha);
}

export function isCandidateBehindPublished({ candidateSha, currentPublishedSha, git }) {
  if (!candidateSha || !currentPublishedSha || candidateSha === currentPublishedSha) return false;
  try {
    git(['merge-base', '--is-ancestor', candidateSha, currentPublishedSha]);
    return true;
  } catch {
    return false;
  }
}

export function extractReleasePublishedSha(release) {
  if (release === null || release === undefined || typeof release !== 'object') return null;
  const body = typeof release.body === 'string' ? release.body : '';
  const match = /(?:\bcommit\s+|\/commits\/)([0-9a-f]{40})\b/i.exec(body);
  if (match) {
    return match[1].toLowerCase();
  }
  if (
    typeof release.target_commitish === 'string' &&
    /^[0-9a-f]{40}$/i.test(release.target_commitish)
  ) {
    return release.target_commitish.toLowerCase();
  }
  return null;
}

export function extractLatestJsonUpdatedAt(release) {
  if (release === null || release === undefined || typeof release !== 'object') return null;
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const latestAsset = assets.find((asset) => asset?.name === 'latest.json');
  const updatedAt =
    typeof latestAsset?.updated_at === 'string' ? latestAsset.updated_at.trim() : '';
  if (!updatedAt || !Number.isFinite(Date.parse(updatedAt))) return null;
  return updatedAt;
}

export function isWithinReleaseCooldown({
  publishedAtIso,
  minIntervalMinutes = 0,
  nowMs = Date.now(),
  force = false,
}) {
  if (force) return false;
  const minMinutes = Number(minIntervalMinutes);
  if (!Number.isFinite(minMinutes) || minMinutes <= 0) return false;
  if (typeof publishedAtIso !== 'string' || publishedAtIso.trim().length === 0) return false;
  const publishedMs = Date.parse(publishedAtIso);
  if (!Number.isFinite(publishedMs) || !Number.isFinite(nowMs)) return false;
  const elapsedMs = nowMs - publishedMs;
  if (elapsedMs < 0) return false;
  return elapsedMs < minMinutes * 60_000;
}

export function fetchNshRelease({ repo, channel = DEFAULT_NSH_CHANNEL, gh }) {
  const tag = nshChannelReleaseTag(channel);
  try {
    return JSON.parse(gh(['api', `repos/${repo}/releases/tags/${tag}`]));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    const msg = String(error?.stderr ?? error?.message ?? error);
    if (/404|not found/i.test(msg)) return null;
    throw error;
  }
}

export function fetchNshPublishedSha({ repo, channel = DEFAULT_NSH_CHANNEL, gh }) {
  return extractReleasePublishedSha(fetchNshRelease({ repo, channel, gh }));
}

export function nshBundleChanged({ baseSha, sha, git }) {
  if (!baseSha) {
    return {
      changed: true,
      files: [],
      reason: 'no prior nsh preview release manifest SHA exists to diff against',
    };
  }
  if (baseSha === sha) {
    return {
      changed: false,
      files: [],
      reason: `nsh channel release already publishes ${sha.slice(0, 9)}`,
    };
  }
  const diff = git(['diff', '--name-only', baseSha, sha, '--', ...NSH_BUNDLE_PATHS]);
  const files = diff.split('\n').filter((line) => line.length > 0);
  if (files.length === 0) {
    return {
      changed: false,
      files,
      reason: `no nsh bundle inputs changed since ${baseSha.slice(0, 9)}`,
    };
  }
  return {
    changed: true,
    files,
    reason: `${files.length} nsh bundle input(s) changed since ${baseSha.slice(0, 9)}: ${files.slice(0, 15).join(', ')}`,
  };
}

function defaultGit(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: EXEC_MAX_BUFFER }).trim();
}

function defaultGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: EXEC_MAX_BUFFER }).trim();
}

function main() {
  const repo = process.env.GATE_REPO || 'cairn-workspace/cairn';
  const channel = (process.env.NSH_CHANNEL || DEFAULT_NSH_CHANNEL).trim() || DEFAULT_NSH_CHANNEL;
  const force = process.env.FORCE_RELEASE === 'true';
  const minAgeHours = Number(process.env.MIN_AGE_HOURS || '0');
  const minReleaseIntervalMinutes = Number(process.env.MIN_RELEASE_INTERVAL_MINUTES || '0');
  const tipSha = (process.argv[2] || process.env.RELEASE_SHA || '').trim();
  if (!/^[0-9a-f]{40}$/i.test(tipSha)) {
    throw new Error(`invalid tip SHA: ${tipSha}`);
  }

  const release = fetchNshRelease({ repo, channel, gh: defaultGh });
  const currentPublishedSha = extractReleasePublishedSha(release);
  const latestJsonUpdatedAt = extractLatestJsonUpdatedAt(release);
  const nowMs = Date.now();

  if (
    isWithinReleaseCooldown({
      publishedAtIso: latestJsonUpdatedAt,
      minIntervalMinutes: minReleaseIntervalMinutes,
      nowMs,
      force,
    })
  ) {
    const elapsedMinutes = Math.floor((nowMs - Date.parse(latestJsonUpdatedAt)) / 60_000);
    console.log('release=false');
    console.log(`tag=${nshChannelReleaseTag(channel)}`);
    console.log(
      `reason=cooldown active: latest.json updated ${elapsedMinutes}m ago (< ${minReleaseIntervalMinutes}m)`,
    );
    return;
  }

  const rawEntries = collectCandidateEntries({ tipSha, minAgeHours, git: defaultGit });
  const candidates = filterCandidatesByAge({ entries: rawEntries, minAgeHours });

  const { sha: chosenSha, verdict: chosenVerdict } = selectGreenCandidate({
    candidates,
    repo,
    gh: defaultGh,
  });

  if (!chosenSha) {
    console.log('release=false');
    console.log(`tag=${nshChannelReleaseTag(channel)}`);
    console.log('reason=no green main commit found in backtrack window');
    return;
  }

  if (
    !force &&
    isCandidateBehindPublished({ candidateSha: chosenSha, currentPublishedSha, git: defaultGit })
  ) {
    console.log('release=false');
    console.log(`sha=${chosenSha}`);
    console.log(`tag=${nshChannelReleaseTag(channel)}`);
    console.log(
      `reason=soaked candidate ${chosenSha.slice(0, 9)} is behind already published ${currentPublishedSha.slice(0, 9)}`,
    );
    return;
  }

  const diffInfo = nshBundleChanged({
    baseSha: currentPublishedSha,
    sha: chosenSha,
    git: defaultGit,
  });
  const decision = decideDesktopPreview({
    sha: chosenSha,
    currentPublishedSha,
    verdict: chosenVerdict,
    changed: diffInfo.changed,
    force,
  });
  const commitCount = defaultGit(['rev-list', '--count', chosenSha]);
  const version = computePreviewVersion({ commitCount });

  console.log(`release=${decision.release ? 'true' : 'false'}`);
  console.log(`sha=${chosenSha}`);
  console.log(`version=${version}`);
  console.log(`tag=${nshChannelReleaseTag(channel)}`);
  console.log(`reason=${decision.reason.replace(/\r?\n/g, ' ')}`);
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url).pathname)
) {
  main();
}
