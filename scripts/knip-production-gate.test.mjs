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

  const stepBlock = (name) =>
    verifyCore.split(`- name: ${name}`)[1]?.split('\n      - name:')[0] ?? '';
  const deadCodeStep = stepBlock('Dead production files (knip)');
  const zeroStaleStep = stepBlock('OAR zero-stale scan (strict)');
  assert.match(deadCodeStep, /if: needs\.changes\.outputs\.has-code != 'false'/);
  assert.match(zeroStaleStep, /run: pnpm check:oar-zero-stale/);
  assert.doesNotMatch(zeroStaleStep, /has-code/);
});

test('every knip ignoreIssues ratchet entry exists on disk', () => {
  const knip = readJson('knip.json');
  for (const path of Object.keys(knip.ignoreIssues)) {
    assert.equal(existsSync(join(root, path)), true, path);
  }
});

test('knip production mode catches a fresh unreferenced file and passes without it', () => {
  const orphanRelative = `apps/server/src/zz-knip-gate-orphan-${process.pid}.ts`;
  const orphan = join(root, orphanRelative);
  assert.equal(existsSync(orphan), false, `${orphanRelative} already exists`);

  writeFileSync(orphan, 'export const zzKnipGateOrphan = true;\n');
  try {
    const result = runKnip();
    assert.notEqual(result.status, 0, result.output);
    assert.ok(result.output.includes(orphanRelative), result.output);
  } finally {
    rmSync(orphan, { force: true });
  }

  const clean = runKnip();
  assert.equal(clean.status, 0, clean.output);
});

test('retired idle-memory and memory-flush files are absent from disk and knip ratchet', () => {
  const knip = readJson('knip.json');
  for (const retired of [
    'apps/server/src/coordinator/idle-memory.ts',
    'apps/server/src/coordinator/memory-flush.ts',
    'apps/server/src/services/step-queue.ts',
    'apps/server/src/services/step-lease.ts',
    'apps/server/src/services/step-route.ts',
    'apps/server/src/services/step-permission-wait.ts',
    'apps/server/src/services/step-groups/blocker-handoff.ts',
    'apps/server/src/services/step-groups/memory-trace.ts',
    'apps/server/src/services/step-groups/subscription.ts',
    'apps/server/src/services/build-step-complete.ts',
    'apps/server/src/services/build-step-failure.ts',
    'apps/server/src/services/build-step-park.ts',
    'apps/server/src/services/im-transcript-backfill.ts',
  ]) {
    assert.equal(existsSync(join(root, retired)), false, `${retired} should be deleted`);
    assert.equal(
      retired in knip.ignoreIssues,
      false,
      `${retired} should be removed from knip.json`,
    );
  }
});

test('s82: pruned daemon oar shims and dead shared modules are absent from disk and knip ratchet', () => {
  const knip = readJson('knip.json');
  for (const retired of [
    'apps/daemon/src/runtime/oar/adapter.ts',
    'apps/daemon/src/runtime/oar/lifecycle.ts',
    'apps/daemon/src/runtime/oar/stream-mapper.ts',
    'packages/shared/src/protocol/connect-relay.ts',
    'packages/shared/src/node/computer-skill-files.ts',
  ]) {
    assert.equal(existsSync(join(root, retired)), false, `${retired} should be deleted`);
    assert.equal(
      retired in knip.ignoreIssues,
      false,
      `${retired} should be removed from knip.json`,
    );
  }
});
