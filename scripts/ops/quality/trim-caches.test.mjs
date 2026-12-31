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

test('protects newest main nsh-release cache per platform even when older than non-protected caches', () => {
  const caches = [
    {
      key: 'nsh-release-Windows-X64-old',
      ref: MAIN,
      created_at: '2026-12-26T00:01:00Z',
      size_in_bytes: 0.9e9,
    },
    {
      key: 'nsh-release-Windows-X64-latest',
      ref: MAIN,
      created_at: '2026-12-26T00:05:00Z',
      size_in_bytes: 0.9e9,
    },
    {
      key: 'nsh-build-ubuntu24-latest',
      ref: MAIN,
      created_at: '2026-12-26T01:00:00Z',
      size_in_bytes: 1.4e9,
    },
    {
      key: 'nsh-screenshots-Windows-X64-abc',
      ref: MAIN,
      created_at: '2026-12-26T02:00:00Z',
      size_in_bytes: 2.5e9,
    },
    {
      key: 'nsh-screenshots-macOS-ARM64-def',
      ref: MAIN,
      created_at: '2026-12-26T03:00:00Z',
      size_in_bytes: 2.5e9,
    },
  ];
  assert.deepEqual(keys(caches), [
    'nsh-screenshots-Windows-X64-abc',
    'nsh-release-Windows-X64-old',
  ]);
});

test('nsh release workflows pin rustc cachekey, share cross-tier restore-keys, and parallelize canary Windows upgrade smoke', () => {
  for (const [name, expectedJobs, minKeyRefs, hasRelease, hasShots] of [
    ['nsh-canary.yml', 3, 6, true, false],
    ['nsh-canary-screenshots.yml', 2, 4, false, true],
    ['nsh-build.yml', 5, 10, true, true],
  ]) {
    const workflow = readFileSync(
      new URL(`../../../.github/workflows/${name}`, import.meta.url),
      'utf8',
    );
    assert.equal(
      workflow.match(/id: rust-toolchain\n\s+uses: dtolnay\/rust-toolchain@/g)?.length,
      expectedJobs,
      `${name} should expose rust-toolchain cachekey on all ${expectedJobs} Rust jobs`,
    );
    assert.equal(
      workflow.match(/steps\.rust-toolchain\.outputs\.cachekey/g)?.length >= minKeyRefs,
      true,
      `${name} should include rustc cachekey in release and screenshot cache keys`,
    );
    if (hasRelease) {
      assert.match(
        workflow,
        /nsh-release-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-\n\s+nsh-screenshots-/,
      );
    }
    if (hasShots) {
      assert.match(
        workflow,
        /nsh-screenshots-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-\n\s+nsh-release-/,
      );
    }
    assert.match(workflow, /nsh-cross-os-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-/);
  }
  const canary = readFileSync(
    new URL('../../../.github/workflows/nsh-canary.yml', import.meta.url),
    'utf8',
  );
  const upgradeBlock =
    canary.split('\n  verify-windows-upgrade:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(upgradeBlock, /matrix:\n\s+mode:\s*\[both,\s*busy-host\]/);
  const releaseBlock = canary.split('\n  release:')[1] ?? '';
  assert.doesNotMatch(releaseBlock, /needs:\s*\[[^\]]*screenshots-windows/);
});

test('codeql trims superseded caches on main and screenshot jobs use read-only cache restore', () => {
  const codeql = readFileSync(
    new URL('../../../.github/workflows/codeql.yml', import.meta.url),
    'utf8',
  );
  const trimBlock = codeql.split('\n  trim-caches:')[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
  assert.match(trimBlock, /needs:\s*analyze/);
  assert.match(trimBlock, /github\.event_name != 'pull_request'/);
  assert.match(trimBlock, /actions:\s*write/);
  assert.match(trimBlock, /node scripts\/ops\/quality\/trim-caches\.mjs --delete/);

  for (const name of ['nsh-canary-screenshots.yml', 'nsh-build.yml']) {
    const workflow = readFileSync(
      new URL(`../../../.github/workflows/${name}`, import.meta.url),
      'utf8',
    );
    for (const job of ['screenshots-macos', 'screenshots-windows']) {
      const block = workflow.split(`\n  ${job}:`)[1]?.split(/\n {2}[a-z][\w-]*:/)[0] ?? '';
      assert.match(
        block,
        /uses: actions\/cache\/restore@/,
        `${name} ${job} must restore read-only`,
      );
      assert.doesNotMatch(block, /uses: actions\/cache@/, `${name} ${job} must not write cache`);
    }
  }
});
