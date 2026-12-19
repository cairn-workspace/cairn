#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fetchDesktopReleases } from './last-desktop-release.mjs';
import { compareVersions, desktopTagVersion } from './next-desktop-version.mjs';
import { evaluate, fetchGateEvidence } from './release-gate.mjs';
import { mainDecision } from './release-tip.mjs';

export const RUNNER_ARTIFACTS_TAG = 'runner-artifacts';
export const MAX_CANDIDATE_AGE_MS = 72 * 60 * 60 * 1000;
const MAX_BACKTRACK_COMMITS = 50;

export const RUNNER_PATHS = [
  'apps/daemon/',
  'packages/shared/',
  'packages/oar-runtime/',
  'scripts/ops/release/stage-runner.mjs',
  'scripts/ops/release/check-runner-runtime.mjs',
  'scripts/ops/release/prune-staged-runner.mjs',
  'scripts/ops/release/check-virtual-store.mjs',
  'apps/server/build-info-resolve.mjs',
  'apps/server/pi-rpc-build.mjs',
  'scripts/release/esbuild-bundle-guard.mjs',
  'pnpm-lock.yaml',
  '.github/workflows/runner-release.yml',
  'scripts/ops/release/runner-release-decide.mjs',
  ':(exclude)apps/*/test/*',
  ':(exclude)packages/*/test/*',
  ':(exclude)*.md',
];

function parseVersionTriplet(raw) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(raw ?? '').trim());
  if (match === null) return null;
  return match.slice(1, 4).map(Number);
}

export function nextRunnerVersion({ runnerManifest, releases }) {
  let highest = [0, 1, 0];
  const manifestVersion = parseVersionTriplet(runnerManifest?.version);
  if (manifestVersion !== null && compareVersions(manifestVersion, highest) > 0) {
    highest = manifestVersion;
  }
  for (const release of releases ?? []) {
    if (release?.draft === true) continue;
    const desktopVersion = desktopTagVersion(release?.tag_name);
    if (desktopVersion !== null && compareVersions(desktopVersion, highest) > 0) {
      highest = desktopVersion;
    }
  }
  return `${highest[0]}.${highest[1]}.${highest[2] + 1}`;
}

export function fetchRunnerReleaseManifest({ repo, gh }) {
  let release;
  try {
    release = JSON.parse(gh(['api', `repos/${repo}/releases/tags/${RUNNER_ARTIFACTS_TAG}`]));
  } catch (error) {
    const msg = String(error?.stderr ?? error?.message ?? error);
    if (/404|not found/i.test(msg)) return null;
    throw error;
  }
  const asset = (release?.assets ?? []).find((entry) => entry?.name === 'runner-latest.json');
  if (asset?.id == null) return null;
  const raw = gh([
    'api',
    `repos/${repo}/releases/assets/${asset.id}`,
    '-H',
    'Accept: application/octet-stream',
  ]);
  return JSON.parse(raw);
}

export function runnerSourcesChanged({ baseSha, sha, git }) {
  if (baseSha === null || baseSha === undefined) {
    return {
      changed: true,
      files: [],
      reason: 'no published runner-artifacts manifest SHA exists to diff against',
    };
  }
  if (baseSha === sha) {
    return {
      changed: false,
      files: [],
      reason: `runner-artifacts already publishes ${sha.slice(0, 9)}`,
    };
  }
  const diff = git(['diff', '--name-only', baseSha, sha, '--', ...RUNNER_PATHS]);
  const files = diff.split('\n').filter((line) => line.length > 0);
  if (files.length === 0) {
    return {
      changed: false,
      files,
      reason: `nothing the runner ships changed since ${baseSha.slice(0, 9)}`,
    };
  }
  return {
    changed: true,
    files,
    reason: `${files.length} runner path(s) moved since ${baseSha.slice(0, 9)}: ${files.slice(0, 20).join(', ')}`,
  };
}

export function decideRunnerRelease({
  sha,
  currentRunnerSha,
  verdict,
  changed,
  eventName,
  withinWindow = true,
}) {
  if (verdict?.action !== 'release') {
    return {
      release: false,
      reason: `the candidate's required ci is not green: ${verdict?.reason ?? 'no ci verdict'}`,
    };
  }
  if (eventName === 'workflow_dispatch') {
    return {
      release: true,
      reason: `manual workflow_dispatch forces runner build for green main commit ${sha.slice(0, 9)}`,
    };
  }
  if (!withinWindow) {
    return {
      release: false,
      reason: 'candidate commit is older than 72h',
    };
  }
  if (currentRunnerSha !== null && currentRunnerSha !== undefined && sha === currentRunnerSha) {
    return {
      release: false,
      reason: `runner-artifacts already publishes ${sha.slice(0, 9)}`,
    };
  }
  if (changed !== true) {
    return {
      release: false,
      reason: 'nothing the runner ships changed since the current runner-artifacts commit',
    };
  }
  return {
    release: true,
    reason: `the candidate ${sha.slice(0, 9)} is green and runner sources changed`,
  };
}

