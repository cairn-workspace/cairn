import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deriveOwner,
  descendantRuns,
  failedJobNames,
  guardDecision,
  isFullE2ePass,
  ownerNote,
  passedJobNames,
  pickBaseline,
} from './main-guard.mjs';

const commit = (sha, lane) => ({
  sha: sha.repeat(40).slice(0, 40),
  subject: `fix: change ${sha}`,
  body: `fix: change ${sha}\n\nLane: ${lane}\n`,
});

const fullE2eJobs = Array.from({ length: 4 }, (_, idx) => `browser-tests (e2e, ${idx + 1}, 4)`);

test('a first red attempt on main is rerun before anything is reverted', () => {
  assert.deepEqual(
    guardDecision({ attempt: 1, failed: ['desktop-smoke'], baselineFailed: [], suspects: [] }),
    { action: 'rerun' },
  );
});

test('a failure the previous main run already had is inherited and never reverted', () => {
  assert.deepEqual(
    guardDecision({
      attempt: 2,
      failed: ['journeys'],
      baselineFailed: ['journeys'],
      suspects: [commit('a', 'm-1/lane')],
    }),
    { action: 'inherited' },
  );
});

test('a new failure that survives the rerun names the commits since the last finished main run for fix-forward', () => {
  const suspects = [commit('a', 'm-1/lane'), commit('b', 'm-2/other')];
  assert.deepEqual(
    guardDecision({
      attempt: 2,
      failed: ['desktop-smoke', 'journeys'],
      baselineFailed: ['journeys'],
      suspects,
    }),
    { action: 'fix-forward', jobs: ['desktop-smoke'], suspects },
  );
});

test('the baseline is the newest finished main run before the red sha, and only red jobs count', () => {
  const order = ['r0', 'r1', 'r2', 'red', 'r4'];
  const isAncestor = (a, b) => order.indexOf(a) <= order.indexOf(b);
  const runs = [
    { id: 1, head_sha: 'r0', conclusion: 'success' },
    { id: 2, head_sha: 'r1', conclusion: 'failure' },
    { id: 3, head_sha: 'r2', conclusion: 'cancelled' },
    { id: 4, head_sha: 'red', conclusion: 'failure' },
  ];
  assert.equal(pickBaseline(runs, { redSha: 'red', isAncestor }).head_sha, 'r1');
  assert.deepEqual(descendantRuns(runs, { redSha: 'red', isAncestor }), []);
  assert.deepEqual(
    descendantRuns([...runs, { id: 5, head_sha: 'r4', conclusion: 'success' }], {
      redSha: 'red',
      isAncestor,
    }).map((run) => run.head_sha),
    ['r4'],
  );
  assert.deepEqual(
    failedJobNames([
      { name: 'journeys', conclusion: 'failure' },
      { name: 'desktop-smoke', conclusion: 'timed_out' },
      { name: 'e2e (1)', conclusion: 'cancelled' },
      { name: 'check', conclusion: 'success' },
    ]),
    ['desktop-smoke', 'journeys'],
  );
});

test('a later run that never executed the failed job leaves the breakage open', () => {
  const laterRun = [
    { name: 'browser-tests (e2e, 1, 1)', conclusion: 'success' },
    { name: 'check', conclusion: 'success' },
  ];
  const decision = guardDecision({
    attempt: 2,
    failed: ['browser-tests (perf)'],
    baselineFailed: [],
    suspects: [commit('a', 'm-1/lane')],
    passedLaterRuns: [passedJobNames(laterRun)],
  });
  assert.equal(decision.action, 'fix-forward');
  assert.deepEqual(decision.jobs, ['browser-tests (perf)']);
});

test('a later run that skipped or failed the job does not clear it', () => {
  const laterRun = [
    { name: 'browser-tests (perf)', conclusion: 'skipped' },
    { name: 'vitest-light (5)', conclusion: 'failure' },
  ];
  assert.deepEqual(passedJobNames(laterRun), []);
});

