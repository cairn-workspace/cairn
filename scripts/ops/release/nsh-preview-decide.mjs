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
const MAX_SOAK_BACKTRACK_COMMITS = 200;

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

export function extractReleasePublishedAtMs(release) {
  if (release === null || release === undefined || typeof release !== 'object') return null;
  const timestamps = [];
  if (Array.isArray(release.assets)) {
    for (const asset of release.assets) {
      if (!asset || typeof asset !== 'object') continue;
      for (const field of [asset.updated_at, asset.created_at]) {
        const parsed = typeof field === 'string' ? Date.parse(field) : Number.NaN;
        if (Number.isFinite(parsed)) timestamps.push(parsed);
      }
    }
  }
  for (const field of [release.published_at, release.created_at]) {
    const parsed = typeof field === 'string' ? Date.parse(field) : Number.NaN;
    if (Number.isFinite(parsed)) timestamps.push(parsed);
  }
  if (timestamps.length === 0) return null;
  return Math.max(...timestamps);
}

export function checkReleaseCooldown({
  publishedAtMs,
  cooldownMinutes = 0,
  nowMs = Date.now(),
  force = false,
}) {
  if (force) {
    return { skip: false, elapsedMinutes: null, remainingMinutes: 0, reason: '' };
  }
  const minutes = Number(cooldownMinutes);
  if (!Number.isFinite(minutes) || minutes <= 0 || !Number.isFinite(publishedAtMs)) {
    return { skip: false, elapsedMinutes: null, remainingMinutes: 0, reason: '' };
  }
  const elapsedMs = Math.max(0, nowMs - publishedAtMs);
  const cooldownMs = minutes * 60_000;
  if (elapsedMs < cooldownMs) {
    const elapsedMinutes = Math.floor(elapsedMs / 60_000);
    const remainingMinutes = Math.ceil((cooldownMs - elapsedMs) / 60_000);
    return {
      skip: true,
      elapsedMinutes,
      remainingMinutes,
      reason: `cooldown active: last release published ${elapsedMinutes}m ago (< ${minutes}m cooldown, ${remainingMinutes}m remaining)`,
    };
  }
  return {
    skip: false,
    elapsedMinutes: Math.floor(elapsedMs / 60_000),
    remainingMinutes: 0,
    reason: '',
  };
}

export function fetchNshPublishedRelease({ repo, channel = DEFAULT_NSH_CHANNEL, gh }) {
  const tag = nshChannelReleaseTag(channel);
  let release;
  try {
    release = JSON.parse(gh(['api', `repos/${repo}/releases/tags/${tag}`]));
  } catch (error) {
    const msg = String(error?.stderr ?? error?.message ?? error);
    if (/404|not found/i.test(msg)) return { sha: null, publishedAtMs: null };
    throw error;
  }
  return {
    sha: extractReleasePublishedSha(release),
    publishedAtMs: extractReleasePublishedAtMs(release),
  };
}

export function fetchNshPublishedSha({ repo, channel = DEFAULT_NSH_CHANNEL, gh }) {
  return fetchNshPublishedRelease({ repo, channel, gh }).sha;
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
  const cooldownMinutes = Number(process.env.COOLDOWN_MINUTES || '0');
  const tipSha = (process.argv[2] || process.env.RELEASE_SHA || '').trim();
  if (!/^[0-9a-f]{40}$/i.test(tipSha)) {
    throw new Error(`invalid tip SHA: ${tipSha}`);
  }

  const { sha: currentPublishedSha, publishedAtMs: currentPublishedAtMs } =
    fetchNshPublishedRelease({ repo, channel, gh: defaultGh });

  const cooldown = checkReleaseCooldown({
    publishedAtMs: currentPublishedAtMs,
    cooldownMinutes,
    force,
  });
  if (cooldown.skip) {
    console.log('release=false');
    console.log(`sha=${tipSha}`);
    console.log(`tag=${nshChannelReleaseTag(channel)}`);
    console.log(`reason=${cooldown.reason}`);
    return;
  }

  const limit =
    Number.isFinite(minAgeHours) && minAgeHours > 0
      ? MAX_SOAK_BACKTRACK_COMMITS
      : MAX_BACKTRACK_COMMITS;
  const rawEntries = defaultGit([
    'rev-list',
    '--first-parent',
    '-n',
    String(limit),
    '--format=%H:%ct',
    tipSha,
  ])
    .split('\n')
    .map((line) => {
      const m = /^([0-9a-f]{40}):(\d+)$/i.exec(line.trim());
      return m ? { sha: m[1].toLowerCase(), commitTimeSec: Number(m[2]) } : null;
    })
    .filter(Boolean);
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
