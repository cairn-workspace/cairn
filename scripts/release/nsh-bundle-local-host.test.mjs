import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bundle } from './nsh-bundle-local-host.mjs';

test('the Windows folder and its update archive both carry the server and runner', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-nsh-bundle-'));
  try {
    const staged = join(root, 'staged');
    for (const part of ['server', 'runner']) {
      mkdirSync(join(staged, part), { recursive: true });
      writeFileSync(join(staged, part, 'main.mjs'), part);
    }
    const out = join(root, 'out');
    mkdirSync(join(out, 'Cairn', 'nsh'), { recursive: true });
    writeFileSync(join(out, 'Cairn', 'Cairn.exe'), 'exe');
    const archive = join(out, 'Cairn-1.0.0-windows-x86_64.zip');
    writeFileSync(archive, 'old');
    writeFileSync(join(out, 'Cairn.zip'), 'plain');
    writeFileSync(join(out, 'Cairn-setup.exe'), 'installer');

    assert.deepEqual(bundle(staged, out), { app: join(out, 'Cairn'), archive });

    if (process.platform !== 'linux') {
      const listing = execFileSync('tar', ['-tf', archive], { encoding: 'utf8' });
      assert.match(listing, /^Cairn\/local-host\/server\/main\.mjs$/m);
      assert.match(listing, /^Cairn\/local-host\/runner\/main\.mjs$/m);
      assert.match(listing, /^Cairn\/Cairn\.exe$/m);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an unfinished staging folder is refused before the package is touched', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-nsh-bundle-'));
  try {
    assert.throws(() => bundle(root, root), /has no server/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
