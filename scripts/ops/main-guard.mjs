#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { ownerOf } from './rebase-equivalence.mjs';

export const GUARD_LANE = 'main-guard';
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

export function fixedSince(runs, { redSha, isAncestor }) {
  return runs.some(
    (run) =>
      run.head_sha !== redSha && run.conclusion === 'success' && isAncestor(redSha, run.head_sha),
  );
}

export function guardDecision({ attempt, failed, baselineFailed, suspects, fixed = false }) {
  if (failed.length === 0) return { action: 'none' };
  if (attempt < 2) return { action: 'rerun' };
  if (fixed) return { action: 'fixed' };
  const failing = failed;
  const known = new Set(baselineFailed);
  const jobs = failing.filter((name) => !known.has(name));
  if (jobs.length === 0) return { action: 'inherited' };
  const owned = suspects;
  return { action: 'fix-forward', jobs, suspects: owned };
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
    '--format=%H%x1f%s%x1f%B%x1e',
    baseline ? `${baseline.head_sha}..${redSha}` : `${redSha}~1..${redSha}`,
  ])
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [sha, subject, body] = entry.split('\x1f');
      return { sha, subject, body };
    });
  const decision = guardDecision({
    attempt,
    failed,
    baselineFailed,
    suspects,
    fixed: fixedSince(mainRuns, { redSha, isAncestor }),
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
  const owners = [
    ...new Set(
      decision.suspects.map((commit) => ownerOf(commit.body)?.label ?? 'no owner trailer'),
    ),
  ].join(', ');
  for (const commit of decision.suspects)
    comment(
      repo,
      commit.sha,
      `main went red in ${decision.jobs.join(', ')} after this commit (${runUrl}); those jobs passed on the run before it. main-guard no longer reverts: fix forward on main. Owner: ${owners}.`,
    );
  console.log(`[main-guard] fix-forward: named ${owners} on the suspect commits`);
  process.exit(1);
}
