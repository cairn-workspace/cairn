import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  evaluateMergeQueueAllGreen,
  parseRepoArg,
  REQUIRED_GROUPING_STRATEGY,
  RULESET_NAME,
  runMergeQueueAllGreenGate,
} from './merge-queue-allgreen-gate.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');

const makeRuleset = ({
  name = RULESET_NAME,
  enforcement = 'active',
  groupingStrategy = REQUIRED_GROUPING_STRATEGY,
  includeMergeQueue = true,
} = {}) => ({
  id: 27568038,
  name,
  enforcement,
  rules: includeMergeQueue
    ? [
        { type: 'deletion' },
        {
          type: 'merge_queue',
          parameters: {
            merge_method: 'SQUASH',
            grouping_strategy: groupingStrategy,
          },
        },
      ]
    : [{ type: 'deletion' }],
});

test('passes only when green-main is active and uses ALLGREEN grouping_strategy', () => {
  const ok = evaluateMergeQueueAllGreen(makeRuleset());
  assert.equal(ok.ok, true);
  assert.match(ok.message, /ALLGREEN/);

  const viaRunner = runMergeQueueAllGreenGate({
    repo: 'cairn-workspace/cairn',
    fetchRuleset: () => makeRuleset(),
  });
  assert.equal(viaRunner.ok, true);
});

test('fails when grouping_strategy is HEADGREEN or missing', () => {
  const headgreen = evaluateMergeQueueAllGreen(makeRuleset({ groupingStrategy: 'HEADGREEN' }));
  assert.equal(headgreen.ok, false);
  assert.match(headgreen.message, /HEADGREEN/);
  assert.match(headgreen.message, /ALLGREEN/);

  const missing = evaluateMergeQueueAllGreen(makeRuleset({ groupingStrategy: null }));
  assert.equal(missing.ok, false);
  assert.match(missing.message, /ALLGREEN/);
});

test('fails when green-main is missing, inactive, or lacks a merge_queue rule', () => {
  assert.equal(evaluateMergeQueueAllGreen(null).ok, false);
  assert.equal(evaluateMergeQueueAllGreen(makeRuleset({ enforcement: 'disabled' })).ok, false);
  assert.equal(evaluateMergeQueueAllGreen(makeRuleset({ enforcement: 'evaluate' })).ok, false);
  assert.equal(evaluateMergeQueueAllGreen(makeRuleset({ includeMergeQueue: false })).ok, false);
});

test('fails on empty repo and propagates gh api fetch failures', () => {
  const noRepo = runMergeQueueAllGreenGate({ repo: '', fetchRuleset: () => makeRuleset() });
  assert.equal(noRepo.ok, false);
  assert.equal(parseRepoArg(['--repo', 'cairn-workspace/cairn'], ''), 'cairn-workspace/cairn');
  assert.equal(parseRepoArg([], 'cairn-workspace/cairn'), 'cairn-workspace/cairn');

  assert.throws(() =>
    runMergeQueueAllGreenGate({
      repo: 'cairn-workspace/cairn',
      fetchRuleset: () => {
        throw new Error('gh api failed');
      },
    }),
  );
});

test('docs/ops/landing.md requires disabling auto-merge when adding coordinator-hold', () => {
  const landing = readFileSync(join(REPO_ROOT, 'docs/ops/landing.md'), 'utf8');
  assert.match(landing, /coordinator-hold[\s\S]*gh pr merge <n> --disable-auto/);
});

test('ci ops-tests runs merge-queue-allgreen-gate.test.mjs', () => {
  const ci = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /scripts\/gates\/merge-queue-allgreen-gate\.test\.mjs/);
});
