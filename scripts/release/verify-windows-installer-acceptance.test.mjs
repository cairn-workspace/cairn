import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as installerExports from './verify-windows-installer-acceptance.mjs';
import {
  buildInnoInstallArgs,
  buildInnoUninstallArgs,
  classifyInstallerAcceptance,
  isStrictChildPath,
  parseInstallerAcceptanceArgs,
  REQUIRED_INSTALLER_CHECKS,
  runInstallerAcceptance,
} from './verify-windows-installer-acceptance.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeTempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-inno-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSim(t, overrides = {}) {
  const root = makeTempRoot(t);
  const setupExe = path.join(root, 'candidate', 'Cairn-0.1.10044-windows-x86_64-setup.exe');
  const workDir = path.join(root, 'work');
  fs.mkdirSync(path.dirname(setupExe), { recursive: true });
  fs.writeFileSync(setupExe, 'fake-installer-bytes');

  const state = {
    keyExists: Boolean(overrides.preexistingKey),
    shortcuts: ['C:\\StartMenu\\Existing.lnk'],
    procs: new Map(),
    calls: [],
    launched: [],
    clock: 1_000_000,
    keyAfterInstall: true,
    leaveKeyAfterUninstall: false,
    leaveExeAfterUninstall: false,
    leaveShortcutAfterUninstall: false,
    failInstall: false,
    refuseGracefulClose: false,
    crashAfterMs: null,
    productVersion: '0.1.10044.0',
    asyncUninstallerSelfDeleteMs: 0,
    keepUninstallerForever: false,
    throwOnProcQuery: false,
    versionedInner: false,
    closeCalls: [],
    innerPid: null,
    innerQuitOnClose: false,
    ...overrides,
  };

  const opts = parseInstallerAcceptanceArgs(
    ['--setup-exe', setupExe, '--work-dir', workDir, ...(overrides.extraArgs ?? [])],
    { platform: 'darwin' },
  );

  const fakeRun = (cmd, args) => {
    state.calls.push({ cmd, args });
    if (cmd === 'taskkill') {
      const pid = Number(args[args.length - 1]);
      state.procs.delete(pid);
      return { status: 0, stdout: '', stderr: '' };
    }
    if (cmd !== 'powershell.exe') {
      if (cmd === opts.setupExe) {
        if (state.failInstall) throw new Error('setup.exe exited with 1');
        fs.mkdirSync(opts.installDir, { recursive: true });
        fs.writeFileSync(path.join(opts.installDir, 'Cairn.exe'), 'app-exe');
        fs.writeFileSync(path.join(opts.installDir, 'unins000.exe'), 'uninst-exe');
        state.keyExists = state.keyAfterInstall;
        return { status: 0, stdout: '', stderr: '' };
      }
      if (path.basename(cmd) === 'unins000.exe' || cmd.endsWith('unins000.exe')) {
        if (state.failInstall && overrides.uninstallFailsWhenInstallFailed) {
          throw new Error('unins000.exe exited with 1');
        }
        if (!state.leaveExeAfterUninstall) {
          fs.rmSync(path.join(opts.installDir, 'Cairn.exe'), { force: true });
        }
        state.uninstallerRanAt = state.clock;
        if (state.asyncUninstallerSelfDeleteMs === 0 && !state.keepUninstallerForever) {
          fs.rmSync(path.join(opts.installDir, 'unins000.exe'), { force: true });
        }
        if (!state.leaveKeyAfterUninstall) state.keyExists = false;
        if (!state.leaveShortcutAfterUninstall) {
          state.shortcuts = state.shortcuts.filter((s) => !s.endsWith('Cairn.lnk'));
        } else {
          state.shortcuts.push('C:\\StartMenu\\Cairn.lnk');
        }
        return { status: 0, stdout: '', stderr: '' };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    }
    const script = args[args.length - 1] ?? '';
    if (script.includes('Get-CimInstance Win32_Process')) {
      if (state.throwOnProcQuery) throw new Error('powershell CIM query failed');
      const alive = [...state.procs.values()].filter((p) => p.alive);
      return {
        status: 0,
        stdout: alive.length
          ? JSON.stringify(alive.map((p) => ({ ProcessId: p.pid, ExecutablePath: p.exePath })))
          : '',
        stderr: '',
      };
    }
    if (script.includes("Get-ChildItem -Path $d -Filter 'Cairn.lnk'")) {
      return { status: 0, stdout: state.shortcuts.join('\n'), stderr: '' };
    }
    if (script.includes('VersionInfo.ProductVersion')) {
      return { status: 0, stdout: state.productVersion, stderr: '' };
    }
    if (script.includes('Get-ItemProperty')) {
      return {
        status: 0,
        stdout: state.keyExists ? `"${path.join(opts.installDir, 'Cairn.exe')}" "%1"` : '',
        stderr: '',
      };
    }
    if (script.includes('Test-Path')) {
      return { status: 0, stdout: state.keyExists ? 'yes\n' : 'no\n', stderr: '' };
    }
    throw new Error(`Unexpected powershell script: ${script}`);
  };

  const deps = {
    platform: 'win32',
    runCommand: fakeRun,
    now: () => state.clock,
    sleep: async (ms) => {
      const before = state.clock;
      state.clock += ms;
      if (
        state.uninstallerRanAt !== undefined &&
        !state.keepUninstallerForever &&
        state.asyncUninstallerSelfDeleteMs > 0 &&
        state.clock - state.uninstallerRanAt >= state.asyncUninstallerSelfDeleteMs
      ) {
        fs.rmSync(path.join(opts.installDir, 'unins000.exe'), { force: true });
      }
      if (
        state.crashAfterMs !== null &&
        before - 1_000_000 < state.crashAfterMs &&
        state.clock - 1_000_000 >= state.crashAfterMs
      ) {
        for (const p of state.procs.values()) {
          if (p.isMain) {
            p.alive = false;
            p.child?.emit('exit', 1, null);
          }
        }
      }
    },
    isPidAlive: (pid) => Boolean(state.procs.get(pid)?.alive),
    queryInstallProcesses: () =>
      [...state.procs.values()]
        .filter((p) => p.alive && p.underInstall)
        .map((p) => ({ pid: p.pid, exePath: path.join(opts.installDir, 'Cairn.exe') })),
    spawnInstalledApp: (exePath, info) => {
      const cfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/nsh/nsh.json'), 'utf8'));
      const seedPath = path.join(info.env.APPDATA, cfg.id, 'storage.json');
      let quitOnClose = false;
      if (fs.existsSync(seedPath)) {
        try {
          const data = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
          quitOnClose = data['cairn.close-behavior.v1'] === 'quit';
        } catch {
          quitOnClose = false;
        }
      }
      state.innerQuitOnClose = quitOnClose;
      const child = new EventEmitter();
      child.pid = 7001;
      state.procs.set(child.pid, {
        pid: child.pid,
        alive: true,
        underInstall: true,
        isMain: true,
        child,
        exePath: path.join(opts.installDir, 'Cairn.exe'),
      });
      if (state.versionedInner) {
        state.innerPid = 7002;
        state.procs.set(7002, {
          pid: 7002,
          alive: true,
          underInstall: true,
          isInner: true,
          isMain: false,
          exePath: path.join(opts.installDir, 'versions', '1', 'Cairn.exe'),
        });
      }
      state.launched.push({ exePath, ...info });
      return child;
    },
    gracefulCloseProcesses: async (pids) => {
      state.closeCalls.push([...pids]);
      if (state.refuseGracefulClose) {
        return { allExited: false, remainingPids: pids, attempts: ['close-main-window'] };
      }
      const closedByWmClose = new Set(pids);
      if (state.innerPid !== null && pids.includes(7001)) {
        closedByWmClose.add(state.innerPid);
      }
      for (const targetPid of closedByWmClose) {
        const proc = state.procs.get(targetPid);
        if (!proc?.alive) continue;
        if (proc.isInner) {
          if (state.innerQuitOnClose) {
            proc.alive = false;
            for (const p of state.procs.values()) {
              if (p.isMain) {
                p.alive = false;
                p.child?.emit('exit', 0, null);
              }
            }
          }
        } else {
          proc.alive = false;
          proc.child?.emit('exit', 0, null);
        }
      }
      const remainingPids = pids.filter((pid) => state.procs.get(pid)?.alive);
      return {
        allExited: remainingPids.length === 0,
        remainingPids,
        attempts: ['close-main-window'],
      };
    },
  };

  return { root, opts, state, deps, setupExe, workDir };
}

