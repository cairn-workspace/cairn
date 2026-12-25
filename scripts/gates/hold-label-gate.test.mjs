import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { HOLD_LABEL, pullRequestOfQueueRef, runHoldLabelGate } from './hold-label-gate.mjs';

const REF = 'refs/heads/gh-readonly-queue/main/pr-7075-1825bf7423ec3312b98e556deb5b6a5bbf7a3dae';
const run = (labels, ref = REF) =>
  runHoldLabelGate({ repo: 'cairn-workspace/cairn', ref, fetchLabels: () => labels });

test('a queued pull request on hold does not merge', () => {
  assert.equal(pullRequestOfQueueRef(REF), '7075');
  const held = run(['enhancement', HOLD_LABEL]);
  assert.equal(held.ok, false);
  assert.match(held.message, /#7075/);
  assert.equal(run(['enhancement']).ok, true);
});

test('a ref without a pull request, or labels that cannot be read, does not pass', () => {
  assert.equal(run([], 'refs/heads/main').ok, false);
  assert.throws(() =>
    runHoldLabelGate({
      repo: 'cairn-workspace/cairn',
      ref: REF,
      fetchLabels: () => {
        throw new Error('gh failed');
      },
    }),
  );
});

test('ci runs the gate in the merge queue, in the required verify-core job', () => {
  const ci = readFileSync(
    join(resolve(import.meta.dirname, '../..'), '.github/workflows/ci.yml'),
    'utf8',
  );
  const job = ci.split('\n  verify-core:\n')[1]?.split(/\n {2}[a-z][\w-]*:\n/)[0] ?? '';
  const step = job.split('\n      - name: ').find((s) => s.startsWith('Hold label gate'));
  assert.ok(step);
  assert.match(step, /if: github\.event_name == 'merge_group'\n/);
  assert.match(step, /run: node scripts\/gates\/hold-label-gate\.mjs/);
  assert.match(ci, /scripts\/gates\/hold-label-gate\.test\.mjs/);
});
