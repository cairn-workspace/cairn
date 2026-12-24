import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

test('apps/nsh/src/lib/machine-handoff.ts delegates terminal phase checks to packages/shared/src/phase', () => {
  const src = readFileSync(join(ROOT, 'apps/nsh/src/lib/machine-handoff.ts'), 'utf8');
  assert.ok(
    src.includes('packages/shared/src/phase'),
    'expected machine-handoff.ts to import terminal phase helper from packages/shared/src/phase',
  );
});

test('apps/nsh/src/lib/worktrees.ts delegates branchPrefixProblem validation to packages/shared/src/git-settings', () => {
  const src = readFileSync(join(ROOT, 'apps/nsh/src/lib/worktrees.ts'), 'utf8');
  assert.ok(
    src.includes('packages/shared/src/git-settings'),
    'expected worktrees.ts to import branchPrefixProblem from packages/shared/src/git-settings',
  );
});

test('apps/nsh/src/lib/mcp-directory.ts imports FLAGSHIP_APP_ORDER and INLINE_DIRECTORY_CATEGORIES from packages/shared', () => {
  const src = readFileSync(join(ROOT, 'apps/nsh/src/lib/mcp-directory.ts'), 'utf8');
  assert.ok(
    src.includes('packages/shared/src/records/connector-directory'),
    'expected mcp-directory.ts to import directory constants from packages/shared/src/records/connector-directory',
  );
  assert.equal(
    /const FLAGSHIP_ORDER\s*=/.test(src),
    false,
    'expected mcp-directory.ts not to hand-mirror FLAGSHIP_ORDER',
  );
});

test('apps/nsh/src/api/types.ts imports PendingMachineEnrollment, ComputerRecord, and MachineAccountEntry from packages/shared', () => {
  const src = readFileSync(join(ROOT, 'apps/nsh/src/api/types.ts'), 'utf8');
  assert.ok(src.includes('packages/shared/src/protocol/machine-wire'));
  assert.ok(src.includes('packages/shared/src/protocol/computer'));
  assert.ok(src.includes('MachineAccountEntry'));
  assert.equal(/^export interface PendingMachineEnrollment\b/m.test(src), false);
});

test('scripts/ops/quality/hygiene-ratchet.mjs includes apps/nsh/src and does not skip components/', () => {
  const src = readFileSync(join(ROOT, 'scripts/ops/quality/hygiene-ratchet.mjs'), 'utf8');
  assert.ok(src.includes("'apps/nsh/src'"), 'expected SCAN_ROOTS to include apps/nsh/src');
  assert.equal(
    src.includes("'components'"),
    false,
    'expected walkSourceFiles not to skip components/ directories',
  );
});