function ensureCommitPresent(sha, git) {
  if (!sha || !/^[0-9a-f]{40}$/.test(sha)) return false;
  try {
    git(['cat-file', '-e', `${sha}^{commit}`]);
    return true;
  } catch {
    try {
      git(['fetch', '--no-tags', 'origin', sha]);
      return true;
    } catch {
      return false;
    }
  }
}

function commitTimestampMs(sha, git) {
  const raw = git(['show', '-s', '--format=%ct', sha]).trim();
  const sec = Number(raw);
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : null;
}

if (process.argv[1] && import.meta.filename === realpathSync(process.argv[1])) {
  const repo = process.env.GATE_REPO ?? process.env.GITHUB_REPOSITORY ?? 'xiechimon/cairn';
  const eventName = process.env.EVENT_NAME ?? '';
  const inputSha = (process.env.INPUT_SHA ?? '').trim();
  const git = (args) =>
    execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30_000 });
  const gh = (args) =>
    execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 30_000 });
  const tipSha =
    process.argv[2] ??
    process.env.RELEASE_SHA ??
    process.env.GITHUB_SHA ??
    git(['rev-parse', 'HEAD']).trim();

  try {
    const releases = fetchDesktopReleases({ repo, gh });
    const runnerManifest = fetchRunnerReleaseManifest({ repo, gh });
    const version = nextRunnerVersion({ runnerManifest, releases });
    const rawRunnerSha = runnerManifest?.sha ?? null;
    const currentRunnerSha = ensureCommitPresent(rawRunnerSha, git) ? rawRunnerSha : null;
    let selected = null;

    if (inputSha !== '') {
      if (!/^[0-9a-f]{40}$/.test(inputSha)) {
        throw new Error(`invalid sha '${inputSha}'`);
      }
      const onMain = mainDecision({ repo, sha: inputSha, gh });
      if (!onMain.onMain) {
        throw new Error(onMain.reason);
      }
      ensureCommitPresent(inputSha, git);
      const evidence = fetchGateEvidence({ repo, sha: inputSha, gh });
      const verdict = evaluate({ ...evidence, sha: inputSha, repo });
      const decision = decideRunnerRelease({
        sha: inputSha,
        currentRunnerSha,
        verdict,
        changed: true,
        eventName,
      });
      console.error(`[runner-release-decide] ${inputSha.slice(0, 9)}: ${decision.reason}`);
      if (decision.release) selected = inputSha;
    } else {
      ensureCommitPresent(tipSha, git);
      const nowMs = Date.now();
      const candidates = git([
        'rev-list',
        '--first-parent',
        `--max-count=${MAX_BACKTRACK_COMMITS}`,
        tipSha,
      ])
        .trim()
        .split('\n')
        .filter(Boolean);
      for (const candidate of candidates) {
        const isCurrentRunner = rawRunnerSha !== null && candidate === rawRunnerSha;
        if (isCurrentRunner && !(eventName === 'workflow_dispatch' && candidate === tipSha)) {
          console.error(
            `[runner-release-decide] ${candidate.slice(0, 9)}: already at current runner-artifacts SHA`,
          );
          break;
        }
        const commitMs =
          eventName === 'workflow_dispatch' ? null : commitTimestampMs(candidate, git);
        const withinWindow = commitMs === null || nowMs - commitMs <= MAX_CANDIDATE_AGE_MS;
        if (!withinWindow) {
          console.error(
            `[runner-release-decide] ${candidate.slice(0, 9)}: commit is older than 72h; skipping automatic release`,
          );
          continue;
        }
        const evidence = fetchGateEvidence({ repo, sha: candidate, gh });
        const verdict = evaluate({ ...evidence, sha: candidate, repo });
        const changed =
          eventName === 'workflow_dispatch'
            ? true
            : verdict.action === 'release'
              ? runnerSourcesChanged({ baseSha: currentRunnerSha, sha: candidate, git }).changed
              : false;
        const decision = decideRunnerRelease({
          sha: candidate,
          currentRunnerSha,
          verdict,
          changed,
          eventName,
          withinWindow,
        });
        console.error(`[runner-release-decide] ${candidate.slice(0, 9)}: ${decision.reason}`);
        if (decision.release) {
          selected = candidate;
          break;
        }
        if (isCurrentRunner) break;
      }
    }

    console.log(`release=${selected !== null}`);
    console.log(`sha=${selected ?? ''}`);
    console.log(`version=${selected !== null ? version : ''}`);
    process.exit(0);
  } catch (error) {
    console.error(
      `[runner-release-decide] could not judge candidate ${tipSha.slice(0, 9)}: ${String(error.message ?? error).split('\n')[0]}`,
    );
    process.exit(2);
  }
}
