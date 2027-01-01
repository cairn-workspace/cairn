import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertSafeStageDir,
  assertSafeVersion,
  buildIcoFromPng,
  buildVersionRc,
  compareSdkVersions,
  compileOuterLauncher,
  computeContentHashHex,
  findResourceCompiler,
  formatGenerationId,
  parseStageArgs,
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

function mockLauncherDeps(virtualIncludeDirs, env = {}) {
  const norm = (p) => String(p).replaceAll('\\', '/').toLowerCase();
  const vset = new Set(virtualIncludeDirs.map(norm));
  const calls = [];
  const deps = {
    rcExe: 'C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\x64\\rc.exe',
    rustc: 'rustc',
    env,
    existsSync: (p) => vset.has(norm(p)),
    execFileSync: (cmd, args) => {
      calls.push({ cmd, args: [...args] });
      if (cmd === 'rustc') {
        const oIdx = args.indexOf('-o');
        const outFile = args[oIdx + 1];
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        const buf = Buffer.alloc(2048);
        buf.write('MZ', 0, 'ascii');
        fs.writeFileSync(outFile, buf);
      }
      return '';
    },
  };
  return { deps, calls };
}

test('compileOuterLauncher passes derived SDK /i include dirs to rc.exe when shell INCLUDE is empty', (t) => {
  const tmp = makeTempDir(t);
  const um = 'C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\um';
  const shared = 'C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\shared';
  const ucrt = 'C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\ucrt';
  const { deps, calls } = mockLauncherDeps([um, shared, ucrt], {});
  const outExe = path.join(tmp, 'outer-launcher.exe');
  const res = compileOuterLauncher({ version: '0.1.9999', outExe, deps });
  assert.equal(res.outExe, outExe);
  assert.ok(res.size > 0 && res.size <= 3 * 1024 * 1024);
  assert.equal(fs.readFileSync(outExe).subarray(0, 2).toString('ascii'), 'MZ');

  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, deps.rcExe);
  assert.equal(calls[1].cmd, 'rustc');
  const rcArgs = calls[0].args;
  const incArgs = rcArgs
    .filter((a) => a.startsWith('/i'))
    .map((a) => a.slice(2).replaceAll('\\', '/').toLowerCase());
  const norm = (p) => p.replaceAll('\\', '/').toLowerCase();
  assert.ok(incArgs.includes(norm(um)), `missing /i um in rc args: ${JSON.stringify(rcArgs)}`);
  assert.ok(
    incArgs.includes(norm(shared)),
    `missing /i shared in rc args: ${JSON.stringify(rcArgs)}`,
  );
  assert.ok(incArgs.includes(norm(ucrt)), `missing /i ucrt in rc args: ${JSON.stringify(rcArgs)}`);
  const resIdx = rcArgs.indexOf('/fo');
  assert.ok(resIdx > 0, `rc /fo argument missing: ${JSON.stringify(rcArgs)}`);
});

test('compileOuterLauncher skips absent SDK dirs, merges INCLUDE without duplicates, and links .res', (t) => {
  const tmp = makeTempDir(t);
  const um = 'C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\um';
  const shared = 'C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\shared';
  const extra = 'D:\\CustomSdk\\extra-include';
  const { deps, calls } = mockLauncherDeps([um, shared, extra], { INCLUDE: `${extra};${um}` });
  const outExe = path.join(tmp, 'outer-2.exe');
  compileOuterLauncher({ version: '0.1.10000', outExe, deps });
  const rcArgs = calls[0].args;
  const incArgs = rcArgs
    .filter((a) => a.startsWith('/i'))
    .map((a) => a.slice(2).replaceAll('\\', '/').toLowerCase());
  const norm = (p) => p.replaceAll('\\', '/').toLowerCase();
  assert.ok(incArgs.includes(norm(um)));
  assert.ok(incArgs.includes(norm(shared)));
  assert.ok(incArgs.includes(norm(extra)));
  assert.ok(
    !incArgs.some((x) => x.endsWith('/ucrt')),
    `ucrt should be omitted when directory is absent: ${JSON.stringify(incArgs)}`,
  );
  assert.equal(
    new Set(incArgs).size,
    incArgs.length,
    `duplicate /i entries: ${JSON.stringify(incArgs)}`,
  );
  const rsArgs = calls[1].args;
  assert.ok(
    rsArgs.some(
      (a) => a.startsWith('-C') || a.startsWith('link-arg=') || String(a).startsWith('link-arg='),
    ),
    `rustc args missing link-arg: ${JSON.stringify(rsArgs)}`,
  );
  assert.ok(
    rsArgs.some((a) => String(a).includes('version.res')),
    `rustc args missing .res resource link: ${JSON.stringify(rsArgs)}`,
  );
});

