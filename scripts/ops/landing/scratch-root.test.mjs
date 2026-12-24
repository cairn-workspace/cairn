import assert from 'node:assert/strict';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';
import { isInside, reapScratch, scratchRoot } from './scratch-root.mjs';

function rootDir() {
  return makeTestTempDir('cairn-scratch-test-');
}

function oldDir(root, name) {
  const dir = join(root, name);
  mkdirSync(join(dir, 'keep-open'), { recursive: true });
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  utimesSync(join(dir, 'keep-open'), old, old);
  utimesSync(dir, old, old);
  return dir;
}

test('agent scratch has one root under the home directory', () => {
  assert.match(scratchRoot(), /\.cairn-scratch$/);
});

test('a path counts as in use when a process works inside it', () => {
  const root = rootDir();
  try {
    assert.equal(isInside(join(root, 'a'), join(root, 'a', 'src')), true);
    assert.equal(isInside(join(root, 'a'), join(root, 'ab')), false);
    const entry = oldDir(root, 'lane-a');
    const other = oldDir(root, 'lane-b');
    const removed = reapScratch({
      root,
      maxAgeMs: 60 * 60 * 1000,
      cwds: [join(entry, 'src')],
    });
    assert.deepEqual(removed, [other]);
  } finally {
    releaseTestTempDir(root);
  }
});

test('reaping keeps fresh entries, removes old idle ones, and a dry run removes nothing', () => {
  const root = rootDir();
  try {
    const fresh = join(root, 'mt-preview');
    mkdirSync(fresh);
    writeFileSync(join(fresh, 'file'), 'x');
    const service = oldDir(root, 'mt');
    assert.equal(existsSync(service), true);
    const old = oldDir(root, 'claim-verify');

    const dry = reapScratch({ root, maxAgeMs: 60 * 60 * 1000, cwds: [], dryRun: true });
    assert.deepEqual(dry, [old]);
    assert.equal(existsSync(old), true, 'a dry run must not delete anything');

    const removed = reapScratch({ root, maxAgeMs: 60 * 60 * 1000, cwds: [] });
    assert.deepEqual(removed, [old]);
    assert.equal(existsSync(old), false);
    assert.equal(existsSync(fresh), true);
    assert.equal(existsSync(join(root, 'mt')), true, 'the mini-test service root is never reaped');
  } finally {
    releaseTestTempDir(root);
  }
});