test('isStrictChildPath enforces strict subdirectory boundaries and Windows case-insensitivity', () => {
  assert.equal(isStrictChildPath('C:\\work', 'C:\\work\\install', true), true);
  assert.equal(isStrictChildPath('C:\\work', 'c:\\WORK\\install\\sub', true), true);
  assert.equal(isStrictChildPath('C:\\work', 'C:\\work', true), false);
  assert.equal(isStrictChildPath('C:\\work', 'C:\\work-evil\\install', true), false);
  assert.equal(isStrictChildPath('C:\\work', 'C:\\other', true), false);
});

test('Inno argument builders use silent non-rebooting flags and explicit isolated DIR', () => {
  const args = buildInnoInstallArgs('/tmp/x/work/install');
  assert.ok(args.includes('/VERYSILENT'));
  assert.ok(args.includes('/NORESTART'));
  assert.ok(args.some((a) => a.startsWith('/DIR=')));
  assert.ok(!args.includes('/FORCE'));
  const un = buildInnoUninstallArgs();
  assert.ok(un.includes('/VERYSILENT') && un.includes('/NORESTART'));
});

test('parseInstallerAcceptanceArgs rejects unsafe work/install paths and sub-floor observation times', (t) => {
  const root = makeTempRoot(t);
  assert.throws(
    () => parseInstallerAcceptanceArgs([], { platform: 'darwin' }),
    /Missing --setup-exe/,
  );
  assert.throws(
    () =>
      parseInstallerAcceptanceArgs(
        ['--setup-exe', path.join(root, 'a-setup.exe'), '--work-dir', root, '--install-dir', root],
        { platform: 'darwin' },
      ),
    /strict subdirectory/,
  );
  assert.throws(
    () =>
      parseInstallerAcceptanceArgs(
        ['--setup-exe', path.join(root, 'a-setup.exe'), '--work-dir', path.parse(root).root],
        { platform: 'darwin' },
      ),
    /filesystem root/,
  );
  assert.throws(
    () =>
      parseInstallerAcceptanceArgs(
        [
          '--setup-exe',
          path.join(root, 'a-setup.exe'),
          '--work-dir',
          root,
          '--boot-observe-ms',
          '0',
        ],
        { platform: 'darwin' },
      ),
    /bootObserveMs/,
  );
});

