import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APPROVAL_LABEL,
  evaluateEvalOverfit,
  isEvalCodePath,
  isKeyProdLeakPath,
  isProtectedExamPath,
  scanTextForBenchmarkLeaks,
} from './eval-overfit-gate.mjs';

test('pure docs and unrelated code pass without owner label', () => {
  const docsOnly = evaluateEvalOverfit({
    changedFiles: ['eval/README.md', 'docs/ops/eval-playbook.md', 'AGENTS.md'],
  });
  assert.equal(docsOnly.ok, true);
  assert.equal(docsOnly.needsApproval, false);

  const unrelated = evaluateEvalOverfit({
    changedFiles: ['apps/nsh/src/components/Sidebar.tsx'],
  });
  assert.equal(unrelated.ok, true);
  assert.equal(unrelated.needsApproval, false);
});

test('mixing production code and eval/ requires the approved label', () => {
  const denied = evaluateEvalOverfit({
    changedFiles: ['apps/server/src/services/memory/memory-index.ts', 'eval/harness/cli-model.ts'],
    labels: [],
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.needsApproval, true);
  assert.equal(denied.mixedProdAndEval, true);
  assert.match(denied.reason, /mixes production code/);

  const allowed = evaluateEvalOverfit({
    changedFiles: ['apps/server/src/services/memory/memory-index.ts', 'eval/harness/cli-model.ts'],
    labels: [APPROVAL_LABEL],
  });
  assert.equal(allowed.ok, true);
});

test('modifying protected exam files requires the approved label on pull_request', () => {
  for (const examFile of [
    'eval/suites/coordinator/cases.json',
    'eval/suites/coordinator/grader.ts',
    'eval/suites/memory/haystack.ts',
    'eval/suites/memory/datasets/holdout.json',
    'eval/suites/suggest-replies/runner.ts',
    'eval/suites/memory/real-coordinator.ts',
    'eval/suites/worker-tools/real-cli-driver.ts',
    'eval/suites/reply-drawing/cases.ts',
    'eval/suites/reply-drawing/grade.ts',
    'eval/suites/reply-drawing/model.ts',
    'eval/harness/acp-coordinator.ts',
  ]) {
    assert.equal(isProtectedExamPath(examFile), true, examFile);
    const denied = evaluateEvalOverfit({ changedFiles: [examFile], labels: [] });
    assert.equal(denied.ok, false, examFile);
    assert.equal(denied.needsApproval, true, examFile);

    const allowed = evaluateEvalOverfit({ changedFiles: [examFile], labels: [APPROVAL_LABEL] });
    assert.equal(allowed.ok, true, examFile);
  }
  assert.equal(isProtectedExamPath('eval/suites/coordinator/shim-prompt.test.ts'), false);
  assert.equal(isProtectedExamPath('eval/README.md'), false);
  assert.equal(isEvalCodePath('eval/README.md'), false);
  assert.equal(isEvalCodePath('eval/cli/index.ts'), true);
});

test('merge_group skips label requirement but still blocks benchmark decoy leaks', () => {
  const cleanQueue = evaluateEvalOverfit({
    changedFiles: ['eval/suites/coordinator/cases.json'],
    labels: [],
    eventName: 'merge_group',
  });
  assert.equal(cleanQueue.ok, true);

  const leakyQueue = evaluateEvalOverfit({
    changedFiles: ['apps/server/src/services/memory/memory-stale-rules.ts'],
    labels: [APPROVAL_LABEL],
    eventName: 'merge_group',
    readText: () => 'const re = /qa[\\s-]+mirror|decoy/i;\n',
  });
  assert.equal(leakyQueue.ok, false);
  assert.equal(leakyQueue.needsApproval, false);
  assert.equal(leakyQueue.leaks.length, 2);
  assert.match(leakyQueue.reason, /memory-stale-rules\.ts:1/);
});

test('negative controls catch benchmark decoy strings and regex literals in key prod dirs', () => {
  const samples = [
    {
      file: 'apps/server/src/services/memory/memory-stale-rules.ts',
      text: 'const a = /qa[\\s-]+mirror/i;',
    },
    {
      file: 'apps/server/src/services/memory/memory-stale-rules.ts',
      text: 'const b = "decoy note";',
    },
    {
      file: 'apps/server/src/services/memory/memory-stale-rules.ts',
      text: 'const c = /shadow[\\s-]+benchmark/i;',
    },
    {
      file: 'apps/server/src/services/memory/memory-stale-rules.ts',
      text: 'const d = "test fixture";',
    },
    {
      file: 'apps/server/src/services/coordinator/runner.ts',
      text: 'if (/using\\s+memory_search/i.test(t)) return;',
    },
  ];

  for (const sample of samples) {
    assert.equal(isKeyProdLeakPath(sample.file), true, sample.file);
    const result = evaluateEvalOverfit({
      changedFiles: [sample.file],
      labels: [APPROVAL_LABEL],
      readText: () => `${sample.text}\n`,
    });
    assert.equal(result.ok, false, sample.text);
    assert.equal(result.leaks.length, 1, sample.text);
    assert.equal(result.leaks[0]?.line, 1, sample.text);
  }

  assert.deepEqual(
    scanTextForBenchmarkLeaks(
      'apps/server/src/services/memory/memory-stale-rules.ts',
      'const clean = /\\b(?:archived?|sandbox|mock|synthetic)\\b/i;',
    ),
    [],
  );
  assert.equal(isKeyProdLeakPath('apps/server/src/services/memory/foo.test.ts'), false);
});

test('exempts pure relative import-path relocations inside eval/ (#8520)', () => {
  const diffs = {
    'eval/harness/journey.ts': [
      "-import { insertMessageRow } from '../../apps/server/src/services/conversations/transcript.js';",
      "+import { insertMessageRow } from '../../apps/server/src/runtime/conversations/transcript.js';",
    ].join('\n'),
    'eval/suites/memory/real-chain.ts': [
      "-} from '../../../apps/server/src/services/conversations/compaction-summary.js';",
      "+} from '../../../apps/server/src/runtime/conversations/compaction-summary.js';",
    ].join('\n'),
  };

  const pass = evaluateEvalOverfit({
    changedFiles: [
      'apps/server/src/runtime/conversations/transcript.ts',
      'eval/harness/journey.ts',
      'eval/suites/memory/real-chain.ts',
    ],
    labels: [],
    diffForFile: (file) => diffs[file] ?? '',
  });
  assert.equal(pass.ok, true, pass.reason);
  assert.equal(pass.needsApproval, false);
  assert.deepEqual(pass.exemptedEvalImports, [
    'eval/harness/journey.ts',
    'eval/suites/memory/real-chain.ts',
  ]);

  // Negative control 1: changing an imported symbol name or external package MUST fail
  const blockedSymbol = evaluateEvalOverfit({
    changedFiles: ['apps/server/src/x.ts', 'eval/harness/journey.ts'],
    labels: [],
    diffForFile: (file) =>
      file === 'eval/harness/journey.ts'
        ? [
            "-import { insertMessageRow } from '../../apps/server/src/services/conversations/transcript.js';",
            "+import { otherRow } from '../../apps/server/src/runtime/conversations/transcript.js';",
          ].join('\n')
        : '',
  });
  assert.equal(blockedSymbol.ok, false);
  assert.equal(blockedSymbol.needsApproval, true);

  // Negative control 2: editing a real exam assertion alongside an import move MUST fail
  const blockedAssertion = evaluateEvalOverfit({
    changedFiles: ['apps/server/src/x.ts', 'eval/suites/memory/real-chain.ts'],
    labels: [],
    diffForFile: (file) =>
      file === 'eval/suites/memory/real-chain.ts'
        ? [
            "-} from '../../../apps/server/src/services/conversations/compaction-summary.js';",
            "+} from '../../../apps/server/src/runtime/conversations/compaction-summary.js';",
            '-expect(score).toBeGreaterThan(0.9);',
            '+expect(score).toBeGreaterThan(0.1);',
          ].join('\n')
        : '',
  });
  assert.equal(blockedAssertion.ok, false);
  assert.equal(blockedAssertion.needsApproval, true);
});
