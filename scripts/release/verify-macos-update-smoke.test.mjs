import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildIsolatedMacosEnv,
  compareHashMaps,
  compareSemver,
  createLocalUpdateServer,
  findMacosUpdaterConfigPath,
  locateMacosAppBundle,
  parseHttpRange,
  parseInfoPlistVersion,
  parseSmokeArgs,
  QUIT_ON_CLOSE_STORAGE,
  rewriteInfoPlistVersion,
  rewriteUpdaterConfigForLocalManifest,
} from './verify-macos-update-smoke.mjs';
import * as windowsSmoke from './verify-windows-update-smoke.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('parseInfoPlistVersion and rewriteInfoPlistVersion handle CFBundleShortVersionString', () => {
  const xml = `<?xml version="1.0"?><plist><dict><key>CFBundleShortVersionString</key><string>0.1.10591</string><key>CFBundleVersion</key><string>10591</string></dict></plist>`;
  assert.equal(parseInfoPlistVersion(xml), '0.1.10591');
  const next = rewriteInfoPlistVersion(xml, '0.1.0');
  assert.equal(parseInfoPlistVersion(next), '0.1.0');
  assert.throws(() => rewriteInfoPlistVersion('<plist><dict/></plist>', '0.1.0'));
});

test('rewriteUpdaterConfigForLocalManifest redirects all channels to 127.0.0.1 and updates publicKey', () => {
  const rewritten = rewriteUpdaterConfigForLocalManifest(
    { url: 'https://example.com/latest.json', publicKey: 'OLD' },
    'http://127.0.0.1:43210/',
    'NEWKEY==',
  );
  assert.equal(rewritten.url, 'http://127.0.0.1:43210/latest.json');
  assert.equal(rewritten.channels.canary, 'http://127.0.0.1:43210/latest.json');
  assert.equal(rewritten.channels.stable, 'http://127.0.0.1:43210/latest.json');
  assert.equal(rewritten.publicKey, 'NEWKEY==');
});

test('parseSmokeArgs validates required flags and previous version floor', () => {
  const ok = parseSmokeArgs([
    '--candidate-archive',
    '/tmp/c.tar.gz',
    '--previous-archive',
    '/tmp/p.tar.gz',
    '--previous-version',
    '0.1.10605',
    '--require-previous-floor',
    '0.1.10605',
    '--ephemeral-key',
    '--work-dir',
    '/tmp/w',
  ]);
  assert.equal(ok.mode, 'both');
  assert.throws(() =>
    parseSmokeArgs([
      '--candidate-archive',
      '/tmp/c.tar.gz',
      '--previous-archive',
      '/tmp/p.tar.gz',
      '--previous-version',
      '0.1.10604',
      '--require-previous-floor',
      '0.1.10605',
      '--ephemeral-key',
      '--work-dir',
      '/tmp/w',
    ]),
  );
  assert.throws(() =>
    parseSmokeArgs([
      '--candidate-archive',
      '/tmp/c.tar.gz',
      '--ephemeral-key',
      '--work-dir',
      '/tmp/w',
    ]),
  );
  assert.equal(compareSemver('0.1.10605', '0.1.10604'), 1);
  assert.equal(compareSemver('0.1.10604', '0.1.10604'), 0);
});