test('formatGenerationId enforces version charset, length cap, leading dot/dash, and Windows reserved LPT/COM stems', () => {
  const hash = '0123456789abcdef0123456789abcdef';
  assert.throws(() => formatGenerationId('', hash), /invalid version/);
  assert.throws(() => formatGenerationId('   ', hash), /invalid version/);
  assert.throws(() => formatGenerationId('1.0/../../evil', hash), /invalid version/);
  assert.throws(() => formatGenerationId('1.0 beta', hash), /invalid version/);

  const maxAllowed = formatGenerationId('1'.repeat(103), hash);
  assert.equal(maxAllowed.length, 120);
  assert.throws(() => formatGenerationId('1'.repeat(104), hash), /unsafe generation id/);
  assert.throws(() => formatGenerationId('.1.0.0', hash), /unsafe generation id/);
  assert.throws(() => formatGenerationId('-1.0.0', hash), /unsafe generation id/);
  assert.throws(() => formatGenerationId('LPT1.0.0', hash), /unsafe generation id/);
  assert.throws(() => formatGenerationId('COM1.0.0', hash), /unsafe generation id/);
});

test('compileOuterLauncher handles forward-slash Windows drive rc.exe and WindowsSdkVersion env fallback', (t) => {
  const tmp = makeTempDir(t);
  const umFwd = 'C:/Program Files (x86)/Windows Kits/10/Include/10.0.26100.0/um';
  const { deps: fwdDeps, calls: fwdCalls } = mockLauncherDeps([umFwd]);
  fwdDeps.rcExe = 'C:/Program Files (x86)/Windows Kits/10/bin/10.0.26100.0/x64/rc.exe';
  compileOuterLauncher({ version: '0.1.10001', outExe: path.join(tmp, 'fwd.exe'), deps: fwdDeps });
  const fwdInc = fwdCalls[0].args
    .filter((a) => a.startsWith('/i'))
    .map((a) => a.slice(2).replaceAll('\\', '/').toLowerCase());
  assert.ok(
    fwdInc.includes(umFwd.toLowerCase()),
    `expected forward-slash Windows SDK include in ${JSON.stringify(fwdInc)}`,
  );

  const fallbackUm = 'C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.22621.0\\um';
  const { deps: envDeps, calls: envCalls } = mockLauncherDeps([fallbackUm], {
    WindowsSdkVersion: '10.0.22621.0\\',
  });
  compileOuterLauncher({ version: '0.1.10002', outExe: path.join(tmp, 'env.exe'), deps: envDeps });
  const envInc = envCalls[0].args
    .filter((a) => a.startsWith('/i'))
    .map((a) => a.slice(2).replaceAll('\\', '/').toLowerCase());
  assert.ok(envInc.includes(fallbackUm.replaceAll('\\', '/').toLowerCase()));

  const customRcDir = 'D:\\Tools\\CustomRc';
  const customUm = `${customRcDir}\\Include\\10.0.22621.0\\um`;
  const { deps: customDeps, calls: customCalls } = mockLauncherDeps([customUm], {
    WindowsSdkVersion: '10.0.22621.0',
  });
  customDeps.rcExe = `${customRcDir}\\rc.exe`;
  compileOuterLauncher({
    version: '0.1.10003',
    outExe: path.join(tmp, 'custom.exe'),
    deps: customDeps,
  });
  const customInc = customCalls[0].args
    .filter((a) => a.startsWith('/i'))
    .map((a) => a.slice(2).replaceAll('\\', '/').toLowerCase());
  assert.ok(customInc.includes(customUm.replaceAll('\\', '/').toLowerCase()));
});

