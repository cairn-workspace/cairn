import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  filterVitestFilesByScope,
  parseVitestListOutput,
  selectBalancedVitestShard,
} from './vitest-balanced-shard.mjs';

test('parseVitestListOutput extracts unique sorted repo-relative paths and ignores non-file lines', () => {
  const raw = [
    '[vitest] acquired slot 1/4 (weight 2)',
    '[@xiechimon/cairn] apps/server/test/auth.test.ts',
    '[@xiechimon/cairn-isolated] apps/server/test/builds.test.ts',
    '[@cairn/eval] eval/html-gate/verify-html.test.ts',
    '[@xiechimon/cairn] apps/server/test/auth.test.ts',
    '',
  ].join('\n');
  assert.deepEqual(parseVitestListOutput(raw), [
    'apps/server/test/auth.test.ts',
    'apps/server/test/builds.test.ts',
    'eval/html-gate/verify-html.test.ts',
  ]);
});

test('selectBalancedVitestShard distributes slow files evenly across 4 shards with zero overlap', () => {
  const files = [
    'apps/server/test/container-mode.test.ts',
    'apps/daemon/test/oar-self-update-drain.test.ts',
    'apps/server/test/cli-auth-pairing.test.ts',
    'apps/server/test/owner-password.test.ts',
    'apps/daemon/test/agents-setup.test.ts',
    'apps/server/test/new-unmeasured.test.ts',
  ];
  const timings = {
    'apps/server/test/container-mode.test.ts': 66530,
    'apps/daemon/test/oar-self-update-drain.test.ts': 25436,
    'apps/server/test/cli-auth-pairing.test.ts': 22646,
    'apps/server/test/owner-password.test.ts': 19703,
    'apps/daemon/test/agents-setup.test.ts': 19463,
  };
  const allAssigned = [];
  const shardTotals = [];
  for (let i = 1; i <= 4; i++) {
    const result = selectBalancedVitestShard(files, i, 4, timings);
    allAssigned.push(...result.files);
    shardTotals.push(result.estimatedMs);
  }
  assert.deepEqual([...allAssigned].sort(), [...files].sort());
  assert.equal(new Set(allAssigned).size, files.length);
  assert.equal(shardTotals[0], 66530);
});

test('ci.yml wires vitest-light to vitest-balanced-shard.mjs with timing snapshot', () => {
  const ci = readFileSync(join(import.meta.dirname, '../../.github/workflows/ci.yml'), 'utf8');
  const lightBlock = ci.split('\n  vitest-light:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(lightBlock, /vitest-balanced-shard\.mjs/);
  assert.match(lightBlock, /vitest-light-timings\.json/);
  const snapshot = JSON.parse(
    readFileSync(join(import.meta.dirname, 'vitest-light-timings.json'), 'utf8'),
  );
  assert.ok(Object.keys(snapshot.timings).length >= 500);
});

test('filterVitestFilesByScope scopes pull_request vitest runs to matching package prefixes and falls back safely', () => {
  const files = [
    'apps/server/test/a.test.ts',
    'apps/daemon/test/b.test.ts',
    'eval/behavior/c.test.ts',
    'packages/shared/test/d.test.ts',
  ];
  assert.deepEqual(filterVitestFilesByScope(files, 'all'), files);
  assert.deepEqual(filterVitestFilesByScope(files, ''), files);
  assert.deepEqual(filterVitestFilesByScope(files, 'apps/server/'), ['apps/server/test/a.test.ts']);
  assert.deepEqual(filterVitestFilesByScope(files, 'apps/daemon/,eval/'), [
    'apps/daemon/test/b.test.ts',
    'eval/behavior/c.test.ts',
  ]);
  // Empty intersection falls back to full list rather than silently running 0 tests
  assert.deepEqual(filterVitestFilesByScope(files, 'apps/nonexistent/'), files);
});
