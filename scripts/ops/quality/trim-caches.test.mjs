import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { cachesToDelete } from './trim-caches.mjs';

const MAIN = 'refs/heads/main';
const scan = (language, sha, minute, ref = MAIN) => ({
  key: `codeql-overlay-base-database-2-c801913f1ee29663-${language}-2.27.7-${sha}-51-1`,
  ref,
  created_at: `2026-12-26T05:${minute}:00Z`,
});
const other = (key, ref) => ({ key, ref, created_at: '2026-12-26T01:00:00Z' });
const state = {
  liveQueueRefs: new Set(['refs/heads/gh-readonly-queue/main/pr-2-b']),
  openPulls: new Set([7]),
};
const keys = (caches) => cachesToDelete(caches, state).map(({ key }) => key);

test('keeps the newest scan cache of each language and drops the older ones', () => {
  const caches = [
    scan('javascript', 'aaa', '10'),
    scan('javascript', 'bbb', '40'),
    scan('ruby', 'aaa', '10'),
    scan('javascript', 'ccc', '20'),
  ];
  assert.deepEqual(keys(caches), [caches[3].key, caches[0].key]);
});

test('drops what only an ended queue entry or a closed pull request could read', () => {
  assert.deepEqual(
    keys([
      other('queue-ended', 'refs/heads/gh-readonly-queue/main/pr-1-a'),
      other('queue-live', 'refs/heads/gh-readonly-queue/main/pr-2-b'),
      other('pull-closed', 'refs/pull/6/merge'),
      other('pull-open', 'refs/pull/7/merge'),
    ]),
    ['queue-ended', 'pull-closed'],
  );
});

test('never drops the build and package caches of main', () => {
  assert.deepEqual(
    keys([other('nsh-build-ubuntu24-a', MAIN), other('node-cache-Linux', MAIN)]),
    [],
  );
});

test('the native build cache is checked every hour, after the trim', () => {
  const workflow = readFileSync(
    new URL('../../../.github/workflows/nsh-cache.yml', import.meta.url),
    'utf8',
  );
  assert.match(workflow, /cron: '17 \* \* \* \*'/);
  assert.match(workflow, /trim-caches\.mjs --delete/);
  assert.match(workflow, /warm:\n\s+needs: trim\n\s+if: \$\{\{ !cancelled\(\) \}\}/);
});