test('assertSafeStageDir respects platform default case sensitivity when caseInsensitive option is omitted', (t) => {
  const tmp = makeTempDir(t);
  const appDir = path.join(tmp, 'CairnApp');
  const diffCaseStage = path.join(tmp, 'cairnapp');
  if (process.platform === 'win32') {
    assert.throws(
      () => assertSafeStageDir(appDir, diffCaseStage, { tmpdir: tmp }),
      /must not equal or contain/,
    );
  } else {
    assert.equal(
      assertSafeStageDir(appDir, diffCaseStage, { tmpdir: tmp }),
      path.resolve(diffCaseStage),
    );
  }
});

test('buildVersionRc embeds IDI_ICON1 icon resource and escapes Windows paths', () => {
  const rcDefault = buildVersionRc('0.1.9803');
  assert.match(rcDefault, /^#define IDI_ICON1 1$/m);
  assert.match(rcDefault, /^IDI_ICON1 ICON "icon\.ico"$/m);

  const rcWin = buildVersionRc('0.1.9803', { iconPath: 'C:\\temp\\cairn\\icon.ico' });
  assert.match(rcWin, /^IDI_ICON1 ICON "C:\\\\temp\\\\cairn\\\\icon\.ico"$/m);

  assert.throws(() => buildVersionRc('0.1.9803', { iconPath: 'bad"path.ico' }));
  assert.throws(() => buildVersionRc('0.1.9803', { iconPath: 'bad\npath.ico' }));
});

test('buildIcoFromPng builds a multi-size PNG-in-ICO from apps/nsh/assets/icon.png and compileOuterLauncher stages icon.ico', (t) => {
  const pngPath = path.resolve(import.meta.dirname, '../../apps/nsh/assets/icon.png');
  const ico = buildIcoFromPng(fs.readFileSync(pngPath));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  const count = ico.readUInt16LE(4);
  assert.equal(count, 4);
  const widths = [];
  for (let i = 0; i < count; i += 1) {
    const base = 6 + i * 16;
    const w = ico[base] === 0 ? 256 : ico[base];
    const h = ico[base + 1] === 0 ? 256 : ico[base + 1];
    assert.equal(w, h);
    widths.push(w);
    const size = ico.readUInt32LE(base + 8);
    const offset = ico.readUInt32LE(base + 12);
    assert.ok(size > 8 && offset + size <= ico.length);
    assert.deepEqual(
      ico.subarray(offset, offset + 8),
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    );
  }
  assert.deepEqual(widths, [16, 32, 48, 256]);

  const tmp = makeTempDir(t);
  const um = 'C:\\Program Files (x86)\\Windows Kits\\10\\Include\\10.0.26100.0\\um';
  let capturedRc = '';
  let capturedIcoSize = 0;
  const { deps } = mockLauncherDeps([um], {});
  const origExec = deps.execFileSync;
  deps.execFileSync = (cmd, args) => {
    if (cmd === deps.rcExe) {
      const rcFile = args[args.length - 1];
      capturedRc = fs.readFileSync(rcFile, 'utf8');
      const icoFile = path.join(path.dirname(rcFile), 'icon.ico');
      assert.ok(fs.existsSync(icoFile), 'icon.ico must be staged next to version.rc');
      capturedIcoSize = fs.statSync(icoFile).size;
    }
    return origExec(cmd, args);
  };
  compileOuterLauncher({ version: '0.1.9999', outExe: path.join(tmp, 'outer.exe'), deps });
  assert.match(capturedRc, /^IDI_ICON1 ICON ".*icon\.ico"$/m);
  assert.ok(capturedIcoSize > 100);
});
