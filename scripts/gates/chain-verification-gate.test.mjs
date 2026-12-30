import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  evaluateChainVerification,
  loadChainMatrix,
  matchChangedChains,
  parseCoreEvalEvidence,
} from './chain-verification-gate.mjs';

const MATRIX_PATH = resolve(import.meta.dirname, 'chain-verification-matrix.json');

function validBlock(overrides = {}) {
  const payload = {
    suite: 'coordinator',
    model: 'doubao/person-deepseek-v4-1-flash-261017',
    caseIds: ['coord-new-case-1'],
    before: { head: 'origin/main', repeats: 3, pass: 1, total: 3, incomplete: 0 },
    after: { head: 'HEAD', repeats: 3, pass: 3, total: 3, incomplete: 0 },
    ...overrides,
  };
  return `[core-eval-3x3]\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}

test('matrix defines all 8 required chains with valid paths and hints', () => {
  const raw = JSON.parse(readFileSync(MATRIX_PATH, 'utf8'));
  const matrix = loadChainMatrix(MATRIX_PATH);
  assert.equal(raw.schemaVersion, 1);
  assert.deepEqual(
    matrix.chains.map((c) => c.id),
    [
      'core-agent-chain',
      'account-pool-routing',
      'daemon-oar-runtime',
      'state-machines',
      'db-schema-migrations',
      'native-nsh-ui',
      'security-auth-secrets',
      'release-packaging-ci',
    ],
  );
  for (const chain of matrix.chains) {
    assert.ok(Array.isArray(chain.paths) && chain.paths.length > 0, chain.id);
    assert.ok(typeof chain.commandHint === 'string' && chain.commandHint.length > 0, chain.id);
  }
});

test('all 8 chains match expected positive paths and ignore unrelated or test-only paths', () => {
  const matrix = loadChainMatrix(MATRIX_PATH);
  const samples = [
    ['apps/server/src/prompts/chief.ts', 'core-agent-chain'],
    ['packages/shared/src/prompts/system.ts', 'core-agent-chain'],
    ['apps/server/src/services/coordinator/supervisor.ts', 'core-agent-chain'],
    ['apps/server/src/memory/retrieval.ts', 'core-agent-chain'],
    ['apps/server/src/services/oar/worker-dispatch.ts', 'core-agent-chain'],
    ['packages/shared/src/coordination/protocol.ts', 'core-agent-chain'],
    ['packages/oar-runtime/src/mcp/mcp-bridge.ts', 'core-agent-chain'],
    ['apps/server/src/machines/account-pool-routing.ts', 'account-pool-routing'],
    ['apps/server/src/services/coordinator/coordinator-account.ts', 'account-pool-routing'],
    ['apps/server/src/services/coordinator/coordinator-account-switch.ts', 'account-pool-routing'],
    ['apps/server/src/services/oar/worker-dispatch-runner-selection.ts', 'account-pool-routing'],
    ['packages/shared/src/models/account-quota-scope.ts', 'account-pool-routing'],
    ['apps/daemon/src/runner.ts', 'daemon-oar-runtime'],
    ['packages/oar-runtime/src/session.ts', 'daemon-oar-runtime'],
    ['apps/server/src/services/oar/session-compaction.ts', 'daemon-oar-runtime'],
    ['apps/server/src/services/oar/session-compaction.ts', 'core-agent-chain'],
    ['apps/server/src/services/tasks/phase.ts', 'state-machines'],
    ['docs/tla/runtime/MergeSettle.tla', 'state-machines'],
    ['apps/server/src/db/schema/todos.ts', 'db-schema-migrations'],
    ['apps/server/drizzle/0099_add_col.sql', 'db-schema-migrations'],
    ['apps/nsh/src/components/AppShell.tsx', 'native-nsh-ui'],
    ['apps/nsh/native/src/main.rs', 'native-nsh-ui'],
    ['apps/server/src/lib/secret-box.ts', 'security-auth-secrets'],
    ['apps/server/src/routes/remote-pair.ts', 'security-auth-secrets'],
    ['scripts/ops/landing/land.mjs', 'release-packaging-ci'],
    ['.github/workflows/ci.yml', 'release-packaging-ci'],
  ];
  for (const [filePath, expectedChain] of samples) {
    const matched = matchChangedChains([filePath], matrix).map((m) => m.chain.id);
    assert.ok(matched.includes(expectedChain), `${filePath} -> ${matched.join(',')}`);
  }
  assert.deepEqual(
    matchChangedChains(['README.md', 'apps/server/src/prompts/chief.test.ts'], matrix),
    [],
  );
});

test('Chain 1 negative controls: missing block, repeats < 3, bad model, no uplift, incomplete > 0, no eval case', () => {
  const matrix = loadChainMatrix(MATRIX_PATH);
  const missing = evaluateChainVerification({
    changedFiles: ['apps/server/src/prompts/chief.ts'],
    prBody: 'Updated prompt.',
    matrix,
  });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /\[core-eval-3x3\]/);
  assert.match(missing.reason, /pnpm cairn eval run/);

  for (const repeats of [1, 2]) {
    const lowRep = evaluateChainVerification({
      changedFiles: ['apps/server/src/memory/store.ts', 'eval/cases/m.json'],
      prBody: validBlock({
        before: { head: 'origin/main', repeats, pass: 0, total: repeats, incomplete: 0 },
        after: { head: 'HEAD', repeats, pass: repeats, total: repeats, incomplete: 0 },
      }),
      matrix,
    });
    assert.equal(lowRep.ok, false);
    assert.match(lowRep.reason, /repeats >= 3/);
  }

  for (const model of [
    'mock-model',
    'synthetic/echo',
    'claude-sonnet-4-5',
    'gpt-4o',
    'gpt-5-mini',
    'codebuddy/hy4.1-flash-paid',
    'codebuddy/hy4flash',
    'codebuddy/hy4flash-free-paid',
    'opencode/pro-model',
  ]) {
    const badModel = evaluateChainVerification({
      changedFiles: ['apps/server/src/services/coordinator/loop.ts', 'eval/cases/c.json'],
      prBody: validBlock({ model }),
      matrix,
    });
    assert.equal(badModel.ok, false);
    assert.match(badModel.reason, /model/i);
  }

  const noUplift = evaluateChainVerification({
    changedFiles: ['apps/server/src/services/oar/worker-dispatch.ts', 'eval/cases/d.json'],
    prBody: validBlock({
      before: { head: 'origin/main', repeats: 3, pass: 2, total: 3, incomplete: 0 },
      after: { head: 'HEAD', repeats: 3, pass: 2, total: 3, incomplete: 0 },
    }),
    matrix,
  });
  assert.equal(noUplift.ok, false);
  assert.match(noUplift.reason, /uplift|after\.pass > before\.pass/i);

  const inc = evaluateChainVerification({
    changedFiles: ['apps/server/src/prompts/chief.ts', 'eval/cases/c1.json'],
    prBody: validBlock({ after: { head: 'HEAD', repeats: 3, pass: 3, total: 3, incomplete: 1 } }),
    matrix,
  });
  assert.equal(inc.ok, false);
  assert.match(inc.reason, /incomplete/);

  const noCase = evaluateChainVerification({
    changedFiles: ['apps/server/src/prompts/chief.ts'],
    prBody: validBlock(),
    matrix,
  });
  assert.equal(noCase.ok, false);
  assert.match(noCase.reason, /eval-covered-by|eval\//);
});

test('Chain 1 positive controls, draft/merge_group skip, non-core pass, and parser', () => {
  const matrix = loadChainMatrix(MATRIX_PATH);
  for (const model of [
    'doubao/person-deepseek-v4-1-flash-261017',
    'codebuddy/hy4flash-free',
    'opencode/iceman-free',
  ]) {
    const uplift = evaluateChainVerification({
      changedFiles: ['apps/server/src/prompts/chief.ts', 'eval/cases/coord-new.json'],
      prBody: validBlock({ model }),
      matrix,
    });
    assert.equal(uplift.ok, true, `${model}: ${uplift.reason}`);
  }

  const refactor = evaluateChainVerification({
    changedFiles: ['apps/server/src/services/coordinator/helper.ts'],
    prBody: `${validBlock({
      before: { head: 'origin/main', repeats: 3, pass: 3, total: 3, incomplete: 0 },
      after: { head: 'HEAD', repeats: 3, pass: 3, total: 3, incomplete: 0 },
    })}\n[eval-covered-by: coord-existing-1]\n[refactor-non-regression: internal helper refactor]`,
    matrix,
  });
  assert.equal(refactor.ok, true, refactor.reason);

  assert.equal(
    evaluateChainVerification({
      changedFiles: ['apps/server/src/prompts/chief.ts'],
      isDraft: true,
      matrix,
    }).skipped,
    true,
  );
  assert.equal(
    evaluateChainVerification({
      changedFiles: ['apps/server/src/prompts/chief.ts'],
      eventName: 'merge_group',
      matrix,
    }).skipped,
    true,
  );

  const ui = evaluateChainVerification({
    changedFiles: ['apps/nsh/src/components/Sidebar.tsx'],
    prBody: 'UI change',
    matrix,
  });
  assert.equal(ui.ok, true);
  assert.deepEqual(
    ui.matchedChains.map((m) => m.chain.id),
    ['native-nsh-ui'],
  );

  const parsed = parseCoreEvalEvidence([validBlock()]);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.suite, 'coordinator');
});

test('deterministic account-selection and runner-selection files route only to account-pool-routing without core-eval-3x3', () => {
  const matrix = loadChainMatrix(MATRIX_PATH);
  for (const filePath of [
    'apps/server/src/services/coordinator/coordinator-account.ts',
    'apps/server/src/services/coordinator/coordinator-account-switch.ts',
    'apps/server/src/services/oar/worker-dispatch-runner-selection.ts',
  ]) {
    const matched = matchChangedChains([filePath], matrix).map((m) => m.chain.id);
    assert.deepEqual(matched, ['account-pool-routing'], `${filePath} -> ${matched.join(',')}`);
    const evaluated = evaluateChainVerification({
      changedFiles: [filePath],
      prBody: 'Deterministic routing/admission fix.',
      matrix,
    });
    assert.equal(evaluated.ok, true, `${filePath}: ${evaluated.reason}`);
  }
  for (const coreFile of [
    'apps/server/src/services/coordinator/supervisor.ts',
    'apps/server/src/services/oar/worker-dispatch.ts',
  ]) {
    const evaluated = evaluateChainVerification({
      changedFiles: [coreFile],
      prBody: 'Core agent behavior change.',
      matrix,
    });
    assert.equal(evaluated.ok, false, `${coreFile} must still require core-eval-3x3`);
    assert.match(evaluated.reason, /\[core-eval-3x3\]/);
  }
});