test('classifyInstallerAcceptance is fail-closed on missing steps and non-ok entries', () => {
  const full = REQUIRED_INSTALLER_CHECKS.map((name) => ({ name, ok: true }));
  assert.equal(classifyInstallerAcceptance(full).passed, true);
  const missing = classifyInstallerAcceptance(full.slice(0, 6));
  assert.equal(missing.passed, false);
  assert.deepEqual(missing.missingChecks, [REQUIRED_INSTALLER_CHECKS[6]]);
  const bad = full.map((c) => (c.name === 'clean-after-uninstall' ? { ...c, ok: false } : c));
  assert.equal(classifyInstallerAcceptance(bad).passed, false);
});

test('happy path installs, boots isolated, closes gracefully and uninstalls without any force-kill', async (t) => {
  const { opts, state, deps } = makeSim(t, { extraArgs: ['--expect-version', '0.1.10044'] });
  const summary = await runInstallerAcceptance(opts, deps);
  assert.equal(summary.passed, true, JSON.stringify(summary));
  assert.equal(summary.checks.length, 7);
  assert.deepEqual(
    summary.checks.map((c) => c.name),
    [...REQUIRED_INSTALLER_CHECKS],
  );
  assert.equal(state.launched.length, 1);
  const launched = state.launched[0];
  assert.equal(launched.cwd, path.join(opts.workDir, 'launch-cwd'));
  assert.equal(launched.env.USERPROFILE, path.join(opts.workDir, 'user-profile'));
  assert.ok(!launched.env.USERPROFILE.startsWith(opts.installDir));
  const taskkills = state.calls.filter((c) => c.cmd === 'taskkill');
  assert.equal(taskkills.length, 0, 'passing run must never force-kill any process');
  assert.equal(state.keyExists, false);
  const saved = JSON.parse(fs.readFileSync(opts.reportJson, 'utf8'));
  assert.equal(saved.passed, true);
});

