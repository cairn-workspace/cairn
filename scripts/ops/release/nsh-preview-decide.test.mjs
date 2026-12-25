import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fetchNshPublishedSha,
  NSH_BUNDLE_PATHS,
  nshBundleChanged,
  nshChannelReleaseTag,
} from './nsh-preview-decide.mjs';

test('nsh release tag and bundle inputs follow the nsh updater release', () => {
  assert.equal(nshChannelReleaseTag('preview'), 'nsh-preview');
  assert.equal(nshChannelReleaseTag('stable'), 'nsh-stable');
  assert.ok(NSH_BUNDLE_PATHS.includes('apps/nsh/'));
  assert.ok(NSH_BUNDLE_PATHS.includes('scripts/testing/install-nsh.mjs'));
  assert.ok(NSH_BUNDLE_PATHS.includes('scripts/release/nsh-stamp-release.mjs'));
  assert.equal(NSH_BUNDLE_PATHS.includes('scripts/release/nsh-updater-manifest.mjs'), false);
});

test('fetchNshPublishedSha reads the commit the channel release was built from', () => {
  const sha = 'a'.repeat(40);
  const calls = [];
  const published = fetchNshPublishedSha({
    repo: 'cairn-workspace/cairn',
    channel: 'preview',
    gh: (args) => {
      calls.push(args);
      return JSON.stringify({
        tag_name: 'nsh-preview',
        target_commitish: 'main',
        body: `Ad-hoc signed native macOS preview build (0.1.9112, darwin-arm64, commit ${sha}).`,
      });
    },
  });
  assert.equal(published, sha);
  assert.equal(calls.length, 1);
  assert.ok(calls[0][1].endsWith('/releases/tags/nsh-preview'));
});

test('fetchNshPublishedSha returns null for a missing release or a body without a commit', () => {
  assert.equal(
    fetchNshPublishedSha({
      repo: 'cairn-workspace/cairn',
      channel: 'preview',
      gh: () => {
        throw new Error('HTTP 404 Not Found');
      },
    }),
    null,
  );
  assert.equal(
    fetchNshPublishedSha({
      repo: 'cairn-workspace/cairn',
      channel: 'preview',
      gh: () => JSON.stringify({ tag_name: 'nsh-preview', body: 'no commit here' }),
    }),
    null,
  );
});

test('nshBundleChanged detects changes and short-circuits identical sha', () => {
  const shaA = '1'.repeat(40);
  const shaB = '2'.repeat(40);
  assert.equal(nshBundleChanged({ baseSha: null, sha: shaB, git: () => '' }).changed, true);
  assert.equal(nshBundleChanged({ baseSha: shaB, sha: shaB, git: () => '' }).changed, false);
  assert.equal(
    nshBundleChanged({ baseSha: shaA, sha: shaB, git: () => 'apps/nsh/App.tsx\n' }).changed,
    true,
  );
  assert.equal(nshBundleChanged({ baseSha: shaA, sha: shaB, git: () => '' }).changed, false);
});

test('fetchNshPublishedSha reads 40-char target_commitish or /commits/<sha> when body uses bilingual release notes', () => {
  const shaA = 'b'.repeat(40);
  const shaB = 'c'.repeat(40);
  assert.equal(
    fetchNshPublishedSha({
      repo: 'cairn-workspace/cairn',
      channel: 'preview',
      gh: () =>
        JSON.stringify({
          tag_name: 'nsh-preview',
          target_commitish: shaA,
          body: 'Cairn Preview (预览版) 0.1.9290\n\nFull history: https://github.com/cairn-workspace/cairn/commits/short',
        }),
    }),
    shaA,
  );
  assert.equal(
    fetchNshPublishedSha({
      repo: 'cairn-workspace/cairn',
      channel: 'preview',
      gh: () =>
        JSON.stringify({
          tag_name: 'nsh-preview',
          target_commitish: 'main',
          body: `Cairn Preview 0.1.9290\n\nFull history: https://github.com/cairn-workspace/cairn/commits/${shaB}`,
        }),
    }),
    shaB,
  );
});

test('fetchNshPublishedSha prefers body /commits/<sha> over a stale 40-char target_commitish', () => {
  const staleSha = 'd'.repeat(40);
  const freshSha = 'e'.repeat(40);
  assert.equal(
    fetchNshPublishedSha({
      repo: 'cairn-workspace/cairn',
      channel: 'canary',
      gh: () =>
        JSON.stringify({
          tag_name: 'nsh-canary',
          target_commitish: staleSha,
          body: `# Cairn Canary 0.1.9544\n\nFull history: https://github.com/cairn-workspace/cairn/commits/${freshSha}\n`,
        }),
    }),
    freshSha,
  );
});
