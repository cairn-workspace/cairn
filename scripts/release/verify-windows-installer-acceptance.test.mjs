import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildInnoInstallArgs,
  buildInnoUninstallArgs,
  classifyInstallerAcceptance,
  isStrictChildPath,
  parseInstallerAcceptanceArgs,
  REQUIRED_INSTALLER_CHECKS,
  runInstallerAcceptance,
  seedIsolatedCloseBehaviorStorage,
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
      const child = new EventEmitter();
      child.pid = 7001;
      state.procs.set(child.pid, {
        pid: child.pid,
        alive: true,
        underInstall: true,
        isMain: true,
        child,
      });
      state.launched.push({ exePath, ...info });
      return child;
    },
    gracefulCloseProcesses: async (pids) => {
      if (state.refuseGracefulClose) {
        return { allExited: false, remainingPids: pids, attempts: ['close-main-window'] };
      }
      for (const pid of pids) {
        const p = state.procs.get(pid);
        if (p) p.alive = false;
      }
      return { allExited: true, remainingPids: [], attempts: ['close-main-window'] };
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

test('seedIsolatedCloseBehaviorStorage seeds quit behavior strictly under workDir and rejects outside paths', (t) => {
  const root = makeTempRoot(t);
  const workDir = path.join(root, 'work');
  const appData = path.join(workDir, 'child-env', 'profile', 'Roaming');
  const localAppData = path.join(workDir, 'child-env', 'profile', 'Local');
  const userProfile = path.join(workDir, 'user-profile');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(userProfile, { recursive: true });

  const seeded = seedIsolatedCloseBehaviorStorage({
    workDir,
    env: { APPDATA: appData, LOCALAPPDATA: localAppData, USERPROFILE: userProfile },
    platform: 'win32',
  });

  const nshConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/nsh/nsh.json'), 'utf8'));
  const expectedFolders = [...new Set([nshConfig.id, nshConfig.name].filter(Boolean))];
  assert.ok(expectedFolders.includes('dev.cairn.nsh'));
  assert.ok(expectedFolders.includes('Cairn'));

  const expectedRoots = [
    appData,
    localAppData,
    path.join(userProfile, 'AppData', 'Roaming'),
    path.join(userProfile, 'AppData', 'Local'),
  ];
  assert.equal(seeded.length, expectedRoots.length * expectedFolders.length);
  for (const filePath of seeded) {
    assert.equal(isStrictChildPath(workDir, filePath, true), true);
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(parsed['cairn.close-behavior.v1'], 'quit');
  }
  for (const baseRoot of expectedRoots) {
    for (const folder of expectedFolders) {
      const target = path.join(baseRoot, folder, 'storage.json');
      assert.ok(seeded.includes(target), `missing seeded storage.json at ${target}`);
    }
  }

  const outsideDir = path.join(root, 'outside-appdata');
  fs.mkdirSync(outsideDir, { recursive: true });
  assert.throws(
    () =>
      seedIsolatedCloseBehaviorStorage({
        workDir,
        env: { APPDATA: outsideDir, LOCALAPPDATA: localAppData, USERPROFILE: userProfile },
        platform: 'win32',
      }),
    /strict subdirectory|outside workDir/i,
  );
  assert.equal(fs.existsSync(path.join(outsideDir, 'dev.cairn.nsh', 'storage.json')), false);
  assert.equal(fs.existsSync(path.join(outsideDir, 'Cairn', 'storage.json')), false);
});

test('two-process outer + inner lifecycle seeds quit storage and passes both PIDs to gracefulCloseProcesses', async (t) => {
  const { opts, state, deps } = makeSim(t);
  const innerPid = 7002;
  const innerExePath = path.join(opts.installDir, 'versions', '0.1.10101', 'Cairn.exe');
  const seenClosePids = [];

  deps.spawnInstalledApp = (exePath, info) => {
    const child = new EventEmitter();
    child.pid = 7001;
    state.procs.set(child.pid, {
      pid: child.pid,
      alive: true,
      underInstall: true,
      isMain: true,
      exePath,
      child,
    });
    state.procs.set(innerPid, {
      pid: innerPid,
      alive: true,
      underInstall: true,
      isMain: false,
      exePath: innerExePath,
    });
    state.launched.push({ exePath, ...info });
    return child;
  };

  deps.queryInstallProcesses = () =>
    [...state.procs.values()]
      .filter((p) => p.alive && p.underInstall)
      .map((p) => ({ pid: p.pid, exePath: p.exePath ?? path.join(opts.installDir, 'Cairn.exe') }));

  deps.gracefulCloseProcesses = async (pids) => {
    seenClosePids.push(...pids);
    const launchEnv = state.launched[0]?.env ?? {};
    const storagePath = path.join(launchEnv.APPDATA ?? '', 'dev.cairn.nsh', 'storage.json');
    const quitSeeded =
      fs.existsSync(storagePath) &&
      JSON.parse(fs.readFileSync(storagePath, 'utf8'))['cairn.close-behavior.v1'] === 'quit';
    if (!quitSeeded || !pids.includes(innerPid)) {
      return {
        allExited: false,
        remainingPids: [...state.procs.values()].filter((p) => p.alive).map((p) => p.pid),
        attempts: ['close-main-window', 'wm-close-taskkill'],
      };
    }
    for (const pid of pids) {
      const p = state.procs.get(pid);
      if (p) p.alive = false;
    }
    return { allExited: true, remainingPids: [], attempts: ['close-main-window'] };
  };

  const summary = await runInstallerAcceptance(opts, deps);
  assert.equal(summary.passed, true, JSON.stringify(summary));
  assert.ok(seenClosePids.includes(7001), 'outer PID must be passed to gracefulCloseProcesses');
  assert.ok(seenClosePids.includes(innerPid), 'inner PID must be passed to gracefulCloseProcesses');
  assert.equal(summary.checks.find((c) => c.name === 'graceful-exit-without-force')?.ok, true);
  assert.equal(summary.checks.find((c) => c.name === 'no-leftover-processes-after-exit')?.ok, true);
  assert.equal(summary.checks.find((c) => c.name === 'inno-silent-uninstall')?.ok, true);
  assert.equal(summary.checks.find((c) => c.name === 'clean-after-uninstall')?.ok, true);
});