test('pre-existing protocol registry key aborts before running installer (never clobbers user state)', async (t) => {
  const { opts, state, deps } = makeSim(t, { preexistingKey: true });
  const summary = await runInstallerAcceptance(opts, deps);
  assert.equal(summary.passed, false);
  assert.equal(summary.checks.find((c) => c.name === 'preflight-clean-state').ok, false);
  assert.equal(
    state.calls.some((c) => c.cmd === opts.setupExe),
    false,
    'installer must never run',
  );
  assert.equal(state.launched.length, 0);
});

test('installer non-zero exit fails inno-silent-install and never launches app', async (t) => {
  const { opts, state, deps } = makeSim(t, { failInstall: true });
  const summary = await runInstallerAcceptance(opts, deps);
  assert.equal(summary.passed, false);
  assert.equal(summary.checks.find((c) => c.name === 'inno-silent-install').ok, false);
  assert.equal(state.launched.length, 0);
});

test('crash at 4s after launch fails first-boot check (longer than canary 3s check) and cleans up own pid', async (t) => {
  const { opts, deps } = makeSim(t, {
    crashAfterMs: 4_000,
    bootObserveMs: 15_000,
  });
  const summary = await runInstallerAcceptance(opts, deps);
  assert.equal(summary.passed, false);
  assert.equal(summary.checks.find((c) => c.name === 'first-boot-stays-alive').ok, false);
  assert.equal(summary.checks.find((c) => c.name === 'first-boot-stays-alive').exitDetail.code, 1);
});

test('refusing graceful close fails gate and skips uninstall while app is still alive', async (t) => {
  const { opts, state, deps } = makeSim(t, { refuseGracefulClose: true });
  const summary = await runInstallerAcceptance(opts, deps);
  assert.equal(summary.passed, false);
  assert.equal(summary.checks.find((c) => c.name === 'graceful-exit-without-force').ok, false);
  assert.equal(
    state.calls.some((c) => String(c.cmd).endsWith('unins000.exe')),
    false,
  );
  const forceKills = state.calls.filter((c) => c.cmd === 'taskkill');
  assert.equal(
    forceKills.length,
    1,
    'finally teardown kills only our spawned pid after failure recorded',
  );
  assert.deepEqual(forceKills[0].args, ['/T', '/F', '/PID', '7001']);
});

test('orphan process still under install after main exit fails no-leftover-processes-after-exit', async (t) => {
  const { opts, state, deps } = makeSim(t);
  const baseClose = deps.gracefulCloseProcesses;
  deps.gracefulCloseProcesses = async (pids, o) => {
    state.procs.set(8002, { pid: 8002, alive: true, underInstall: true });
    return baseClose(pids, o);
  };
  deps.queryInstallProcesses = () => {
    if (!state.procs.get(8002)?.alive) return [];
    return [{ pid: 8002, exePath: path.join(opts.installDir, 'Cairn.exe') }];
  };
  const summary = await runInstallerAcceptance(opts, deps);
  assert.equal(summary.passed, false);
  assert.equal(summary.checks.find((c) => c.name === 'no-leftover-processes-after-exit').ok, false);
});

test('uninstall leaving protocol key or shortcut behind fails clean-after-uninstall', async (t) => {
  const a = makeSim(t, { leaveKeyAfterUninstall: true });
  const ra = await runInstallerAcceptance(a.opts, a.deps);
  assert.equal(ra.passed, false);
  assert.equal(ra.checks.find((c) => c.name === 'inno-silent-uninstall').ok, true);
  assert.equal(ra.checks.find((c) => c.name === 'clean-after-uninstall').ok, false);

  const b = makeSim(t, { leaveShortcutAfterUninstall: true });
  const rb = await runInstallerAcceptance(b.opts, b.deps);
  assert.equal(rb.passed, false);
  assert.equal(rb.checks.find((c) => c.name === 'clean-after-uninstall').ok, false);
});