test('locateMacosAppBundle, findMacosUpdaterConfigPath, and buildIsolatedMacosEnv work on temp tree', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-smoke-test-'));
  try {
    const bundle = path.join(dir, 'pkg', 'Cairn.app');
    fs.mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true });
    const updater = path.join(bundle, 'Contents', 'Resources', 'nsh', 'assets', 'nsh-updater.json');
    fs.mkdirSync(path.dirname(updater), { recursive: true });
    fs.writeFileSync(updater, '{}', 'utf8');
    assert.equal(locateMacosAppBundle(dir), bundle);
    assert.equal(findMacosUpdaterConfigPath(bundle), updater);
    const env = buildIsolatedMacosEnv(path.join(dir, 'iso'), {});
    assert.ok(env.HOME.includes(path.join('iso', 'home')));
    assert.ok(env.CAIRN_DESKTOP_DATA_DIR.includes(path.join('iso', 'profile', 'cairn-data')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('local HTTP Range server serves full archive and tracks coverage', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-smoke-http-'));
  try {
    const manifestDir = path.join(dir, 'manifest');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(path.join(manifestDir, 'latest.json'), '{"version":"0.1.2"}', 'utf8');
    const archivePath = path.join(dir, 'Cairn-0.1.2-macos-aarch64.tar.gz');
    fs.writeFileSync(archivePath, Buffer.from('0123456789abcdef'));
    assert.deepEqual(parseHttpRange('bytes=0-7', 16), {
      partial: true,
      start: 0,
      end: 7,
      invalid: false,
    });
    const srv = await createLocalUpdateServer({ manifestDir, archivePath });
    try {
      const r1 = await fetch(`${srv.baseUrl}/Cairn-0.1.2-macos-aarch64.tar.gz`, {
        headers: { Range: 'bytes=0-7' },
      });
      assert.equal(r1.status, 206);
      assert.equal(await r1.text(), '01234567');
      assert.equal(srv.archiveServedFully(), false);
      const r2 = await fetch(`${srv.baseUrl}/Cairn-0.1.2-macos-aarch64.tar.gz`, {
        headers: { Range: 'bytes=8-15' },
      });
      assert.equal(r2.status, 206);
      assert.equal(await r2.text(), '89abcdef');
      assert.equal(srv.archiveServedFully(), true);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compareHashMaps detects missing and mismatched files', () => {
  assert.deepEqual(compareHashMaps({ a: '1', b: '2' }, { a: '1', b: '2' }), {
    ok: true,
    missing: [],
    mismatched: [],
  });
  const cmp = compareHashMaps({ a: 'x' }, { a: '1', b: '2' });
  assert.equal(cmp.ok, false);
  assert.deepEqual(cmp.missing, ['b']);
  assert.deepEqual(cmp.mismatched, ['a']);
});

test('workflows set MACOS_SELF_UPDATE_FLOOR to at least 0.1.10605 (first build with scheduleQuitHandoff)', () => {
  const minFloor = '0.1.10605';
  for (const file of ['nsh-canary.yml', 'nsh-build.yml']) {
    const workflowPath = path.resolve(
      import.meta.dirname,
      '..',
      '..',
      '.github',
      'workflows',
      file,
    );
    const content = fs.readFileSync(workflowPath, 'utf8');
    const matches = [...content.matchAll(/MACOS_SELF_UPDATE_FLOOR:\s*'([^']+)'/g)];
    assert.equal(
      matches.length,
      2,
      `${file} should define MACOS_SELF_UPDATE_FLOOR exactly twice (found ${matches.length})`,
    );
    for (const match of matches) {
      const floor = match[1];
      assert.ok(
        compareSemver(floor, minFloor) >= 0,
        `${file} has MACOS_SELF_UPDATE_FLOOR=${floor}, must be >= ${minFloor}`,
      );
    }
  }
});

/** Each workflow step that checks out a few files into .ci-release-tools, and the files it names. */
function releaseToolCheckouts() {
  const dir = path.join(REPO_ROOT, '.github/workflows');
  return fs.readdirSync(dir).flatMap((name) => {
    const text = fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n');
    const lists = text.matchAll(
      /path: \.ci-release-tools\n\s+sparse-checkout: \|\n((?:\s+[\w./-]+\n)+?)\s+sparse-checkout-cone-mode/g,
    );
    return [...lists].map((match) => ({ name, files: match[1].trim().split(/\s+/) }));
  });
}

test('every script a release job checks out comes with the repository files it imports', () => {
  const checkouts = releaseToolCheckouts();
  assert.ok(checkouts.length >= 6, `found ${checkouts.length} checkouts`);
  for (const { name, files } of checkouts) {
    for (const file of files.filter((entry) => entry.endsWith('.mjs'))) {
      const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
      for (const [, target] of source.matchAll(/(?:from|import\()\s*'(\.{1,2}\/[^']+)'/g)) {
        const needed = path.posix.join(path.posix.dirname(file), target);
        assert.ok(files.includes(needed), `${name} checks out ${file} without ${needed}`);
      }
    }
  }
});

test('macOS and Windows ask the app under test to quit with the same keys', () => {
  assert.deepEqual(QUIT_ON_CLOSE_STORAGE, windowsSmoke.QUIT_ON_CLOSE_STORAGE);
});
