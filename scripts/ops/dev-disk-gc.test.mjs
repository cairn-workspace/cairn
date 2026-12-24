import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  classifyReclaimableWorktrees,
  formatPostLandDiskHint,
  pruneCargoBuildDir,
} from './dev-disk-gc.mjs';

function writeDatedFile(dir, name, sizeBytes, mtimeMs) {
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, name);
  writeFileSync(filePath, Buffer.alloc(sizeBytes, 97));
  const atime = new Date(mtimeMs);
  utimesSync(filePath, atime, atime);
  utimesSync(dir, atime, atime);
}

test('pruneCargoBuildDir keeps newest N hashes per crate and removes stale hashes and aged incremental dirs', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-disk-gc-'));
  try {
    const nowMs = Date.parse('2026-12-24T20:00:00Z');
    const dayMs = 24 * 60 * 60 * 1000;

    writeDatedFile(join(root, 'debug', 'build', 'macos-host', 'hash-old-1'), 'out.bin', 2048, nowMs - 5 * dayMs);
    writeDatedFile(join(root, 'debug', 'build', 'macos-host', 'hash-old-2'), 'out.bin', 2048, nowMs - 4 * dayMs);
    writeDatedFile(join(root, 'debug', 'build', 'macos-host', 'hash-mid'), 'out.bin', 1024, nowMs - 2 * dayMs);
    writeDatedFile(join(root, 'debug', 'build', 'macos-host', 'hash-new'), 'out.bin', 1024, nowMs - 1 * dayMs);

    writeDatedFile(join(root, 'debug', 'build', 'other-crate', 'only-one'), 'out.bin', 512, nowMs - 6 * dayMs);

    writeDatedFile(join(root, 'debug', 'incremental', 'stale-inc'), 'dep.bin', 4096, nowMs - 5 * dayMs);
    writeDatedFile(join(root, 'debug', 'incremental', 'fresh-inc'), 'dep.bin', 4096, nowMs - 1 * dayMs);

    const dry = pruneCargoBuildDir({
      buildDir: root,
      keepPerCrate: 2,
      incrementalMaxAgeMs: 3 * dayMs,
      dryRun: true,
      nowMs,
    });
    assert.equal(dry.removedBuildHashes.length, 2);
    assert.equal(dry.keptBuildHashes.length, 3);
    assert.equal(dry.removedIncrementalDirs.length, 1);
    assert.equal(dry.keptIncrementalDirs.length, 1);
    assert.equal(dry.reclaimedBytes, 8192);
    assert.equal(existsSync(join(root, 'debug', 'build', 'macos-host', 'hash-old-1')), true);

    const applied = pruneCargoBuildDir({
      buildDir: root,
      keepPerCrate: 2,
      incrementalMaxAgeMs: 3 * dayMs,
      dryRun: false,
      nowMs,
    });
    assert.equal(applied.removedBuildHashes.length, 2);
    assert.equal(applied.removedIncrementalDirs.length, 1);
    assert.equal(applied.reclaimedBytes, 8192);
    assert.equal(existsSync(join(root, 'debug', 'build', 'macos-host', 'hash-old-1')), false);
    assert.equal(existsSync(join(root, 'debug', 'build', 'macos-host', 'hash-old-2')), false);
    assert.equal(existsSync(join(root, 'debug', 'build', 'macos-host', 'hash-mid')), true);
    assert.equal(existsSync(join(root, 'debug', 'build', 'macos-host', 'hash-new')), true);
    assert.equal(existsSync(join(root, 'debug', 'build', 'other-crate', 'only-one')), true);
    assert.equal(existsSync(join(root, 'debug', 'incremental', 'stale-inc')), false);
    assert.equal(existsSync(join(root, 'debug', 'incremental', 'fresh-inc')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pruneCargoBuildDir handles missing buildDir safely without throwing', () => {
  const missing = join(tmpdir(), 'cairn-disk-gc-does-not-exist-999999');
  const result = pruneCargoBuildDir({ buildDir: missing });
  assert.equal(result.exists, false);
  assert.equal(result.reclaimedBytes, 0);
  assert.deepEqual(result.removedBuildHashes, []);
  assert.deepEqual(result.removedIncrementalDirs, []);
});

test('classifyReclaimableWorktrees selects only clean merged or closed linked worktrees', () => {
  const { reclaimable, skipped } = classifyReclaimableWorktrees([
    { path: '/repo', branch: 'main', isMain: true, dirty: false, mergedIntoMain: true },
    { path: '/wt/cur', branch: 'feat/cur', isCurrent: true, dirty: false, prState: 'MERGED' },
    { path: '/wt/dirty', branch: 'feat/dirty', dirty: true, prState: 'MERGED' },
    { path: '/wt/open', branch: 'feat/open', dirty: false, prState: 'OPEN' },
    { path: '/wt/merged-pr', branch: 'feat/merged', dirty: false, prState: 'MERGED' },
    { path: '/wt/closed-pr', branch: 'feat/closed', dirty: false, prState: 'CLOSED' },
    { path: '/wt/merged-git', branch: 'feat/git', dirty: false, mergedIntoMain: true },
  ]);

  assert.deepEqual(
    reclaimable.map((item) => [item.path, item.reason]),
    [
      ['/wt/merged-pr', 'pr-merged'],
      ['/wt/closed-pr', 'pr-closed'],
      ['/wt/merged-git', 'merged-into-main'],
    ],
  );
  assert.deepEqual(
    skipped.map((item) => [item.path, item.reason]),
    [
      ['/repo', 'main-worktree'],
      ['/wt/cur', 'current-worktree'],
      ['/wt/dirty', 'dirty-worktree'],
      ['/wt/open', 'pr-open'],
    ],
  );
});

test('formatPostLandDiskHint reports reclaimed cargo bytes and linked worktree reclaim command', () => {
  const lines = formatPostLandDiskHint({
    cargoResult: {
      exists: true,
      removedBuildHashes: ['/a', '/b'],
      removedIncrementalDirs: ['/c'],
      reclaimedBytes: 50 * 1024 * 1024,
    },
    currentWorktreePath: '/Users/dev/Code/cairn-worktrees/lane-1',
    mainWorktreePath: '/Users/dev/Code/cairn',
  });
  assert.equal(lines.length, 2);
  assert.match(lines[0], /reclaimed 50\.0 MB/i);
  assert.match(lines[1], /git worktree remove/);
  assert.match(lines[1], /lane-1/);
});
