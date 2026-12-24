import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectPinnedVersionsFromManifest,
  selectAssetsToPrune,
} from './prune-rolling-release-assets.mjs';

const mkAsset = (id, name) => ({ id, name });

test('keeps latest N versions, pinned versions, and manifest files while pruning older versions', () => {
  const assets = [
    mkAsset(1, 'latest.json'),
    mkAsset(2, 'latest.json.sig'),
    mkAsset(3, 'custom-readme.txt'),
    mkAsset(10, 'Cairn-0.1.9272-darwin-arm64.dmg'),
    mkAsset(11, 'Cairn-0.1.9272-macos-aarch64.tar.gz'),
    mkAsset(12, 'Cairn-0.1.9272-macos-aarch64.from-0.1.9271.patch'),
    mkAsset(13, 'Cairn-0.1.9272-windows-x86_64.zip'),
    mkAsset(14, 'Cairn-0.1.9272-windows-x86_64.from-0.1.9271.patch'),
    mkAsset(20, 'Cairn-0.1.9271-darwin-arm64.dmg'),
    mkAsset(21, 'Cairn-0.1.9271-macos-aarch64.tar.gz'),
    mkAsset(30, 'Cairn-0.1.9270-darwin-arm64.dmg'),
    mkAsset(31, 'Cairn-0.1.9270-windows-x86_64.zip'),
    mkAsset(40, 'Cairn-0.1.9267-darwin-arm64.dmg'),
    mkAsset(50, 'Cairn-0.1.9260-darwin-arm64.dmg'),
    mkAsset(51, 'Cairn-0.1.9260-macos-aarch64.from-0.1.9258.patch'),
    mkAsset(60, 'Cairn-0.1.9258-windows-x86_64.zip'),
  ];

  const pruned = selectAssetsToPrune(assets, {
    keep: 3,
    pinnedVersions: ['0.1.9260'],
  });

  assert.deepEqual(
    pruned.map((a) => a.name),
    ['Cairn-0.1.9267-darwin-arm64.dmg', 'Cairn-0.1.9258-windows-x86_64.zip'],
  );
});

test('keeps versions pinned by manifest version and deltas.from even when older than keep window', () => {
  const manifest = {
    version: '0.1.9272',
    platforms: {
      'macos-aarch64': {
        deltas: [{ from: '0.1.9260' }],
      },
      'windows-x86_64': {
        deltas: [{ from: '0.1.9261' }],
      },
    },
  };
  assert.deepEqual([...collectPinnedVersionsFromManifest(manifest)].sort(), [
    '0.1.9260',
    '0.1.9261',
    '0.1.9272',
  ]);
});

test('sorts semver numerically instead of lexicographically', () => {
  const assets = [
    mkAsset(1, 'Cairn-0.1.999-darwin-arm64.dmg'),
    mkAsset(2, 'Cairn-0.1.1000-darwin-arm64.dmg'),
    mkAsset(3, 'Cairn-0.1.1001-darwin-arm64.dmg'),
  ];
  const pruned = selectAssetsToPrune(assets, { keep: 2, pinnedVersions: [] });
  assert.deepEqual(
    pruned.map((a) => a.name),
    ['Cairn-0.1.999-darwin-arm64.dmg'],
  );
});

test('never prunes anything when keep is larger than available version count', () => {
  const assets = [
    mkAsset(1, 'latest.json'),
    mkAsset(2, 'Cairn-0.1.9272-darwin-arm64.dmg'),
    mkAsset(3, 'Cairn-0.1.9271-darwin-arm64.dmg'),
  ];
  assert.deepEqual(selectAssetsToPrune(assets, { keep: 5, pinnedVersions: [] }), []);
});
