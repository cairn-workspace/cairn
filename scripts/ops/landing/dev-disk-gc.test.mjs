import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_INCREMENTAL_MAX_AGE_MS,
  DEFAULT_KEEP_PER_CRATE,
  pruneCargoBuildDir,
  selectReclaimableWorktrees,
} from './dev-disk-gc.mjs';

function makeDirWithFile(dir, bytes, mtimeMs) {
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, 'artifact.bin');
  writeFileSync(filePath, Buffer.alloc(bytes, 1));
  const at = new Date(mtimeMs);
  utimesSync(filePath, at, at);
  utimesSync(dir, at, at);
}

test('pruneCargoBuildDir keeps newest keepPerCrate hashes per crate across direct and nested profiles and keeps CACHEDIR.TAG', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-gc-'));
  try {
    const base = Date.UTC(2026, 11, 24, 12, 0, 0);
    writeFileSync(join(root, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');

    const crateDir = join(root, 'debug', 'build', 'cairn-native');
    makeDirWithFile(join(crateDir, 'hash-old-1'), 1000, base - 30_000);
    makeDirWithFile(join(crateDir, 'hash-old-2'), 2000, base - 20_000);
    makeDirWithFile(join(crateDir, 'hash-mid'), 3000, base - 10_000);
    makeDirWithFile(join(crateDir, 'hash-new'), 4000, base - 1_000);

    const nestedCrate = join(root, 'x86_64-pc-windows-msvc', 'debug', 'build', 'nsh-core');
    makeDirWithFile(join(nestedCrate, 'win-old'), 500, base - 30_000);
    makeDirWithFile(join(nestedCrate, 'win-mid'), 600, base - 10_000);
    makeDirWithFile(join(nestedCrate, 'win-new'), 700, base - 1_000);

    assert.equal(DEFAULT_KEEP_PER_CRATE, 2);
    const result = pruneCargoBuildDir(root, { dryRun: false, nowMs: base });

    assert.equal(result.freedBytes, 3500);
    assert.equal(result.removedCount, 3);
    assert.equal(existsSync(join(root, 'CACHEDIR.TAG')), true);
    assert.equal(existsSync(join(crateDir, 'hash-old-1')), false);
    assert.equal(existsSync(join(crateDir, 'hash-old-2')), false);
    assert.equal(existsSync(join(crateDir, 'hash-mid')), true);
    assert.equal(existsSync(join(crateDir, 'hash-new')), true);
    assert.equal(existsSync(join(nestedCrate, 'win-old')), false);
    assert.equal(existsSync(join(nestedCrate, 'win-mid')), true);
    assert.equal(existsSync(join(nestedCrate, 'win-new')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pruneCargoBuildDir removes aged incremental entries and keeps fresh ones', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-gc-inc-'));
  try {
    const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const incDir = join(root, 'debug', 'incremental');
    makeDirWithFile(
      join(incDir, 'old-crate-a'),
      1200,
      nowMs - DEFAULT_INCREMENTAL_MAX_AGE_MS - 5000,
    );
    makeDirWithFile(join(incDir, 'fresh-crate-b'), 800, nowMs - 1000);

    const result = pruneCargoBuildDir(root, { dryRun: false, nowMs });

    assert.equal(result.freedBytes, 1200);
    assert.equal(result.removedCount, 1);
    assert.equal(existsSync(join(incDir, 'old-crate-a')), false);
    assert.equal(existsSync(join(incDir, 'fresh-crate-b')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pruneCargoBuildDir respects dryRun and skips symlinks without deleting external targets', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-gc-safe-'));
  const outside = mkdtempSync(join(tmpdir(), 'cairn-gc-ext-'));
  try {
    const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
    const extFile = join(outside, 'keep.txt');
    writeFileSync(extFile, 'do-not-delete');

    const crateDir = join(root, 'debug', 'build', 'demo');
    makeDirWithFile(join(crateDir, 'hash-1'), 100, nowMs - 50_000);
    makeDirWithFile(join(crateDir, 'hash-2'), 200, nowMs - 10_000);
    makeDirWithFile(join(crateDir, 'hash-3'), 300, nowMs - 1_000);
    symlinkSync(outside, join(crateDir, 'hash-symlink'));

    const dry = pruneCargoBuildDir(root, { dryRun: true, nowMs });
    assert.equal(dry.freedBytes, 100);
    assert.equal(dry.removedCount, 1);
    assert.equal(existsSync(join(crateDir, 'hash-1')), true);
    assert.equal(existsSync(extFile), true);

    const live = pruneCargoBuildDir(root, { dryRun: false, nowMs });
    assert.equal(live.freedBytes, 100);
    assert.equal(live.removedCount, 1);
    assert.equal(existsSync(join(crateDir, 'hash-1')), false);
    assert.equal(existsSync(extFile), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('pruneCargoBuildDir returns zero for missing dir and rejects relative traversal', () => {
  const missing = pruneCargoBuildDir('/nonexistent-cairn-gc-dir-xyz', { dryRun: false });
  assert.equal(missing.freedBytes, 0);
  assert.equal(missing.removedCount, 0);

  assert.throws(() => pruneCargoBuildDir('relative/../path'), /absolute/i);
});

test('selectReclaimableWorktrees selects only clean idle merged, closed, or ancestor worktrees', () => {
  const selected = selectReclaimableWorktrees([
    { name: 'merged-clean', dirty: 0, active: false, prState: 'MERGED', isAncestor: false },
    { name: 'closed-clean', dirty: 0, active: false, prState: 'CLOSED', isAncestor: false },
    { name: 'ancestor-clean', dirty: 0, active: false, prState: null, isAncestor: true },
    { name: 'open-pr', dirty: 0, active: false, prState: 'OPEN', isAncestor: false },
    { name: 'dirty-merged', dirty: 2, active: false, prState: 'MERGED', isAncestor: true },
    { name: 'active-merged', dirty: 0, active: true, prState: 'MERGED', isAncestor: true },
    { name: 'no-pr-unmerged', dirty: 0, active: false, prState: null, isAncestor: false },
  ]);

  assert.deepEqual(
    selected.reclaimable.map((w) => w.name),
    ['merged-clean', 'closed-clean', 'ancestor-clean'],
  );
  assert.deepEqual(
    selected.kept.map((w) => [w.name, w.reason]),
    [
      ['open-pr', 'open-pr'],
      ['dirty-merged', 'dirty'],
      ['active-merged', 'active-process'],
      ['no-pr-unmerged', 'unmerged-no-pr'],
    ],
  );
});
