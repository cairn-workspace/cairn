import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateDesktopReleaseLag,
  firstUnpublishedBundleCommitMs,
  probeDesktopReleaseLag,
} from './desktop-release-lag.mjs';

const sha = 'a'.repeat(40);
const manifest = { cairn_sha: sha, platforms: { 'macos-aarch64': {} } };
const hour = 3_600_000;

test('a platform whose published build misses bundle changes older than the limit fails and says how long', () => {
  const now = 1_000 * hour;
  const stalled = evaluateDesktopReleaseLag({
    platform: 'macos-aarch64',
    manifest,
    firstUnpublishedBundleCommitMs: now - 49 * hour,
    now,
  });
  assert.equal(stalled.ok, false);
  assert.match(stalled.detail, /49h ago/);
  assert.match(stalled.detail, /nsh-build/);
  const fresh = evaluateDesktopReleaseLag({
    platform: 'macos-aarch64',
    manifest,
    firstUnpublishedBundleCommitMs: now - 3 * hour,
    now,
  });
  assert.equal(fresh.ok, true);
  assert.equal(
    evaluateDesktopReleaseLag({
      platform: 'macos-aarch64',
      manifest,
      firstUnpublishedBundleCommitMs: null,
      now,
    }).ok,
    true,
  );
});

test('a platform with no published manifest fails', () => {
  const check = evaluateDesktopReleaseLag({
    platform: 'windows-x86_64',
    manifest: null,
    firstUnpublishedBundleCommitMs: null,
  });
  assert.equal(check.ok, false);
});

test('the oldest bundle-changing commit after the published sha sets the lag', () => {
  const calls = [];
  const git = (args) => {
    calls.push(args);
    return '1700000000\n1700003600\n';
  };
  assert.equal(firstUnpublishedBundleCommitMs({ publishedSha: sha, git }), 1_700_000_000_000);
  assert.ok(calls[0].includes(`${sha}..origin/main`));
  assert.equal(firstUnpublishedBundleCommitMs({ publishedSha: sha, git: () => '\n' }), null);
});

test('the probe reads the native manifest and reports one check per platform', async () => {
  const fetchImpl = async (url) => ({
    ok: url.endsWith('/nsh-preview/latest.json'),
    json: async () => manifest,
  });
  const checks = await probeDesktopReleaseLag({
    repoRoot: '.',
    fetchImpl,
    git: () => '1700000000\n',
    now: 1_700_000_000_000 + 100 * hour,
  });
  assert.deepEqual(
    checks.map((c) => [c.id, c.ok]),
    [
      ['desktop-release-current:macos-aarch64', false],
      ['desktop-release-current:windows-x86_64', false],
    ],
  );
});

test('the probe falls back to the nsh-preview release metadata when latest.json notes omit the sha', async () => {
  const bilingualManifest = {
    id: 'dev.cairn.nsh',
    version: '0.1.9290',
    notes: 'Cairn Preview (预览版) 0.1.9290: 2 user-facing update(s), 1 internal change(s).\n',
    platforms: {
      'macos-aarch64': { url: 'https://example.invalid/Cairn-0.1.9290-macos-aarch64.tar.gz' },
    },
  };
  const fetchImpl = async (url) => {
    if (url.endsWith('/nsh-preview/latest.json')) {
      return { ok: true, json: async () => bilingualManifest };
    }
    if (url.endsWith('/releases/tags/nsh-preview')) {
      return {
        ok: true,
        json: async () => ({
          tag_name: 'nsh-preview',
          target_commitish: sha,
          body: 'Bilingual notes without legacy commit prefix',
        }),
      };
    }
    return { ok: false, json: async () => null };
  };
  const checks = await probeDesktopReleaseLag({
    repoRoot: '.',
    fetchImpl,
    git: () => '1700000000\n',
    now: 1_700_000_000_000 + 2 * hour,
  });
  assert.deepEqual(
    checks.map((c) => [c.id, c.ok]),
    [
      ['desktop-release-current:macos-aarch64', true],
      ['desktop-release-current:windows-x86_64', false],
    ],
  );
  assert.match(checks[0].detail, new RegExp(sha.slice(0, 9)));
  assert.match(checks[1].detail, /no published windows-x86_64 preview build/);
});
