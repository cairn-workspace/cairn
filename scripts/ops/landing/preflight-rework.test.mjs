import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';
import {
  collectActivePreflightRuns,
  evaluateRoundGuard,
  landedOnMain,
  pruneLandedEntries,
  readGhJson,
} from './preflight.mjs';
import {
  classifyExtraPreflightRound,
  extractPreflightReason,
  subjectsMatch,
  summarizeRework,
} from './preflight-rework.mjs';

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'xiechimon',
  GIT_AUTHOR_EMAIL: '157263579+xiechimon@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'xiechimon',
  GIT_COMMITTER_EMAIL: '157263579+xiechimon@users.noreply.github.com',
};

test('classifyExtraPreflightRound distinguishes red, rebase-only, and review-fix reruns', () => {
  assert.equal(
    classifyExtraPreflightRound({
      prev: { conclusion: 'failure', patchKey: 'p1' },
      cur: { conclusion: 'success', patchKey: 'p1' },
    }),
    'red',
  );
  assert.equal(
    classifyExtraPreflightRound({
      prev: { conclusion: 'cancelled', patchKey: 'p1' },
      cur: { conclusion: 'success', patchKey: 'p2' },
    }),
    'red',
  );
  assert.equal(
    classifyExtraPreflightRound({
      prev: { conclusion: 'success', patchKey: 'same-hash' },
      cur: { conclusion: 'success', patchKey: 'same-hash' },
    }),
    'rebase-only',
  );
  assert.equal(
    classifyExtraPreflightRound({
      prev: { conclusion: 'success', patchKey: 'before-review' },
      cur: { conclusion: 'success', patchKey: 'after-review-fix' },
    }),
    'review-fix',
  );
});

test('summarizeRework aggregates per-landing round percentiles and extra-round breakdown', () => {
  const summary = summarizeRework([
    {
      sha: 'aaa111',
      lane: 'm-1/lane-a',
      subject: 'feat(a): one',
      runs: [
        { conclusion: 'failure', patchKey: 'p1', durationMinutes: 5 },
        { conclusion: 'success', patchKey: 'p1', durationMinutes: 6 },
        { conclusion: 'success', patchKey: 'p1', durationMinutes: 4 },
        { conclusion: 'success', patchKey: 'p2', durationMinutes: 5 },
      ],
    },
    {
      sha: 'bbb222',
      lane: 'm-1/lane-b',
      subject: 'feat(b): two',
      runs: [{ conclusion: 'success', patchKey: 'q1', durationMinutes: 5 }],
    },
    {
      sha: 'ccc333',
      lane: 'm-1/lane-b',
      subject: 'feat(c): three',
      runs: [
        { conclusion: 'success', patchKey: 'r1', durationMinutes: 7 },
        { conclusion: 'success', patchKey: 'r2', durationMinutes: 5 },
      ],
    },
  ]);

  assert.equal(summary.landingCount, 3);
  assert.equal(summary.matchedLandings, 3);
  assert.equal(summary.totalPreflightRuns, 7);
  assert.equal(summary.roundsP50, 2);
  assert.equal(summary.roundsP90, 4);
  assert.equal(summary.roundsMax, 4);
  assert.equal(summary.extraRounds, 4);
  assert.deepEqual(summary.causes, {
    red: { count: 1, pct: 25, wastedMinutes: 5 },
    'rebase-only': { count: 1, pct: 25, wastedMinutes: 4 },
    'review-fix': { count: 2, pct: 50, wastedMinutes: 10 },
  });
  assert.equal(summary.topLanes[0].lane, 'm-1/lane-a');
  assert.equal(summary.topLanes[0].totalRuns, 4);
});

test('subjectsMatch and extractPreflightReason handle flattened Preflight-Reason run titles', () => {
  const title = 'fix(a): one Lane: m-1/wt Preflight-Reason: batch review';
  assert.equal(subjectsMatch('fix(a): one', title), true);
  assert.equal(subjectsMatch('fix(b): two', title), false);
  assert.equal(extractPreflightReason(title), 'batch review');
  assert.equal(extractPreflightReason('fix(a): plain title'), null);
});

test('readGhJson allocates at least 16MB maxBuffer and collectActivePreflightRuns projects runs with --jq', () => {
  const execCalls = [];
  const parsed = readGhJson(['api', 'repos/x/y/actions/runs'], {
    execFile: (cmd, args, opts) => {
      execCalls.push({ cmd, args, opts });
      return '{"workflow_runs":[]}';
    },
  });
  assert.deepEqual(parsed, { workflow_runs: [] });
  assert.equal(execCalls[0].cmd, 'gh');
  assert.ok((execCalls[0].opts.maxBuffer ?? 0) >= 16 * 1024 * 1024);

  const ghCalls = [];
  const active = collectActivePreflightRuns({
    repo: 'x/y',
    statuses: ['queued'],
    gh: (args) => {
      ghCalls.push(args);
      return {
        workflow_runs: [
          {
            id: 1,
            status: 'queued',
            head_branch: 'preflight/m-1/a',
            head_sha: 'abc',
            created_at: '2026-12-01T00:00:00Z',
          },
        ],
      };
    },
  });
  assert.equal(active.ok, true);
  assert.equal(active.runs.length, 1);
  assert.ok(ghCalls[0].includes('--jq'), 'collectActivePreflightRuns trims API payloads with --jq');
});

function landingRepo() {
  const cwd = makeTestTempDir('preflight-landed-');
  const run = (args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ...GIT_ENV },
    }).trim();
  const commit = (file, content, message) => {
    writeFileSync(join(cwd, file), content);
    run(['add', file]);
    run(['commit', '--quiet', '-m', message]);
    return run(['rev-parse', 'HEAD']);
  };
  run(['init', '--quiet', '-b', 'main']);
  commit('base.txt', 'v0\n', 'chore: base');
  return { cwd, run, commit };
}

test('a slice that push-queue rebased onto main counts as landed, so the next slice starts at round 1', () => {
  const { cwd, run, commit } = landingRepo();
  try {
    run(['checkout', '--quiet', '-b', 'lane']);
    const round1 = commit('tile.txt', 'tile\n', 'feat: slice 1');
    const round3 = commit('fix.txt', 'fix\n', 'fix: slice 1 review');
    run(['checkout', '--quiet', 'main']);
    commit('other.txt', 'other lane\n', 'feat: another lane');
    run(['checkout', '--quiet', 'lane']);
    run(['rebase', '--quiet', 'main']);
    run(['checkout', '--quiet', 'main']);
    run(['merge', '--quiet', '--ff-only', 'lane']);
    run(['checkout', '--quiet', 'lane']);
    const slice2 = commit('slice2.txt', 'slice 2\n', 'feat: slice 2');
    const ancestorOnly = (sha) =>
      spawnSync('git', ['merge-base', '--is-ancestor', sha, 'main'], { cwd }).status === 0;
    const history = [{ sha: round1 }, { sha: round3 }, { sha: round3 }];
    assert.equal(pruneLandedEntries(history, ancestorOnly).length, 3);
    const landed = (sha) => landedOnMain(sha, { cwd, mainRef: 'main' });
    const prior = pruneLandedEntries(history, landed);
    assert.deepEqual(prior, []);
    const guard = evaluateRoundGuard({
      priorEntries: prior,
      sha: slice2,
      reason: null,
      lane: 'm/lane',
      taskBranch: 'lane',
    });
    assert.equal(guard.ok, true);
    assert.equal(guard.round, 1);
    assert.equal(landedOnMain(slice2, { cwd, mainRef: 'main' }), false);
  } finally {
    releaseTestTempDir(cwd);
  }
});
