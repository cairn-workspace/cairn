#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import {
  computePreviewVersion,
  decideDesktopPreview,
  EXEC_MAX_BUFFER,
  selectGreenCandidate,
} from './desktop-preview-decide.mjs';

export const DEFAULT_NSH_CHANNEL = 'preview';
const MAX_BACKTRACK_COMMITS = 50;

export const NSH_BUNDLE_PATHS = [
  'apps/nsh/',
  'apps/server/',
  'apps/daemon/',
  'packages/shared/',
  'packages/oar-runtime/',
  'package.json',
  'pnpm-lock.yaml',
  '.github/workflows/nsh-mac-build.yml',
  'scripts/release/nsh-updater-manifest.mjs',
  'scripts/ops/release/nsh-preview-decide.mjs',
  'scripts/testing/install-nsh.mjs',
  ':(exclude)apps/*/test/*',
  ':(exclude)apps/nsh/*.test.tsx',
  ':(exclude)packages/*/test/*',
  ':(exclude)*.md',
];

export function nshChannelReleaseTag(channel = DEFAULT_NSH_CHANNEL) {
  const clean = String(channel ?? '').trim() || DEFAULT_NSH_CHANNEL;
  return `nsh-${clean}`;
}

export function nshManifestAssetName(channel = DEFAULT_NSH_CHANNEL, platform = null) {
  const clean = String(channel ?? '').trim() || DEFAULT_NSH_CHANNEL;
  return platform ? `nsh-latest-${clean}-${platform}.json` : `nsh-latest-${clean}.json`;
}

export function extractNshPublishedSha(manifest) {
  if (manifest === null || manifest === undefined || typeof manifest !== 'object') return null;
  const notes = typeof manifest.notes === 'string' ? manifest.notes : '';
  const match = /\bcommit\s+([0-9a-f]{40})\b/i.exec(notes);
  return match ? match[1].toLowerCase() : null;
}

export function fetchNshManifest({ repo, channel = DEFAULT_NSH_CHANNEL, platform = null, gh }) {
  const tag = nshChannelReleaseTag(channel);
  let release;
  try {
    release = JSON.parse(gh(['api', `repos/${repo}/releases/tags/${tag}`]));
  } catch (error) {
    const msg = String(error?.stderr ?? error?.message ?? error);
    if (/404|not found/i.test(msg)) return null;
    throw error;
  }
  const candidates = platform
    ? [nshManifestAssetName(channel, platform), nshManifestAssetName(channel, null)]
    : [nshManifestAssetName(channel, null)];
  for (const name of candidates) {
    const asset = (release?.assets ?? []).find((entry) => entry?.name === name);
    if (asset?.id == null) continue;
    const raw = gh([
      'api',
      `repos/${repo}/releases/assets/${asset.id}`,
      '-H',
      'Accept: application/octet-stream',
    ]);
    return JSON.parse(raw);
  }
  return null;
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
  const tipSha = (process.argv[2] || process.env.RELEASE_SHA || '').trim();
  if (!/^[0-9a-f]{40}$/i.test(tipSha)) {
    throw new Error(`invalid tip SHA: ${tipSha}`);
  }

  const targetPlatform = (process.env.NSH_PLATFORM || '').trim() || null;
  const manifest = fetchNshManifest({
    repo,
    channel,
    platform: targetPlatform,
    gh: defaultGh,
  });
  const currentPublishedSha = extractNshPublishedSha(manifest);

  const candidates = defaultGit([
    'rev-list',
    '--first-parent',
    '-n',
    String(MAX_BACKTRACK_COMMITS),
    tipSha,
  ])
    .split('\n')
    .filter((line) => /^[0-9a-f]{40}$/i.test(line));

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
