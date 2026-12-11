import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '..');

function readJson(path) {
  return JSON.parse(readFileSync(join(root, path), 'utf8'));
}

function runKnip() {
  const env = { ...process.env };
  delete env.CAIRN_HEAVY_GATE_BYPASS;
  const options = {
    cwd: root,
    encoding: 'utf8',
    env,
    maxBuffer: 10 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
  };
  try {
    const stdout = execFileSync(
      'pnpm',
      ['exec', 'knip', '--production', '--include', 'files'],
      options,
    );
    return { status: 0, output: stdout };
  } catch (error) {
    return {
      status: error.status ?? 1,
      output: `${error.stdout ?? ''}${error.stderr ?? ''}`,
    };
  }
}

test('production dead-code and zero-stale gates are wired into scripts and verify-core', () => {
  // Production export ratcheting is out of scope for this slice.
  const packageJson = readJson('package.json');
  assert.match(packageJson.scripts['check:dead-code'], /(?:^|\s)--production(?:\s|$)/);

  const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
  const verifyCore = ci.split('  verify-core:')[1]?.split('\n  ops-tests:')[0] ?? '';
  assert.match(verifyCore, /pnpm check:dead-code/);
  assert.match(verifyCore, /pnpm check:oar-zero-stale/);
});

test('every knip ignoreIssues ratchet entry exists on disk', () => {
  const knip = readJson('knip.json');
  for (const path of Object.keys(knip.ignoreIssues)) {
    assert.equal(existsSync(join(root, path)), true, path);
  }
});

test('knip production mode catches a fresh unreferenced file and passes without it', () => {
  const orphanRelative = 'apps/server/src/zz-knip-gate-orphan.ts';
  const orphan = join(root, orphanRelative);
  assert.equal(existsSync(orphan), false, `${orphanRelative} already exists`);

  writeFileSync(orphan, 'export const zzKnipGateOrphan = true;\n');
  try {
    const result = runKnip();
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, /zz-knip-gate-orphan\.ts/);
  } finally {
    rmSync(orphan, { force: true });
  }

  const clean = runKnip();
  assert.equal(clean.status, 0, clean.output);
});
