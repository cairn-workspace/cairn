import assert from 'node:assert/strict';
import test from 'node:test';
import { hasCode, needsNativeGate, prepushPlan } from './prepush.mjs';

test('hasCode treats documentation-only paths as non-code', () => {
  assert.equal(hasCode(['docs/getting-started.md', 'README.md']), false);
  assert.equal(hasCode(['apps/server/src/app.ts']), true);
  assert.equal(hasCode(['docs/getting-started.md', 'scripts/prepush.mjs']), true);
});

test('an empty or unclassifiable diff is treated as product code', () => {
  assert.equal(hasCode([]), true);
});

test('the plan contains only real engineering checks', () => {
  const plan = prepushPlan(['apps/server/src/app.ts'], 'ci').map((step) => step.join(' '));
  for (const expected of [
    'node scripts/ops/secret-scan.mjs',
    'node scripts/public-content-gate.mjs',
    'node scripts/allowlist-commit-gate.mjs',
    'node scripts/lessons-freeze-gate.mjs',
    'pnpm lint',
    'pnpm typecheck',
    'pnpm build',
    'node scripts/import-cycle-gate.mjs',
    'node scripts/type-escape-ratchet.mjs',
    'node scripts/comment-source-gate.mjs',
    'node scripts/file-lines-ratchet.mjs',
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
    'node scripts/ops/secret-scan.mjs',
    'node scripts/public-content-gate.mjs',
    'node scripts/allowlist-commit-gate.mjs',
    'node scripts/lessons-freeze-gate.mjs',
    'pnpm lint',
  ]);
});

test('changes to the native app or the web perf fixtures run the native gate on the mini', () => {
  const gate = 'scripts/ops/mini-run.sh -- bash apps/native/gate/run.sh';
  assert.equal(needsNativeGate(['apps/native/src/App.tsx']), true);
  assert.equal(needsNativeGate(['apps/web/perf/fixtures/long-reply.json']), true);
  assert.equal(needsNativeGate(['apps/web/src/app.tsx']), false);
  assert.ok(
    prepushPlan(['apps/native/src/App.tsx'])
      .map((step) => step.join(' '))
      .includes(gate),
  );
  assert.equal(
    prepushPlan(['apps/native/src/App.tsx'], 'ci')
      .map((step) => step.join(' '))
      .includes(gate),
    false,
  );
  assert.equal(
    prepushPlan(['apps/server/src/app.ts'])
      .map((step) => step.join(' '))
      .includes(gate),
    false,
  );
});
