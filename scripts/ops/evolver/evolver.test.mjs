import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createGhIssueAdapter } from './issues.mjs';
import {
  buildEvalBugIssues,
  buildFailureMap,
  checkPatchAllowed,
  evaluateCandidateGate,
  fingerprintFailureBucket,
  syncEvalBugIssues,
} from './run.mjs';

describe('Phase 5 Evolver loop invariants', () => {
  it('blocks candidate patches touching eval/ or scripts/ops/evolver/', () => {
    const bad = checkPatchAllowed([
      'apps/server/src/coordinator/prompt.ts',
      'eval/memory/grader.ts',
      'scripts/ops/evolver/run.mjs',
    ]);
    assert.equal(bad.allowed, false);
    assert.deepEqual(bad.blocked, ['eval/memory/grader.ts', 'scripts/ops/evolver/run.mjs']);

    const ok = checkPatchAllowed(['apps/server/src/coordinator/prompt.ts']);
    assert.equal(ok.allowed, true);
    assert.deepEqual(ok.blocked, []);
  });

  it('aggregates WHY x WHERE failure buckets across behavior, memory, and proactivity scorecards', () => {
    const map = buildFailureMap([
      {
        suite: 'memory',
        results: [
          {
            caseId: 'mem-ku-01',
            dimension: 'knowledge-update',
            passed: false,
            reasons: ['stale_or_forbidden_fact: [gpt-5-mini]'],
          },
          {
            caseId: 'mem-ku-02',
            dimension: 'knowledge-update',
            passed: false,
            reasons: ['stale_or_forbidden_fact: [agent-desktop]'],
          },
          {
            caseId: 'mem-sse-01',
            dimension: 'single-session-extraction',
            passed: true,
            reasons: [],
          },
        ],
      },
      {
        suite: 'proactivity',
        results: [
          {
            caseId: 'pro-res-01',
            quadrant: 'restraint',
            passed: false,
            reasons: ['decision_mismatch: expected silent, got notify'],
          },
        ],
      },
    ]);
    assert.equal(map.length, 2);
    assert.equal(map[0].suite, 'memory');
    assert.equal(map[0].where, 'knowledge-update');
    assert.equal(map[0].why, 'stale_or_forbidden_fact');
    assert.equal(map[0].count, 2);
    assert.deepEqual(map[0].caseIds, ['mem-ku-01', 'mem-ku-02']);
  });

  it('rejects candidates with holdout regression or non-positive delta', () => {
    assert.equal(
      evaluateCandidateGate(
        { passRate: 0.72, holdoutPassRate: 0.7 },
        { passRate: 0.85, holdoutPassRate: 0.65 },
      ).accepted,
      false,
    );
    assert.equal(
      evaluateCandidateGate(
        { passRate: 0.72, holdoutPassRate: 0.7 },
        { passRate: 0.72, holdoutPassRate: 0.7 },
      ).accepted,
      false,
    );
    assert.equal(
      evaluateCandidateGate(
        { passRate: 0.72, holdoutPassRate: 0.7 },
        { passRate: 0.82, holdoutPassRate: 0.75 },
      ).accepted,
      true,
    );
  });

  it('builds deterministic deduped eval-bug issues and updates existing open issues by fingerprint', async () => {
    const map = buildFailureMap([
      {
        suite: 'proactivity',
        results: [
          {
            caseId: 'pro-res-01',
            quadrant: 'restraint',
            passed: false,
            reasons: ['decision_mismatch: expected silent, got notify'],
          },
          {
            caseId: 'pro-res-02',
            quadrant: 'restraint',
            passed: false,
            reasons: ['decision_mismatch: expected silent, got notify'],
          },
        ],
      },
      {
        suite: 'memory',
        results: [
          {
            caseId: 'mem-ku-01',
            dimension: 'knowledge-update',
            passed: false,
            reasons: ['stale_or_forbidden_fact: [old]'],
          },
        ],
      },
    ]);

    const fp0 = fingerprintFailureBucket(map[0]);
    assert.match(fp0, /^eval-bug-[0-9a-f]{12}$/);
    assert.equal(fingerprintFailureBucket(map[0]), fp0);

    const issues = buildEvalBugIssues(map, { minCount: 1, model: 'doubao/test-model' });
    assert.equal(issues.length, 2);
    assert.deepEqual(issues[0].labels, ['eval-bug']);
    assert.match(issues[0].title, /^\[eval-bug\] proactivity\/restraint: decision_mismatch/);
    assert.ok(issues[0].body.includes(`fingerprint=${fp0}`));

    const created = [];
    const commented = [];
    const actions = await syncEvalBugIssues(issues, {
      listOpenIssues: async () => [
        { number: 9001, body: `Previous run\n<!-- cairn-eval-bug:v1 fingerprint=${fp0} -->` },
      ],
      createIssue: async (payload) => {
        created.push(payload);
        return { number: 9002 };
      },
      commentIssue: async (number, body) => {
        commented.push({ number, body });
      },
    });

    assert.equal(created.length, 1);
    assert.equal(created[0].fingerprint, issues[1].fingerprint);
    assert.equal(commented.length, 1);
    assert.equal(commented[0].number, 9001);
    assert.deepEqual(
      actions.map((a) => a.action),
      ['updated', 'created'],
    );
  });

  it('accepts normalized cairn-eval-run/1 scorecards with cases and skips INFRA_ERROR', () => {
    const map = buildFailureMap([
      {
        schema: 'cairn-eval-run/1',
        suite: 'memory',
        cases: [
          {
            id: 'mem-ku-01',
            category: 'knowledge-update',
            verdict: 'FAIL',
            reasons: ['stale_fact: old value claimed'],
          },
          {
            id: 'mem-ku-02',
            category: 'knowledge-update',
            verdict: 'INFRA_ERROR',
            reasons: ['timeout: 150s'],
          },
          {
            id: 'mem-sse-01',
            category: 'single-session-extraction',
            verdict: 'PASS',
            reasons: [],
          },
        ],
      },
    ]);
    assert.equal(map.length, 1);
    assert.equal(map[0].suite, 'memory');
    assert.equal(map[0].where, 'knowledge-update');
    assert.equal(map[0].why, 'stale_fact');
    assert.equal(map[0].count, 1);
    assert.deepEqual(map[0].caseIds, ['mem-ku-01']);
  });

  it('ensures missing labels and retries gh issue create when eval-bug label is not found', async () => {
    const calls = [];
    let createAttempts = 0;
    const adapter = createGhIssueAdapter('cairn-workspace/cairn', async (cmd, args) => {
      calls.push([cmd, args]);
      if (args[0] === 'issue' && args[1] === 'create') {
        createAttempts += 1;
        if (createAttempts === 1) {
          const err = new Error('Command failed');
          err.stderr = "could not add label: 'eval-bug' not found\n";
          throw err;
        }
        return { stdout: 'https://github.com/cairn-workspace/cairn/issues/9999\n', stderr: '' };
      }
      if (args[0] === 'label' && args[1] === 'create') {
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected call: ${cmd} ${args.join(' ')}`);
    });

    const created = await adapter.createIssue({
      title: '[eval-bug] memory/knowledge-update: missing_expected_fact (5 cases)',
      body: 'body',
      labels: ['eval-bug'],
    });
    assert.deepEqual(created, { number: 9999 });
    assert.equal(createAttempts, 2);
    assert.equal(
      calls.some(
        ([, args]) => args[0] === 'label' && args[1] === 'create' && args[2] === 'eval-bug',
      ),
      true,
    );
  });
});