test('a later run that executed the failed job and passed clears it', () => {
  const laterRun = [
    { name: 'browser-tests (perf)', conclusion: 'success' },
    { name: 'browser-tests (e2e, 3, 8)', conclusion: 'success' },
  ];
  assert.deepEqual(
    guardDecision({
      attempt: 2,
      failed: ['browser-tests (perf)'],
      baselineFailed: [],
      suspects: [commit('a', 'm-1/lane')],
      passedLaterRuns: [passedJobNames(laterRun)],
    }),
    { action: 'fixed' },
  );
});

test('only the jobs no later run passed stay open for fix-forward', () => {
  const suspects = [commit('a', 'm-1/lane')];
  assert.deepEqual(
    guardDecision({
      attempt: 2,
      failed: ['browser-tests (perf)', 'browser-tests (e2e, 3, 4)'],
      baselineFailed: [],
      suspects,
      passedLaterRuns: [['browser-tests (perf)']],
    }),
    { action: 'fix-forward', jobs: ['browser-tests (e2e, 3, 4)'], suspects },
  );
});

test('a matching affected e2e shard name does not clear an e2e failure', () => {
  const suspects = [commit('a', 'm-1/lane')];
  assert.deepEqual(
    guardDecision({
      attempt: 2,
      failed: ['browser-tests (e2e, 1, 1)'],
      baselineFailed: [],
      suspects,
      passedLaterRuns: [['browser-tests (e2e, 1, 1)', 'check']],
    }),
    { action: 'fix-forward', jobs: ['browser-tests (e2e, 1, 1)'], suspects },
  );
});

test('a full eight-shard e2e pass in one later run clears any broken e2e shard', () => {
  assert.equal(isFullE2ePass(fullE2eJobs), true);
  assert.deepEqual(
    guardDecision({
      attempt: 2,
      failed: ['browser-tests (e2e, 2, 2)'],
      baselineFailed: [],
      suspects: [commit('a', 'm-1/lane')],
      passedLaterRuns: [fullE2eJobs],
    }),
    { action: 'fixed' },
  );
});

test('partial or split full-e2e shards across runs do not clear an e2e failure', () => {
  const suspects = [commit('a', 'm-1/lane')];
  assert.equal(isFullE2ePass(fullE2eJobs.slice(0, 3)), false);
  assert.deepEqual(
    guardDecision({
      attempt: 2,
      failed: ['browser-tests (e2e, 2, 2)'],
      baselineFailed: [],
      suspects,
      passedLaterRuns: [fullE2eJobs.slice(0, 3), ['browser-tests (e2e, 4, 4)']],
    }),
    { action: 'fix-forward', jobs: ['browser-tests (e2e, 2, 2)'], suspects },
  );
});

test('the owner comes from the lane trailer, then the PR head branch, then the author', () => {
  const pulls = [{ number: 5701, head: { ref: 'qa-fix/5698' }, user: { login: 'xiechimon' } }];
  const author = { authorName: 'Xmon Dai', authorEmail: 'xiechimon@qq.com' };
  assert.match(
    deriveOwner({ body: 'fix: x\n\nLane: m-1/lane\n', pulls, ...author }).label,
    /lane m-1\/lane/,
  );
  const fromPr = deriveOwner({ body: 'fix: x (#5701)', pulls, ...author });
  assert.match(fromPr.label, /PR #5701/);
  assert.match(fromPr.label, /qa-fix\/5698/);
  assert.equal(fromPr.mention, 'xiechimon');
  const fromAuthor = deriveOwner({ body: 'fix: x', pulls: [], ...author });
  assert.match(fromAuthor.label, /Xmon Dai/);
  assert.match(fromAuthor.label, /xiechimon@qq\.com/);
});

test('a commit with no derivable owner is announced loudly, never as a plain owner label', () => {
  assert.equal(deriveOwner({ body: 'fix: x', pulls: [], authorName: '', authorEmail: '' }), null);
  const note = ownerNote([
    { sha: 'a'.repeat(40), subject: 's', owner: null },
    { sha: 'b'.repeat(40), subject: 's', owner: { label: 'lane m-1/lane' } },
  ]);
  assert.match(note, /NO OWNER COULD BE DERIVED/);
  assert.match(note, /aaaaaaaaa/);
  assert.match(note, /lane m-1\/lane/);
});