test('expectVersion mismatch fails even if process stays alive', async (t) => {
  const { opts, deps } = makeSim(t, {
    productVersion: '0.1.9000.0',
    extraArgs: ['--expect-version', '0.1.10044'],
  });
  const summary = await runInstallerAcceptance(opts, deps);
  assert.equal(summary.passed, false);
  const boot = summary.checks.find((c) => c.name === 'first-boot-stays-alive');
  assert.equal(boot.ok, false);
  assert.equal(boot.exitedDuringObserve, false);
  assert.equal(boot.productVersion, '0.1.9000.0');
});

test('PowerShell process query failure is fail-closed (never treated as zero leftover processes)', async (t) => {
  const { opts, deps } = makeSim(t);
  deps.queryInstallProcesses = undefined;
  // Inject platform win32 with custom runCommand failing on Win32_Process.
  const baseRun = deps.runCommand;
  deps.runCommand = (cmd, args, o) => {
    if ((args[args.length - 1] || '').includes('Get-CimInstance Win32_Process')) {
      throw new Error('CIM access denied');
    }
    return baseRun(cmd, args, o);
  };
  const summary = await runInstallerAcceptance(opts, deps);
  assert.equal(summary.passed, false);
  assert.ok(
    summary.checks.some(
      (c) => c.name === 'fatal-error' || (c.name === 'no-leftover-processes-after-exit' && !c.ok),
    ),
  );
});

test('real Inno async unins000.exe self-deletion after launcher returns is polled and passes', async (t) => {
  const { opts, deps } = makeSim(t, {
    asyncUninstallerSelfDeleteMs: 6_000,
  });
  const summary = await runInstallerAcceptance(opts, deps);
  assert.equal(summary.passed, true, JSON.stringify(summary));
  const un = summary.checks.find((c) => c.name === 'inno-silent-uninstall');
  assert.ok(un.settleObservedMs >= 6_000);
});

test('unins000.exe that never disappears within uninstallSettleMs fails closed after timeout', async (t) => {
  const { opts, deps } = makeSim(t, {
    keepUninstallerForever: true,
    extraArgs: ['--uninstall-settle-ms', '10000'],
  });
  const summary = await runInstallerAcceptance(opts, deps);
  assert.equal(summary.passed, false);
  const un = summary.checks.find((c) => c.name === 'inno-silent-uninstall');
  assert.equal(un.ok, false);
  assert.equal(un.uninstallerStillExists, true);
  assert.ok(un.settleObservedMs >= 10_000);
});

test('non-win32 platform is refused without allowNonWindows override', async () => {
  await assert.rejects(
    runInstallerAcceptance({ workDir: '/tmp/x', installDir: '/tmp/x/i' }, { platform: 'linux' }),
    /requires win32/,
  );
});

test('workflow and CI wiring gates Stable on Inno installer acceptance and blocking Windows native smoke', () => {
  const read = (p) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf8').replace(/\r\n/g, '\n');
  const nshBuild = read('.github/workflows/nsh-build.yml');
  const ci = read('.github/workflows/ci.yml');
  const block = (text, name) => {
    const start = text.indexOf(`\n  ${name}:\n`);
    assert.notEqual(start, -1, `missing job ${name}`);
    const rest = text.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
    return next === -1 ? rest : rest.slice(0, next + 1);
  };

  const verifyWin = block(nshBuild, 'verify-windows-upgrade');
  assert.doesNotMatch(verifyWin, /continue-on-error/);
  assert.match(verifyWin, /verify-windows-installer-acceptance\.mjs/);
  assert.ok(
    verifyWin.indexOf('verify-windows-installer-acceptance.mjs') <
      verifyWin.indexOf('Stamp release and run real Windows N-1 to N upgrade smoke'),
    'installer acceptance must run before upgrade smoke',
  );

  const shotWin = block(nshBuild, 'screenshots-windows');
  assert.doesNotMatch(shotWin, /continue-on-error/);
  const release = block(nshBuild, 'release');
  assert.match(release, /needs:\s*\[[^\]]*\bverify-windows-upgrade\b[^\]]*\]/);
  assert.match(release, /needs:\s*\[[^\]]*\bscreenshots-windows\b[^\]]*\]/);

  const verifyCore = block(ci, 'verify-core');
  assert.ok(verifyCore.includes('scripts/release/verify-windows-installer-acceptance.test.mjs'));

  const doc = read('docs/architecture/09-clients-realtime-and-local-first.md');
  assert.ok(doc.includes('verify-windows-installer-acceptance.mjs'));
});

