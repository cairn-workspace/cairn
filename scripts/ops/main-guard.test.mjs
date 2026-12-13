import assert from 'node:assert/strict';
import test from 'node:test';
import { failedJobNames, fixedSince, guardDecision, pickBaseline } from './main-guard.mjs';

const commit = (sha, lane) => ({
  sha: sha.repeat(40).slice(0, 40),
  subject: `fix: change ${sha}`,
  body: `fix: change ${sha}\n\nLane: ${lane}\n`,
});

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
  assert.equal(fixedSince(runs, { redSha: 'red', isAncestor }), false);
  assert.equal(
    fixedSince([...runs, { id: 5, head_sha: 'r4', conclusion: 'success' }], {
      redSha: 'red',
      isAncestor,
    }),
    true,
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
