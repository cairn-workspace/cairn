import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  bundle,
  installIcon,
  installLanguages,
  signingArguments,
} from './nsh-bundle-local-host.mjs';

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

test('the packaged Mac app names the icon compiled by Icon Composer', {
  skip: process.platform !== 'darwin',
}, () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-nsh-icon-'));
  try {
    const app = join(root, 'Cairn.app');
    mkdirSync(join(app, 'Contents', 'Resources'), { recursive: true });
    const plist = join(app, 'Contents', 'Info.plist');
    execFileSync('plutil', ['-create', 'xml1', plist]);
    installIcon(app);
    const named = (key) =>
      execFileSync('plutil', ['-extract', key, 'raw', plist], { encoding: 'utf8' }).trim();
    assert.equal(named('CFBundleIconName'), 'AppIcon');
    assert.equal(named('CFBundleIconFile'), 'AppIcon');
    for (const name of ['Assets.car', 'AppIcon.icns']) {
      assert.equal(existsSync(join(app, 'Contents', 'Resources', name)), true, name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the permission prompts speak the language of the system', {
  skip: process.platform !== 'darwin',
}, () => {
  const root = mkdtempSync(join(tmpdir(), 'cairn-nsh-languages-'));
  try {
    const app = join(root, 'Cairn.app');
    mkdirSync(join(app, 'Contents', 'Resources'), { recursive: true });
    const plist = join(app, 'Contents', 'Info.plist');
    execFileSync('plutil', ['-create', 'xml1', plist]);
    installLanguages(app);
    const read = (key, file) =>
      execFileSync('plutil', ['-extract', key, 'raw', file], { encoding: 'utf8' }).trim();
    const strings = (language) =>
      join(app, 'Contents', 'Resources', `${language}.lproj`, 'InfoPlist.strings');
    for (const key of ['NSMicrophoneUsageDescription', 'NSSpeechRecognitionUsageDescription']) {
      assert.doesNotMatch(read(key, strings('en')), /\p{Script=Han}/u);
      assert.match(read(key, strings('zh-Hans')), /\p{Script=Han}/u);
    }
    assert.equal(read('CFBundleLocalizations.1', plist), 'zh-Hans');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a release is signed with the certificate CI imported, a local build ad hoc', () => {
  assert.deepEqual(signingArguments({}), ['--sign', '-']);
  assert.deepEqual(
    signingArguments({ CAIRN_MAC_SIGN_IDENTITY: 'ABC', CAIRN_MAC_SIGN_KEYCHAIN: '/k' }),
    ['--sign', 'ABC', '--keychain', '/k'],
  );
});
