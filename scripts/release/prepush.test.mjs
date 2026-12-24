import assert from 'node:assert/strict';
import test from 'node:test';
import { hasCode, prepushPlan } from './prepush.mjs';

test('hasCode treats documentation-only paths as non-code', () => {
  assert.equal(hasCode(['docs/getting-started.md', 'README.md']), false);
  assert.equal(hasCode(['apps/server/src/app.ts']), true);
  assert.equal(hasCode(['docs/getting-started.md', 'scripts/release/prepush.mjs']), true);
});

test('an empty or unclassifiable diff is treated as product code', () => {
  assert.equal(hasCode([]), true);
});

test('the plan contains only real engineering checks', () => {
  const plan = prepushPlan(['apps/server/src/app.ts'], 'ci').map((step) => step.join(' '));
  for (const expected of [
    'node scripts/ops/security/secret-scan.mjs',
    'node scripts/gates/public-content-gate.mjs',
    'node scripts/gates/allowlist-commit-gate.mjs',
    'node scripts/gates/lessons-freeze-gate.mjs',
    'pnpm lint',
    'pnpm typecheck',
    'pnpm build',
    'node scripts/gates/import-cycle-gate.mjs',
    'node scripts/gates/type-escape-ratchet.mjs',
    'node scripts/gates/test-habits-ratchet.mjs',
    'node scripts/gates/retired-words-gate.mjs',
    'node scripts/gates/comment-source-gate.mjs',
    'node scripts/gates/file-lines-ratchet.mjs',
    'pnpm test:changed',
    'pnpm --filter @xiechimon/cairn db:check',
  ]) {
    assert.ok(plan.includes(expected), expected);
  }
  assert.equal(
    plan.some((step) => /plan-gate|doc-refs|feature-map|regression-inversion/.test(step)),
    false,
  );
});

test('documentation-only local changes skip expensive product checks', () => {
  const plan = prepushPlan(['docs/getting-started.md']).map((step) => step.join(' '));
  assert.deepEqual(plan, [
    'node scripts/ops/security/secret-scan.mjs',
    'node scripts/gates/public-content-gate.mjs',
    'node scripts/gates/allowlist-commit-gate.mjs',
    'node scripts/gates/lessons-freeze-gate.mjs',
    'pnpm lint',
  ]);
});
