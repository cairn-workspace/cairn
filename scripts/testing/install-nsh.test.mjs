import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveNshTarget } from './install-nsh.mjs';

test('resolveNshTarget returns pinned v0.10.0 artifacts for supported platforms', () => {
  assert.deepEqual(resolveNshTarget('linux', 'x64'), {
    version: 'v0.10.0',
    archive: 'nsh-linux-x86_64.tar.gz',
    sha256: 'e3cf02629ba3efc781f76a60a29b7a85d89c5fba700dc868f346136f987e7f01',
    url: 'https://github.com/longbridge/nsh/releases/download/v0.10.0/nsh-linux-x86_64.tar.gz',
  });
  assert.deepEqual(resolveNshTarget('darwin', 'arm64'), {
    version: 'v0.10.0',
    archive: 'nsh-macos-arm64.tar.gz',
    sha256: '023f7b2d5c6fa2cc8d4bfe7e65810424234bdd0b3eb4f2f7d0f4dfec96026301',
    url: 'https://github.com/longbridge/nsh/releases/download/v0.10.0/nsh-macos-arm64.tar.gz',
  });
  assert.deepEqual(resolveNshTarget('darwin', 'x64'), {
    version: 'v0.10.0',
    archive: 'nsh-macos-x86_64.tar.gz',
    sha256: 'e50753a0232b90156100cb08f211113f7cc736a37411e76653791b00cf420753',
    url: 'https://github.com/longbridge/nsh/releases/download/v0.10.0/nsh-macos-x86_64.tar.gz',
  });
  assert.deepEqual(resolveNshTarget('win32', 'x64'), {
    version: 'v0.10.0',
    archive: 'nsh-windows-x86_64.zip',
    sha256: '2afa06c3d2514c062a7b02d7acec1a3ff6bdd8a3187b9dc40cc804e23681c8d2',
    url: 'https://github.com/longbridge/nsh/releases/download/v0.10.0/nsh-windows-x86_64.zip',
  });
});

test('resolveNshTarget rejects unsupported platform and arch pairs', () => {
  assert.throws(() => resolveNshTarget('win32', 'arm64'), /win32 arm64/);
  assert.throws(() => resolveNshTarget('linux', 'arm64'), /linux arm64/);
});
