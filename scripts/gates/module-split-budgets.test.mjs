import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MODULE_SPLIT_BUDGETS, runModuleSplitBudgets } from './module-split-budgets.mjs';

test('repo split modules all satisfy their line and file budgets', () => {
  const res = runModuleSplitBudgets();
  assert.equal(res.ok, true, res.failures.join('\n'));
  assert.equal(res.checked, MODULE_SPLIT_BUDGETS.length);
});

test('runModuleSplitBudgets flags facade line overflow and missing submodules', () => {
  const root = mkdtempSync(join(tmpdir(), 'split-budget-'));
  try {
    mkdirSync(join(root, 'src/sub'), { recursive: true });
    writeFileSync(join(root, 'src/facade.ts'), 'a\nb\nc\nd\n');
    writeFileSync(join(root, 'src/sub/one.ts'), 'x\n');
    const res = runModuleSplitBudgets({
      rootDir: root,
      budgets: [
        {
          name: 'demo',
          facade: 'src/facade.ts',
          facadeMaxLines: 2,
          subDir: 'src/sub',
          subModules: ['one.ts', 'two.ts'],
          subMinLines: 2,
        },
      ],
    });
    assert.equal(res.ok, false);
    assert.equal(res.failures.length, 3);
    assert.match(res.failures[0], /facade src\/facade\.ts has 4 lines/);
    assert.match(res.failures[1], /submodule src\/sub\/one\.ts has 1 lines/);
    assert.match(res.failures[2], /missing submodule src\/sub\/two\.ts/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
