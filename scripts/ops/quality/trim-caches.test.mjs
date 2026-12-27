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

test('deduplicates older nsh-screenshots, nsh-release, and playwright caches', () => {
  const caches = [
    {
      key: 'nsh-screenshots-Windows-X64-old',
      ref: MAIN,
      created_at: '2026-12-26T01:00:00Z',
      size_in_bytes: 1e9,
    },
    {
      key: 'nsh-screenshots-Windows-X64-new',
      ref: MAIN,
      created_at: '2026-12-26T02:00:00Z',
      size_in_bytes: 1e9,
    },
    {
      key: 'nsh-release-macOS-ARM64-old',
      ref: MAIN,
      created_at: '2026-12-26T01:00:00Z',
      size_in_bytes: 8e8,
    },
    {
      key: 'nsh-release-macOS-ARM64-new',
      ref: MAIN,
      created_at: '2026-12-26T02:00:00Z',
      size_in_bytes: 8e8,
    },
    {
      key: 'playwright-chromium-ubuntu26-old',
      ref: MAIN,
      created_at: '2026-12-26T01:00:00Z',
      size_in_bytes: 3e8,
    },
    {
      key: 'playwright-chromium-ubuntu26-new',
      ref: MAIN,
      created_at: '2026-12-26T02:00:00Z',
      size_in_bytes: 3e8,
    },
  ];
  assert.deepEqual(keys(caches), [
    'nsh-screenshots-Windows-X64-old',
    'nsh-release-macOS-ARM64-old',
    'playwright-chromium-ubuntu26-old',
  ]);
});

test('trims oldest non-protected caches when total exceeds 6.5 GB while protecting newest main nsh-build and node-cache', () => {
  const caches = [
    {
      key: 'nsh-build-ubuntu24-latest',
      ref: MAIN,
      created_at: '2026-12-26T00:01:00Z',
      size_in_bytes: 1.4e9,
    },
    {
      key: 'node-cache-Linux-x64-pnpm-latest',
      ref: MAIN,
      created_at: '2026-12-26T00:02:00Z',
      size_in_bytes: 0.3e9,
    },
    {
      key: 'nsh-screenshots-Windows-X64-abc',
      ref: MAIN,
      created_at: '2026-12-26T01:00:00Z',
      size_in_bytes: 1.8e9,
    },
    {
      key: 'nsh-screenshots-macOS-ARM64-def',
      ref: MAIN,
      created_at: '2026-12-26T02:00:00Z',
      size_in_bytes: 1.8e9,
    },
    {
      key: 'nsh-release-Windows-X64-ghi',
      ref: MAIN,
      created_at: '2026-12-26T03:00:00Z',
      size_in_bytes: 1.8e9,
    },
    {
      key: 'nsh-release-macOS-ARM64-jkl',
      ref: MAIN,
      created_at: '2026-12-26T04:00:00Z',
      size_in_bytes: 1.0e9,
    },
  ];
  assert.deepEqual(keys(caches), ['nsh-screenshots-Windows-X64-abc']);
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
