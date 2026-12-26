import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  discoverNshTestFiles,
  parseShardSpec,
  partitionByTiming,
  pruneOtherShards,
} from './nsh-test-shard.mjs';

test('parseShardSpec parses valid shard/total pairs and rejects invalid input', () => {
  assert.deepEqual(parseShardSpec('2/4'), { index: 2, total: 4 });
  assert.throws(() => parseShardSpec('0/4'), /invalid shard/i);
  assert.throws(() => parseShardSpec('5/4'), /invalid shard/i);
  assert.throws(() => parseShardSpec('abc'), /invalid shard/i);
});

test('partitionByTiming covers every file exactly once and balances heavy files across shards', () => {
  const files = [
    'a.test.tsx',
    'b.test.tsx',
    'c.test.tsx',
    'd.test.tsx',
    'e.test.tsx',
    'f.test.tsx',
  ];
  const timings = {
    'a.test.tsx': 80000,
    'b.test.tsx': 70000,
    'c.test.tsx': 60000,
    'd.test.tsx': 50000,
    'e.test.tsx': 10000,
  };
  const seen = new Set();
  const totals = [];
  for (let i = 1; i <= 4; i++) {
    const res = partitionByTiming(files, i, 4, timings, 5000);
    totals.push(res.estimatedMs);
    for (const f of res.files) {
      assert.equal(seen.has(f), false, `duplicate file ${f}`);
      seen.add(f);
    }
  }
  assert.deepEqual([...seen].sort(), [...files].sort());
  assert.ok(
    Math.max(...totals) <= 80000,
    `expected max shard <= 80000ms, got ${Math.max(...totals)}`,
  );
  assert.ok(
    Math.min(...totals) >= 55000,
    `expected balanced min shard >= 55000ms, got ${Math.min(...totals)}`,
  );
});

test('discoverNshTestFiles skips node_modules and target and pruneOtherShards keeps only selected shard', () => {
  const root = mkdtempSync(join(tmpdir(), 'nsh-shard-test-'));
  try {
    mkdirSync(join(root, 'test'), { recursive: true });
    mkdirSync(join(root, 'node_modules/pkg'), { recursive: true });
    mkdirSync(join(root, 'target/debug'), { recursive: true });
    writeFileSync(join(root, 'App.test.tsx'), 'export {};\n');
    writeFileSync(join(root, 'Voice.test.tsx'), 'export {};\n');
    writeFileSync(join(root, 'test/a.test.ts'), 'export {};\n');
    writeFileSync(join(root, 'test/helper.ts'), 'export const x = 1;\n');
    writeFileSync(join(root, 'node_modules/pkg/ignored.test.ts'), 'export {};\n');
    writeFileSync(join(root, 'target/debug/ignored.test.ts'), 'export {};\n');

    const discovered = discoverNshTestFiles(root);
    assert.deepEqual(discovered, ['App.test.tsx', 'Voice.test.tsx', 'test/a.test.ts']);

    const { kept, removed } = pruneOtherShards(root, 1, 2, {
      'App.test.tsx': 60000,
      'Voice.test.tsx': 70000,
      'test/a.test.ts': 5000,
    });
    assert.equal(kept.length + removed.length, 3);
    for (const f of kept) assert.equal(existsSync(join(root, f)), true);
    for (const f of removed) assert.equal(existsSync(join(root, f)), false);
    assert.equal(existsSync(join(root, 'test/helper.ts')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('partitionByTiming accounts for shard1OverheadMs and resolves basename fallback timings', () => {
  const files = ['feature-map/Alpha.test.tsx', 'Beta.test.tsx', 'Gamma.test.tsx', 'Delta.test.tsx'];
  const timings = {
    'Alpha.test.tsx': 30000,
    'Beta.test.tsx': 30000,
    'Gamma.test.tsx': 10000,
    'Delta.test.tsx': 10000,
  };
  const shard1 = partitionByTiming(files, 1, 2, timings, 3000, { shard1OverheadMs: 25000 });
  const shard2 = partitionByTiming(files, 2, 2, timings, 3000, { shard1OverheadMs: 25000 });
  assert.equal(shard1.files.length + shard2.files.length, 4);
  assert.ok(
    shard1.estimatedMs - 25000 < shard2.estimatedMs,
    `expected shard 1 test weight (${shard1.estimatedMs - 25000}ms) < shard 2 (${shard2.estimatedMs}ms)`,
  );
  assert.equal(shard1.estimatedMs + shard2.estimatedMs, 80000 + 25000);
});

test('ci.yml uses blobless clone in changes, 8 balanced shards, --jobs 4, and shard-1 overhead', () => {
  const ci = readFileSync(join(import.meta.dirname, '../../.github/workflows/ci.yml'), 'utf8');
  const changesBlock = ci.split('\n  changes:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(changesBlock, /filter:\s*blob:none/);
  const nativeBlock = ci.split('\n  native-client:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(nativeBlock, /shard:\s*\[1,\s*2,\s*3,\s*4,\s*5,\s*6,\s*7,\s*8\]/);
  assert.match(nativeBlock, /nsh-test-shard\.mjs[^\n]*--shard1-overhead-ms\s+25000/);
  assert.match(nativeBlock, /nsh test --jobs 4/);
  assert.match(nativeBlock, /name: Type check\n\s+if: matrix\.shard == 1\n\s+run: nsh check/);
  const lightBlock = ci.split('\n  vitest-light:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(lightBlock, /shard:\s*\[1,\s*2,\s*3,\s*4,\s*5,\s*6,\s*7,\s*8\]/);
});
