import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  evaluateRedOnParentEvidence,
  findNoRedReproReason,
  hasRedOnParentEvidence,
  isFixPullRequestTitle,
  isProductionCodePath,
  runRedOnParentEvidenceGate,
} from './red-on-parent-evidence-gate.mjs';

function git(cwd, args) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'red-on-parent-gate-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@cairn.local']);
  git(dir, ['config', 'user.name', 'Cairn Test']);
  mkdirSync(join(dir, 'apps/server/src/routes'), { recursive: true });
  writeFileSync(join(dir, 'apps/server/src/routes/quota.ts'), 'export const ok = false;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base']);
  return dir;
}

test('isFixPullRequestTitle and isProductionCodePath classify fix PRs and prod files accurately', () => {
  assert.equal(isFixPullRequestTitle('fix(server): handle timeout on refresh'), true);
  assert.equal(isFixPullRequestTitle('fix(nsh)!: prevent crash on empty state'), true);
  assert.equal(isFixPullRequestTitle('fix: guard null account'), true);
  assert.equal(isFixPullRequestTitle('feat(nsh): add quota refresh'), false);
  assert.equal(isFixPullRequestTitle('chore(gates): add CI gate'), false);

  assert.equal(isProductionCodePath('apps/server/src/routes/quota.ts'), true);
  assert.equal(isProductionCodePath('packages/shared/src/quota.ts'), true);
  assert.equal(isProductionCodePath('apps/nsh/src/components/ModelsSection.tsx'), true);
  assert.equal(isProductionCodePath('apps/server/src/routes/quota.test.ts'), false);
  assert.equal(isProductionCodePath('apps/server/test/quota.test.ts'), false);
  assert.equal(isProductionCodePath('docs/ops/verification-3-layer.md'), false);
});

test('negative control: fails with doc pointer and remediation when fix() touches prod code without red-on-parent evidence', () => {
  const res = evaluateRedOnParentEvidence({
    prTitle: 'fix(server): prevent duplicate account switch',
    changedFiles: ['apps/server/src/routes/quota.ts'],
    prBody: 'Fixed the bug and ran unit tests on head.',
  });
  assert.equal(res.ok, false);
  assert.match(res.reason, /docs\/ops\/verification-3-layer\.md/);
  assert.match(res.reason, /node scripts\/testing\/red-on-parent\.mjs -- /);
  assert.match(res.reason, /\[no-red-repro:/);
});

test('passes when red-on-parent.mjs output or failing-on-origin/main reproduction is documented', () => {
  assert.equal(
    hasRedOnParentEvidence(['Verified with node scripts/testing/red-on-parent.mjs -- pnpm test']),
    true,
  );
  assert.equal(
    hasRedOnParentEvidence(['New regression test failed on origin/main with AssertionError']),
    true,
  );
  assert.equal(hasRedOnParentEvidence(['All unit tests pass locally.']), false);

  const withScript = evaluateRedOnParentEvidence({
    prTitle: 'fix(nsh): keep inline error visible',
    changedFiles: ['apps/nsh/src/components/ModelsSection.tsx'],
    prBody:
      'Ran `node scripts/testing/red-on-parent.mjs -- nsh test`: red on parent, green on head.',
  });
  assert.equal(withScript.ok, true);

  const withComment = evaluateRedOnParentEvidence({
    prTitle: 'fix(server): retry transient 503',
    changedFiles: ['apps/server/src/routes/quota.ts'],
    prBody: 'Summary of fix',
    prComments: ['Reproduction: test failed on origin/main before the patch.'],
  });
  assert.equal(withComment.ok, true);
});

test('passes when [no-red-repro: <reason>] is provided or when PR is non-fix or test-only', () => {
  assert.equal(
    findNoRedReproReason(['[no-red-repro: packaging manifest only]']),
    'packaging manifest only',
  );
  assert.equal(findNoRedReproReason(['[no-red-repro:   ]']), null);

  assert.equal(
    evaluateRedOnParentEvidence({
      prTitle: 'fix(build): repair packaging entry',
      changedFiles: ['apps/server/src/index.ts'],
      prBody: '[no-red-repro: packaging build fix only]',
    }).ok,
    true,
  );
  assert.equal(
    evaluateRedOnParentEvidence({
      prTitle: 'feat(server): add new endpoint',
      changedFiles: ['apps/server/src/routes/quota.ts'],
      prBody: 'New feature',
    }).ok,
    true,
  );
  assert.equal(
    evaluateRedOnParentEvidence({
      prTitle: 'fix(test): stabilize flaky assertion',
      changedFiles: ['apps/server/src/routes/quota.test.ts'],
      prBody: 'Test only',
    }).ok,
    true,
  );
});

test('end-to-end git repo run fails without evidence and passes with red-on-parent proof or opt-out', () => {
  const dir = makeTempRepo();
  try {
    writeFileSync(join(dir, 'apps/server/src/routes/quota.ts'), 'export const ok = true;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'fix quota']);

    const errors = [];
    const failRun = runRedOnParentEvidenceGate({
      rootDir: dir,
      baseRef: 'HEAD~1',
      prTitle: 'fix(server): return ok=true',
      prBody: 'Changed false to true.',
      log: () => {},
      error: (msg) => errors.push(msg),
    });
    assert.equal(failRun.code, 1);
    assert.match(errors.join('\n'), /docs\/ops\/verification-3-layer\.md/);

    const passRun = runRedOnParentEvidenceGate({
      rootDir: dir,
      baseRef: 'HEAD~1',
      prTitle: 'fix(server): return ok=true',
      prBody: 'Confirmed red on origin/main via red-on-parent.mjs before applying fix.',
      log: () => {},
      error: () => {},
    });
    assert.equal(passRun.code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