test('prepare-windows-versioned-layout.test.mjs runs in verify-core through this suite', () => {
  const r = spawnSync(
    process.execPath,
    ['--test', path.join(REPO_ROOT, 'scripts/release/prepare-windows-versioned-layout.test.mjs')],
    { encoding: 'utf8', timeout: 60_000 },
  );
  assert.equal(
    r.status,
    0,
    `prepare-windows-versioned-layout.test.mjs failed (status=${r.status}):\n${String(r.stderr).slice(-4000)}\n${String(r.stdout).slice(-4000)}`,
  );
});

test('quit-on-close storage seed stays strictly under workDir and refuses runner profile dirs', (t) => {
  const root = makeTempRoot(t);
  const workDir = path.join(root, 'work');
  const env = {
    APPDATA: path.join(workDir, 'profile', 'Roaming'),
    LOCALAPPDATA: path.join(workDir, 'profile', 'Local'),
    USERPROFILE: path.join(workDir, 'profile', 'User'),
  };
  const appFolders = ['dev.cairn.nsh', 'Cairn'];
  const paths = installerExports.buildQuitOnCloseStoragePaths({ workDir, env, appFolders });
  assert.ok(paths.length >= 4, `expected candidate storage.json paths, got ${paths.length}`);
  for (const file of paths) {
    assert.ok(isStrictChildPath(workDir, file, false), `${file} must stay under workDir`);
    assert.equal(path.basename(file), 'storage.json');
  }
  assert.ok(paths.includes(path.join(env.APPDATA, 'dev.cairn.nsh', 'storage.json')));

  const outsideDir = path.join(root, 'outside-appdata', 'dev.cairn.nsh');
  const outsideFile = path.join(outsideDir, 'storage.json');
  const outsideEnv = { ...env, APPDATA: path.join(root, 'outside-appdata') };
  assert.throws(
    () => installerExports.buildQuitOnCloseStoragePaths({ workDir, env: outsideEnv, appFolders }),
    /outside workDir/,
  );
  assert.throws(
    () => installerExports.seedQuitOnCloseStorage({ workDir, env: outsideEnv, appFolders }),
    /outside workDir/,
  );
  assert.equal(fs.existsSync(outsideFile), false, 'must never write outside workDir');

  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(outsideFile, JSON.stringify({ keep: 'me' }));
  const written = installerExports.seedQuitOnCloseStorage({ workDir, env, appFolders });
  assert.ok(written.length >= 4);
  const sample = path.join(env.APPDATA, 'dev.cairn.nsh', 'storage.json');
  const parsed = JSON.parse(fs.readFileSync(sample, 'utf8'));
  assert.equal(parsed[installerExports.CLOSE_BEHAVIOR_STORAGE_KEY], 'quit');
  assert.equal(installerExports.CLOSE_BEHAVIOR_STORAGE_KEY, 'cairn.close-behavior.v1');
  const storageKeysTs = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/nsh/src/lib/storage-keys.ts'),
    'utf8',
  );
  assert.ok(
    storageKeysTs.includes(`CLOSE_BEHAVIOR: "${installerExports.CLOSE_BEHAVIOR_STORAGE_KEY}"`),
    'seeded storage key must match apps/nsh/src/lib/storage-keys.ts CLOSE_BEHAVIOR',
  );
});

