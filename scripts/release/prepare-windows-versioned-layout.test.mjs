import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertSafeStageDir,
  assertSafeVersion,
  buildVersionRc,
  compareSdkVersions,
  compileOuterLauncher,
  computeContentHashHex,
  findResourceCompiler,
  formatGenerationId,
  parseStageArgs,
  resolveWindowsSdkIncludeDirs,
  stageVersionedLayout,
} from './prepare-windows-versioned-layout.mjs';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-prep-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFakeApp(dir, marker) {
  fs.mkdirSync(path.join(dir, 'nsh', 'assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'local-host'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Cairn.exe'), `inner-${marker}`);
  fs.writeFileSync(path.join(dir, 'nsh', 'assets', 'nsh-updater.json'), `{"v":"${marker}"}`);
}

test('formatGenerationId matches C1 vectors and rejects unsafe input', () => {
  assert.equal(
    formatGenerationId('v0.1.10023', '9F86D081884C29D3ABCDEF'),
    '0.1.10023-9f86d081884c29d3',
  );
  assert.equal(formatGenerationId('0.1.9999', 'abcd1234ffff'), '0.1.9999-abcd1234ffff');
  assert.throws(() => formatGenerationId('0.1.1', 'short'));
  assert.throws(() => formatGenerationId('../bad', 'abcdef123456'));
  assert.throws(() => formatGenerationId('CON.1', 'abcdef123456'));
});

test('content hash deterministic, Inno unins excluded, stage layout matches C1 pointer schema', (t) => {
  const tmp = makeTempDir(t);
  const appA = path.join(tmp, 'app-a');
  writeFakeApp(appA, 'one');
  const h1 = computeContentHashHex(appA);
  fs.writeFileSync(path.join(appA, 'unins000.exe'), 'should-not-affect-hash');
  assert.equal(computeContentHashHex(appA), h1);
  fs.writeFileSync(path.join(appA, 'nsh', 'assets', 'nsh-updater.json'), '{"v":"two"}');
  assert.notEqual(computeContentHashHex(appA), h1);

  const stage = path.join(tmp, 'stage');
  const result = stageVersionedLayout({
    appDir: appA,
    stageDir: stage,
    version: '0.1.9999',
    compileLauncher: false,
  });
  assert.equal(result.generation, formatGenerationId('0.1.9999', computeContentHashHex(appA)));
  const pointer = JSON.parse(fs.readFileSync(path.join(stage, 'state', 'current.json'), 'utf8'));
  assert.equal(pointer.generation, result.generation);
  assert.equal(pointer.previous, null);
  assert.equal(typeof pointer.switchedAtUnixMs, 'number');
  assert.ok(fs.existsSync(path.join(stage, 'versions', result.generation, 'Cairn.exe')));
  assert.ok(!fs.existsSync(path.join(stage, 'nsh')), 'no flat nsh/ at install root');
  assert.ok(fs.existsSync(path.join(stage, 'launcher', 'manifest.json')));

  // Re-running into a dirty stage dir replaces stale files cleanly.
  fs.writeFileSync(path.join(stage, 'stale.txt'), 'old');
  stageVersionedLayout({
    appDir: appA,
    stageDir: stage,
    version: '0.1.9999',
    compileLauncher: false,
  });
  assert.ok(!fs.existsSync(path.join(stage, 'stale.txt')));
});

test('buildVersionRc emits ProductVersion and numeric tuple, rejects unsafe versions', () => {
  const rc = buildVersionRc('0.1.9803');
  assert.match(rc, /PRODUCTVERSION 0,1,9803,0/);
  assert.match(rc, /VALUE "ProductVersion", "0\.1\.9803"/);
  assert.throws(() => buildVersionRc('0.1.9803" bad'));
  assert.throws(() => buildVersionRc('../../evil'));
  assert.throws(() => assertSafeVersion('1.2'));
});

test('SDK rc.exe search uses numeric version sort and stage safety checks hold', (t) => {
  const tmp = makeTempDir(t);
  const sdkRoot = path.join(tmp, 'kits', '10', 'bin');
  for (const ver of ['10.0.1.0', '10.0.19041.0', '10.0.22621.0']) {
    fs.mkdirSync(path.join(sdkRoot, ver, 'x64'), { recursive: true });
    fs.writeFileSync(path.join(sdkRoot, ver, 'x64', 'rc.exe'), '');
  }
  assert.ok(compareSdkVersions('10.0.22621.0', '10.0.9999.0') > 0);
  const found = findResourceCompiler(
    { WindowsSdkBinPath: sdkRoot },
    { existsSync: fs.existsSync, readdirSync: fs.readdirSync },
  );
  assert.equal(path.basename(path.dirname(found)), 'x64');
  assert.ok(found.includes('10.0.22621.0'));

  const appDir = path.join(tmp, 'app');
  writeFakeApp(appDir, 'x');
  assert.throws(() => assertSafeStageDir(appDir, appDir, { tmpdir: tmp, caseInsensitive: false }));
  assert.throws(() => assertSafeStageDir(appDir, tmp, { tmpdir: tmp, caseInsensitive: false }));
  assert.throws(() =>
    assertSafeStageDir(appDir, '/etc/stage-unsafe', { tmpdir: tmp, caseInsensitive: false }),
  );
  const okStage = path.join(tmp, 'safe-stage');
  assert.equal(
    assertSafeStageDir(appDir, okStage, { tmpdir: tmp, caseInsensitive: false }),
    okStage,
  );

  assert.deepEqual(parseStageArgs(['--app-dir', '/a', '--stage-dir', '/s', '--version', '0.1.2']), {
    appDir: '/a',
    stageDir: '/s',
    version: '0.1.2',
  });
  assert.throws(() => parseStageArgs(['--app-dir', '/a']));
});

