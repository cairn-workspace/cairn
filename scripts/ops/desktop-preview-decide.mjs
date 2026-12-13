#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { evaluate, fetchGateEvidence } from './release-gate.mjs';

export const DEFAULT_CHANNEL = 'preview';
export const EXEC_MAX_BUFFER = 32 * 1024 * 1024;
const MAX_BACKTRACK_COMMITS = 50;

export const DESKTOP_BUNDLE_PATHS = [
  'apps/tauri/',
  'apps/web/',
  'apps/server/',
  'apps/daemon/',
  'packages/shared/',
  'packages/oar-runtime/',
  'package.json',
  'pnpm-lock.yaml',
  '.github/workflows/tauri-mac-build.yml',
  'scripts/ops/desktop-preview-decide.mjs',
  ':(exclude)apps/*/test/*',
  ':(exclude)packages/*/test/*',
  ':(exclude)*.md',
];

export function channelReleaseTag(channel = DEFAULT_CHANNEL) {
  const clean = String(channel ?? '').trim() || DEFAULT_CHANNEL;
  return `desktop-${clean}`;
}

export function extractPublishedSha(manifest) {
  if (manifest === null || manifest === undefined || typeof manifest !== 'object') return null;
  if (typeof manifest.cairn_sha === 'string' && /^[0-9a-f]{40}$/i.test(manifest.cairn_sha)) {
    return manifest.cairn_sha.toLowerCase();
  }
  const notes = typeof manifest.notes === 'string' ? manifest.notes : '';
  const match = /\bcommit\s+([0-9a-f]{40})\b/i.exec(notes);
  return match ? match[1].toLowerCase() : null;
}

export function computePreviewVersion({ commitCount, channel = DEFAULT_CHANNEL }) {
  const count = Math.max(1, Number.parseInt(String(commitCount), 10) || 1);
  const cleanChannel = String(channel ?? '').trim() || DEFAULT_CHANNEL;
  if (cleanChannel === 'stable') return `0.1.${count}`;
  return `0.1.${count}`;
}

export function fetchChannelManifest({ repo, channel = DEFAULT_CHANNEL, gh }) {
  const tag = channelReleaseTag(channel);
  let release;
  try {
    release = JSON.parse(gh(['api', `repos/${repo}/releases/tags/${tag}`]));
  } catch (error) {
    const msg = String(error?.stderr ?? error?.message ?? error);
    if (/404|not found/i.test(msg)) return null;
    throw error;
  }
  const asset = (release?.assets ?? []).find((entry) => entry?.name === 'latest.json');
  if (asset?.id == null) return null;
  const raw = gh([
    'api',
    `repos/${repo}/releases/assets/${asset.id}`,
    '-H',
    'Accept: application/octet-stream',
  ]);
  return JSON.parse(raw);
}

export function desktopBundleChanged({ baseSha, sha, git }) {
  if (!baseSha) {
    return {
      changed: true,
      files: [],
      reason: 'no prior preview release manifest SHA exists to diff against',
    };
  }
  if (baseSha === sha) {
    return {
      changed: false,
      files: [],
      reason: `channel release already publishes ${sha.slice(0, 9)}`,
    };
  }
  const diff = git(['diff', '--name-only', baseSha, sha, '--', ...DESKTOP_BUNDLE_PATHS]);
  const files = diff.split('\n').filter((line) => line.length > 0);
  if (files.length === 0) {
    return {
      changed: false,
      files,
      reason: `no app bundle inputs changed since ${baseSha.slice(0, 9)}`,
    };
  }
  return {
    changed: true,
    files,
    reason: `${files.length} app bundle input(s) changed since ${baseSha.slice(0, 9)}: ${files.slice(0, 15).join(', ')}`,
  };
}

export function decideDesktopPreview({
  sha,
  currentPublishedSha,
  verdict,
  changed,
  force = false,
}) {
  if (verdict?.action !== 'release') {
    return {
      release: false,
      reason: `candidate commit ${String(sha).slice(0, 9)} is not green on CI: ${verdict?.reason ?? 'no verdict'}`,
    };
  }
  if (force) {
    return {
      release: true,
      reason: `forced dispatch for green main commit ${sha.slice(0, 9)}`,
    };
  }
  if (currentPublishedSha && sha === currentPublishedSha) {
    return {
      release: false,
      reason: `channel release already publishes ${sha.slice(0, 9)}`,
    };
  }
  if (changed !== true) {
    return {
      release: false,
      reason: 'app bundle contents did not change since last published preview release',
    };
  }
  return {
    release: true,
    reason: `app bundle inputs changed on green main commit ${sha.slice(0, 9)}`,
  };
}

export function buildUpdaterManifest({
  version,
  sha,
  channel = DEFAULT_CHANNEL,
  pubDate = new Date().toISOString(),
  platforms,
}) {
  return {
    version,
    channel,
    cairn_sha: sha,
    notes: `Cairn ${channel} build from main commit ${sha}`,
    pub_date: pubDate,
    platforms,
  };
}

function defaultGit(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: EXEC_MAX_BUFFER }).trim();
}

function defaultGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: EXEC_MAX_BUFFER }).trim();
}

export function selectGreenCandidate({
  candidates,
  repo,
  fetchEvidence = fetchGateEvidence,
  evalGate = evaluate,
  gh = defaultGh,
}) {
  for (const candidate of candidates) {
    const evidence = fetchEvidence({ repo, sha: candidate, gh });
    const verdict = evalGate({
      run: evidence.run,
      jobs: evidence.jobs,
      sha: candidate,
      repo,
    });
    if (verdict.action === 'release') {
      return { sha: candidate, verdict };
    }
  }
  return { sha: null, verdict: null };
}

function main() {
  const repo = process.env.GATE_REPO || 'xiechimon/cairn';
  const channel = (process.env.DESKTOP_CHANNEL || DEFAULT_CHANNEL).trim() || DEFAULT_CHANNEL;
  const force = process.env.FORCE_RELEASE === 'true';
  const tipSha = (process.argv[2] || process.env.RELEASE_SHA || '').trim();
  if (!/^[0-9a-f]{40}$/i.test(tipSha)) {
    throw new Error(`invalid tip SHA: ${tipSha}`);
  }

  const manifest = fetchChannelManifest({ repo, channel, gh: defaultGh });
  const currentPublishedSha = extractPublishedSha(manifest);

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
    console.log(`channel=${channel}`);
    console.log(`tag=${channelReleaseTag(channel)}`);
    console.log('reason=no green main commit found in backtrack window');
    return;
  }

  const diffInfo = desktopBundleChanged({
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
  const version = computePreviewVersion({ commitCount, channel });

  console.log(`release=${decision.release ? 'true' : 'false'}`);
  console.log(`sha=${chosenSha}`);
  console.log(`version=${version}`);
  console.log(`channel=${channel}`);
  console.log(`tag=${channelReleaseTag(channel)}`);
  console.log(`reason=${decision.reason.replace(/\r?\n/g, ' ')}`);
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url).pathname)
) {
  main();
}