test('versioned outer+inner install quits on WM_CLOSE with seeded quit behavior and uninstalls', async (t) => {
  const { opts, state, deps } = makeSim(t, { versionedInner: true });
  const summary = await runInstallerAcceptance(opts, deps);
  assert.equal(
    summary.passed,
    true,
    `expected all 7 checks to pass, failed=${JSON.stringify(summary.failedChecks)} reason=${summary.failureReason}`,
  );
  assert.equal(summary.checks.length, 7);
  assert.ok(
    state.closeCalls.some((pids) => pids.includes(7001) && pids.includes(7002)),
    `closeGracefully must target both outer and inner PIDs, got ${JSON.stringify(state.closeCalls)}`,
  );
  const launchEnv = state.launched[0].env;
  assert.ok(isStrictChildPath(opts.workDir, launchEnv.APPDATA, false));
  assert.ok(isStrictChildPath(opts.workDir, launchEnv.USERPROFILE, false));
  const cfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/nsh/nsh.json'), 'utf8'));
  const seeded = JSON.parse(
    fs.readFileSync(path.join(launchEnv.APPDATA, cfg.id, 'storage.json'), 'utf8'),
  );
  assert.equal(seeded['cairn.close-behavior.v1'], 'quit');
});

test('simulation guard: without close-on-quit seed WM_CLOSE leaves tray-minimized inner alive', async (t) => {
  const { state, deps } = makeSim(t, { versionedInner: true });
  await deps.spawnInstalledApp('C:\\install\\Cairn.exe', {
    cwd: 'C:\\work',
    env: { APPDATA: 'C:\\nonexistent-seed' },
    logPath: '/tmp/unused-sim.log',
  });
  assert.equal(state.innerQuitOnClose, false);
  const closeRes = await deps.gracefulCloseProcesses([7001, 7002], { timeoutMs: 1000 });
  assert.equal(closeRes.allExited, false);
  assert.equal(state.procs.get(7002).alive, true);
});

test('nsh workflows checking out an older decide SHA fetch Windows verification tooling from github.sha (#7919)', () => {
  const workflowsDir = path.join(REPO_ROOT, '.github/workflows');
  const checked = [];
  for (const name of fs.readdirSync(workflowsDir)) {
    if (!name.startsWith('nsh-') || !name.endsWith('.yml')) continue;
    const text = fs.readFileSync(path.join(workflowsDir, name), 'utf8').replace(/\r\n/g, '\n');
    const start = text.indexOf('\n  verify-windows-upgrade:\n');
    if (start === -1) continue;
    const rest = text.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
    const job = next === -1 ? rest : rest.slice(0, next + 1);
    if (!/needs\.decide\.outputs\.sha/.test(job)) continue;
    checked.push(name);
    for (const script of [
      'scripts/release/verify-windows-installer-acceptance.mjs',
      'scripts/release/verify-windows-update-smoke.mjs',
    ]) {
      if (!job.includes(script)) continue;
      const escaped = script.replaceAll('/', '\\/').replaceAll('.', '\\.');
      assert.match(
        job,
        new RegExp(
          `ref:\\s*\\$\\{\\{\\s*github\\.sha\\s*\\}\\}[\\s\\S]*?path:\\s*\\.ci-release-tools[\\s\\S]*?sparse-checkout:[\\s\\S]*?apps\\/nsh\\/nsh\\.json[\\s\\S]*?${escaped}`,
        ),
        `${name} verify-windows-upgrade must sparse-checkout apps/nsh/nsh.json and ${script} at github.sha into .ci-release-tools so an older decide SHA cannot fail with MODULE_NOT_FOUND`,
      );
      assert.equal(
        new RegExp(`node\\s+${escaped}`).test(job),
        false,
        `${name} verify-windows-upgrade must not run ${script} directly from the older decide SHA checkout`,
      );
      assert.match(
        job,
        new RegExp(`node\\s+\\.ci-release-tools\\/${escaped}`),
        `${name} verify-windows-upgrade must execute .ci-release-tools/${script}`,
      );
    }
  }
  assert.ok(
    checked.length >= 2,
    `expected nsh-build.yml and nsh-canary.yml, got ${checked.join(', ')}`,
  );
});
