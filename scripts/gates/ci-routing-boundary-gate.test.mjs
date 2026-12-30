import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { checkCiRoutingBoundary } from './ci-routing-boundary-gate.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');

test('checkCiRoutingBoundary passes on the current repository', () => {
  const res = checkCiRoutingBoundary(REPO_ROOT);
  assert.equal(res.ok, true, res.violations.join('\n'));
});

test('checkCiRoutingBoundary fails when ci.yml reintroduces inline classification or hardcodes shards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-routing-gate-'));
  try {
    mkdirSync(join(dir, '.github/workflows'), { recursive: true });
    mkdirSync(join(dir, 'scripts/ops/ci'), { recursive: true });
    const realCi = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    const brokenCi = realCi
      .replace('node scripts/ops/ci/classify-changes.mjs', 'echo "inline"\nops_tests=false')
      .replace('fromJSON(needs.changes.outputs.vitest-shards)', '[1, 2, 3, 4, 5, 6]');
    writeFileSync(join(dir, '.github/workflows/ci.yml'), brokenCi);
    writeFileSync(
      join(dir, 'scripts/ops/ci/classify-changes.mjs'),
      readFileSync(join(REPO_ROOT, 'scripts/ops/ci/classify-changes.mjs'), 'utf8'),
    );
    const res = checkCiRoutingBoundary(dir);
    assert.equal(res.ok, false);
    assert.match(res.violations.join('\n'), /classify-changes\.mjs/);
    assert.match(res.violations.join('\n'), /vitest-shards/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
