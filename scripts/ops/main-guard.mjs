#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { ownerOf } from './rebase-equivalence.mjs';

export const GUARD_LANE = 'main-guard';
export const FULL_E2E_SHARDS = 8;
const E2E_SHARD_RE = /^browser-tests \(e2e, (\d+), (\d+)\)$/;
const RED_JOB = new Set(['failure', 'timed_out']);
export function failedJobNames(jobs) {
  return [
    ...new Set(jobs.filter((job) => RED_JOB.has(job.conclusion)).map((job) => job.name)),
  ].sort();
}

export function pickBaseline(runs, { redSha, isAncestor }) {
  return (
    [...runs]
      .filter(
        (run) =>
          run.head_sha !== redSha &&
          ['success', 'failure'].includes(run.conclusion) &&
          isAncestor(run.head_sha, redSha),
      )
      .sort((a, b) => b.id - a.id)[0] ?? null
  );
}

export function descendantRuns(runs, { redSha, isAncestor }) {
  return [...runs]
    .filter(
      (run) =>
        run.head_sha !== redSha &&
        ['success', 'failure'].includes(run.conclusion) &&
        isAncestor(redSha, run.head_sha),
    )
    .sort((a, b) => b.id - a.id);
}

export function passedJobNames(jobs) {
  return [...new Set(jobs.filter((job) => job.conclusion === 'success').map((job) => job.name))];
}

export function isFullE2ePass(jobNames) {
  const passed = new Set();
  for (const name of jobNames) {
    const match = E2E_SHARD_RE.exec(name);
    if (!match) continue;
    const shard = Number(match[1]);
    const total = Number(match[2]);
    if (total === FULL_E2E_SHARDS && shard >= 1 && shard <= FULL_E2E_SHARDS) passed.add(shard);
  }
  return passed.size === FULL_E2E_SHARDS;
}

function isJobCleared(name, passedLaterRuns) {
  if (E2E_SHARD_RE.test(name)) return passedLaterRuns.some((runJobs) => isFullE2ePass(runJobs));
  return passedLaterRuns.some((runJobs) => runJobs.includes(name));
}

export function guardDecision({ attempt, failed, baselineFailed, suspects, passedLaterRuns = [] }) {
  if (failed.length === 0) return { action: 'none' };
  if (attempt < 2) return { action: 'rerun' };
  const open = failed.filter((name) => !isJobCleared(name, passedLaterRuns));
  if (open.length === 0) return { action: 'fixed' };
  const known = new Set(baselineFailed);
  const jobs = open.filter((name) => !known.has(name));
  if (jobs.length === 0) return { action: 'inherited' };
  return { action: 'fix-forward', jobs, suspects };
}

export function deriveOwner({ body, pulls = [], authorName = '', authorEmail = '' }) {
  const trailer = ownerOf(body);
  if (trailer) return { label: trailer.label };
  const pull = pulls.find((candidate) => candidate.head?.ref);
  if (pull) {
    const login = pull.user?.login;
    return {
      label: `PR #${pull.number} (branch ${pull.head.ref}${login ? `, by @${login}` : ''})`,
      mention: login,
    };
  }
  if (authorName || authorEmail)
    return { label: `commit author ${authorName} <${authorEmail}>`.replace(' <>', '') };
  return null;
}

export function ownerNote(suspects) {
  const unowned = suspects.filter((commit) => !commit.owner);
  const owned = [...new Set(suspects.filter((commit) => commit.owner).map((c) => c.owner.label))];
  const parts = [];
  if (owned.length > 0) parts.push(`Owner: ${owned.join(', ')}.`);
  if (unowned.length > 0)
    parts.push(
      `NO OWNER COULD BE DERIVED for ${unowned.map((commit) => commit.sha.slice(0, 9)).join(', ')} (no Lane trailer, no PR, no author): someone must claim the fix by hand.`,
    );
  return parts.join(' ');
}

function ghJson(args) {
  return JSON.parse(
    execFileSync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }),
  );
}

