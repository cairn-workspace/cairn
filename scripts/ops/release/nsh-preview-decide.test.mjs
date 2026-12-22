import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractNshPublishedSha,
  fetchNshManifest,
  NSH_BUNDLE_PATHS,
  nshBundleChanged,
  nshChannelReleaseTag,
  nshManifestAssetName,
} from './nsh-preview-decide.mjs';

test('nsh release tag and manifest asset names match updater-manifest conventions', () => {
  assert.equal(nshChannelReleaseTag('preview'), 'nsh-preview');
  assert.equal(nshChannelReleaseTag('stable'), 'nsh-stable');
  assert.equal(
    nshManifestAssetName('preview', 'darwin-arm64'),
    'nsh-latest-preview-darwin-arm64.json',
  );
  assert.equal(nshManifestAssetName('preview', null), 'nsh-latest-preview.json');
  assert.ok(NSH_BUNDLE_PATHS.includes('apps/nsh/'));
  assert.ok(NSH_BUNDLE_PATHS.includes('scripts/release/nsh-updater-manifest.mjs'));
  assert.ok(NSH_BUNDLE_PATHS.includes('scripts/testing/install-nsh.mjs'));
});

test('extractNshPublishedSha parses commit sha from manifest notes', () => {
  const sha = 'a'.repeat(40);
  assert.equal(extractNshPublishedSha({ notes: `Cairn nsh preview from main commit ${sha}` }), sha);
  assert.equal(extractNshPublishedSha({ notes: 'no commit here' }), null);
  assert.equal(extractNshPublishedSha(null), null);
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

test('fetchNshManifest prefers platform-specific asset and returns null on 404', () => {
  const calls = [];
  const manifest = fetchNshManifest({
    repo: 'cairn-workspace/cairn',
    channel: 'preview',
    platform: 'darwin-arm64',
    gh: (args) => {
      calls.push(args);
      if (args[1].endsWith('/releases/tags/nsh-preview')) {
        return JSON.stringify({
          assets: [
            { id: 10, name: 'nsh-latest-preview.json' },
            { id: 20, name: 'nsh-latest-preview-darwin-arm64.json' },
          ],
        });
      }
      return JSON.stringify({ version: '0.1.99', notes: `commit ${'b'.repeat(40)}` });
    },
  });
  assert.equal(manifest.version, '0.1.99');
  assert.ok(calls[1][1].endsWith('/releases/assets/20'));

  const missing = fetchNshManifest({
    repo: 'cairn-workspace/cairn',
    channel: 'preview',
    platform: 'darwin-arm64',
    gh: () => {
      throw new Error('HTTP 404 Not Found');
    },
  });
  assert.equal(missing, null);
});