test('resolveWindowsSdkIncludeDirs derives um, shared, and ucrt from versioned rc.exe and merges INCLUDE', (t) => {
  const tmp = makeTempDir(t);
  const kitRoot = path.join(tmp, 'Windows Kits', '10');
  const rcExe = path.join(kitRoot, 'bin', '10.0.26100.0', 'x64', 'rc.exe');
  fs.mkdirSync(path.dirname(rcExe), { recursive: true });
  fs.writeFileSync(rcExe, '');
  const umDir = path.join(kitRoot, 'Include', '10.0.26100.0', 'um');
  const sharedDir = path.join(kitRoot, 'Include', '10.0.26100.0', 'shared');
  const extraDir = path.join(tmp, 'extra-inc');
  fs.mkdirSync(umDir, { recursive: true });
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });

  const dirs = resolveWindowsSdkIncludeDirs(
    rcExe,
    { INCLUDE: [extraDir, umDir, path.join(tmp, 'missing-dir'), ''].join(';') },
    { existsSync: fs.existsSync, readdirSync: fs.readdirSync },
  );
  assert.deepEqual(dirs, [umDir, sharedDir, extraDir]);
});

test('resolveWindowsSdkIncludeDirs falls back to highest Include version when rc.exe is unversioned', (t) => {
  const tmp = makeTempDir(t);
  const kitRoot = path.join(tmp, 'Windows Kits', '10');
  const rcExe = path.join(kitRoot, 'bin', 'rc.exe');
  fs.mkdirSync(path.dirname(rcExe), { recursive: true });
  fs.writeFileSync(rcExe, '');
  const oldUm = path.join(kitRoot, 'Include', '10.0.19041.0', 'um');
  const newUm = path.join(kitRoot, 'Include', '10.0.26100.0', 'um');
  const newShared = path.join(kitRoot, 'Include', '10.0.26100.0', 'shared');
  fs.mkdirSync(oldUm, { recursive: true });
  fs.mkdirSync(newUm, { recursive: true });
  fs.mkdirSync(newShared, { recursive: true });

  const dirs = resolveWindowsSdkIncludeDirs(
    rcExe,
    {},
    { existsSync: fs.existsSync, readdirSync: fs.readdirSync },
  );
  assert.deepEqual(dirs, [newUm, newShared]);
});

test('compileOuterLauncher forwards derived SDK include dirs to rc.exe before /fo', (t) => {
  const tmp = makeTempDir(t);
  const kitRoot = path.join(tmp, 'Windows Kits', '10');
  const rcExe = path.join(kitRoot, 'bin', '10.0.26100.0', 'x64', 'rc.exe');
  const umDir = path.join(kitRoot, 'Include', '10.0.26100.0', 'um');
  const sharedDir = path.join(kitRoot, 'Include', '10.0.26100.0', 'shared');
  const ucrtDir = path.join(kitRoot, 'Include', '10.0.26100.0', 'ucrt');
  for (const d of [path.dirname(rcExe), umDir, sharedDir, ucrtDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(rcExe, '');

  const calls = [];
  const outExe = path.join(tmp, 'out', 'Cairn.exe');
  const res = compileOuterLauncher({
    version: '0.1.9803',
    outExe,
    deps: {
      rcExe,
      rustc: 'fake-rustc',
      env: {},
      execFileSync(cmd, args) {
        calls.push({ cmd, args });
        if (cmd === 'fake-rustc') {
          fs.writeFileSync(outExe, 'MZfake-launcher-binary');
        }
        return '';
      },
    },
  });

  assert.equal(res.outExe, outExe);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, rcExe);
  assert.deepEqual(calls[0].args.slice(0, 7), [
    '/nologo',
    '/i',
    umDir,
    '/i',
    sharedDir,
    '/i',
    ucrtDir,
  ]);
  assert.equal(calls[0].args[7], '/fo');
  assert.ok(calls[0].args[8].endsWith('version.res'));
  assert.ok(calls[0].args[9].endsWith('version.rc'));
});