function jobsOf(repo, runId, attempt) {
  const jobs = [];
  for (let page = 1; ; page += 1) {
    const batch =
      ghJson([
        `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
      ]).jobs ?? [];
    jobs.push(...batch);
    if (batch.length < 100) return jobs;
  }
}

function comment(repo, sha, body) {
  const posted = spawnSync(
    'gh',
    ['api', '--method', 'POST', `repos/${repo}/commits/${sha}/comments`, '-f', `body=${body}`],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  if (posted.status !== 0) console.log(`::warning::could not comment on ${sha.slice(0, 9)}`);
}

if (process.argv[1] && import.meta.filename === realpathSync(process.argv[1])) {
  const repo = process.env.GITHUB_REPOSITORY ?? 'xiechimon/cairn';
  const runId = process.env.RUN_ID;
  const attempt = Number(process.env.RUN_ATTEMPT ?? 1);
  const redSha = process.env.RED_SHA;
  const runUrl = `https://github.com/${repo}/actions/runs/${runId}`;
  const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const isAncestor = (a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b]).status === 0;

  const attemptJobs = jobsOf(repo, runId, attempt);
  const failed = failedJobNames(attemptJobs);
  const mainRuns =
    ghJson([
      `repos/${repo}/actions/workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=100`,
    ]).workflow_runs ?? [];
  const baseline = pickBaseline(mainRuns, { redSha, isAncestor });
  const baselineFailed =
    baseline && baseline.conclusion === 'failure'
      ? failedJobNames(jobsOf(repo, baseline.id, baseline.run_attempt ?? 1))
      : [];
  const suspects = git([
    'log',
    '--no-merges',
    '--format=%H%x1f%an%x1f%ae%x1f%B%x1e',
    baseline ? `${baseline.head_sha}..${redSha}` : `${redSha}~1..${redSha}`,
  ])
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [sha, authorName, authorEmail, body] = entry.split('\x1f');
      return { sha, subject: body.split('\n')[0], body, authorName, authorEmail };
    });
  const passedLaterRuns = [];
  if (attempt >= 2) {
    for (const run of descendantRuns(mainRuns, { redSha, isAncestor })) {
      passedLaterRuns.push(passedJobNames(jobsOf(repo, run.id, run.run_attempt ?? 1)));
      if (failed.every((name) => isJobCleared(name, passedLaterRuns))) break;
    }
  }
  const decision = guardDecision({
    attempt,
    failed,
    baselineFailed,
    suspects,
    passedLaterRuns,
  });
  console.log(`[main-guard] ${redSha.slice(0, 9)} attempt ${attempt}: ${decision.action}`);

  if (decision.action === 'rerun') {
    const rerun = spawnSync(
      'gh',
      ['api', '--method', 'POST', `repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`],
      { stdio: 'inherit' },
    );
    process.exit(rerun.status ?? 1);
  }
  if (decision.action !== 'fix-forward') process.exit(0);

  // fix-forward: main stays red until a person lands the repair. Automatic
  // reverts were retired because they cannot back out structural change (the
  // revert's own preflight fails on the same gates) and the owner fixes
  // forward instead; the rerun above already filtered flaky failures.
  for (const commit of decision.suspects) {
    let pulls = [];
    try {
      pulls = ghJson([`repos/${repo}/commits/${commit.sha}/pulls`]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`::warning::could not look up PRs for ${commit.sha.slice(0, 9)}: ${msg}`);
      pulls = [];
    }
    commit.owner = deriveOwner({ ...commit, pulls });
  }
  const note = ownerNote(decision.suspects);
  const mentions = [
    ...new Set(decision.suspects.map((commit) => commit.owner?.mention).filter(Boolean)),
  ]
    .map((login) => `@${login}`)
    .join(' ');
  for (const commit of decision.suspects)
    comment(
      repo,
      commit.sha,
      `main went red in ${decision.jobs.join(', ')} after this commit (${runUrl}); no later main run has passed those jobs. main-guard no longer reverts: fix forward on main. ${note}${mentions ? ` ${mentions}` : ''}`,
    );
  if (decision.suspects.some((commit) => !commit.owner))
    console.log(`::error::main-guard fix-forward without an owner: ${note}`);
  console.log(`[main-guard] fix-forward: ${note}`);
  process.exit(1);
}
