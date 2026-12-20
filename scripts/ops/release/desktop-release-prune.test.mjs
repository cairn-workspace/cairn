import assert from 'node:assert/strict';
import test from 'node:test';
import { staleDesktopAssets } from './desktop-release-prune.mjs';

const names = [
  'Cairn_0.1.8554_aarch64.dmg',
  'Cairn_0.1.8554_aarch64.app.tar.gz',
  'Cairn_0.1.8554_aarch64.app.tar.gz.sig',
  'Cairn_0.1.8878_aarch64.dmg',
  'Cairn_0.1.8846_x64_en-US.msi',
  'Cairn_0.1.8846_x64_en-US.msi.sig',
  'Cairn_0.1.8878_x64_en-US.msi',
  'latest.json',
  'latest-darwin-aarch64.json',
  'SHA256SUMS.txt',
];

test('a platform publish prunes only its own superseded files and keeps the other platform and the manifests', () => {
  assert.deepEqual(staleDesktopAssets(names, 'darwin-aarch64', '0.1.8878'), [
    'Cairn_0.1.8554_aarch64.dmg',
    'Cairn_0.1.8554_aarch64.app.tar.gz',
    'Cairn_0.1.8554_aarch64.app.tar.gz.sig',
  ]);
  assert.deepEqual(staleDesktopAssets(names, 'windows-x86_64', '0.1.8878'), [
    'Cairn_0.1.8846_x64_en-US.msi',
    'Cairn_0.1.8846_x64_en-US.msi.sig',
  ]);
});

test('the Intel Mac pattern does not claim Windows installers', () => {
  assert.deepEqual(staleDesktopAssets(names, 'darwin-x86_64', '0.1.9999'), []);
});
