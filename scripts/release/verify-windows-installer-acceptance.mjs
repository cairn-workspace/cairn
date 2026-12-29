#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertPositivePid,
  buildIsolatedChildEnv,
  buildTeardownTaskkillArgs,
  gracefulCloseProcesses,
  isPidAlive,
  readLogTailSafe,
  runCommand,
  sleep,
} from './verify-windows-update-smoke.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..', '..');
const DEFAULT_NSH_CONFIG_PATH = path.join(REPO_ROOT, 'apps', 'nsh', 'nsh.json');
const CLOSE_BEHAVIOR_STORAGE_KEY = 'cairn.close-behavior.v1';
const CLOSE_BEHAVIOR_QUIT = 'quit';
const HKCU_CAIRN_KEY = 'HKCU:\\Software\\Classes\\cairn';

export const REQUIRED_INSTALLER_CHECKS = Object.freeze([
  'preflight-clean-state',
  'inno-silent-install',
  'first-boot-stays-alive',
  'graceful-exit-without-force',
  'no-leftover-processes-after-exit',
  'inno-silent-uninstall',
  'clean-after-uninstall',
]);

export const DEFAULT_INSTALLER_OPTIONS = Object.freeze({
  bootObserveMs: 15_000,
  gracefulCloseMs: 60_000,
  processDrainMs: 15_000,
  uninstallSettleMs: 30_000,
  installTimeoutMs: 240_000,
});

export function isStrictChildPath(parentDir, childPath, caseInsensitive = false) {
  if (!parentDir || !childPath) return false;
  const norm = (p) => {
    const r = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
    return caseInsensitive ? r.toLowerCase() : r;
  };
  const parent = norm(parentDir);
  const child = norm(childPath);
  return child.startsWith(`${parent}/`);
}

export function buildInnoInstallArgs(installDir) {
  if (typeof installDir !== 'string' || !installDir.trim()) {
    throw new Error('installDir is required for Inno install args');
  }
  return [
    '/VERYSILENT',
    '/NORESTART',
    '/SUPPRESSMSGBOXES',
    '/NOCANCEL',
    `/DIR=${path.resolve(installDir)}`,
  ];
}

export function buildInnoUninstallArgs() {
  return ['/VERYSILENT', '/NORESTART', '/SUPPRESSMSGBOXES', '/NOCANCEL'];
}

export function classifyInstallerAcceptance(checks) {
  const list = Array.isArray(checks) ? checks : [];
  const names = new Set(list.map((c) => c?.name));
  const missing = REQUIRED_INSTALLER_CHECKS.filter((name) => !names.has(name));
  const failed = list.filter((c) => c?.ok !== true).map((c) => c.name || 'unnamed');
  const passed = missing.length === 0 && failed.length === 0;
  return {
    passed,
    missingChecks: missing,
    failedChecks: failed,
    failureReason: passed
      ? null
      : missing.length > 0
        ? `Missing required acceptance steps: ${missing.join(', ')}`
        : `Failed acceptance steps: ${failed.join(', ')}`,
  };
}

export function parseInstallerAcceptanceArgs(argv, { platform = process.platform } = {}) {
  const opts = {
    setupExe: '',
    workDir: '',
    installDir: '',
    reportJson: '',
    expectVersion: '',
    ...DEFAULT_INSTALLER_OPTIONS,
  };
  const take = (flag) => {
    const value = argv.shift();
    if (value === undefined) throw new Error(`${flag} requires a value`);
    return value;
  };
  while (argv.length > 0) {
    const flag = argv.shift();
    switch (flag) {
      case '--setup-exe':
        opts.setupExe = take(flag);
        break;
      case '--work-dir':
        opts.workDir = take(flag);
        break;
      case '--install-dir':
        opts.installDir = take(flag);
        break;
      case '--report-json':
        opts.reportJson = take(flag);
        break;
      case '--expect-version':
        opts.expectVersion = take(flag);
        break;
      case '--boot-observe-ms':
        opts.bootObserveMs = Number(take(flag));
        break;
      case '--graceful-close-ms':
        opts.gracefulCloseMs = Number(take(flag));
        break;
      case '--process-drain-ms':
        opts.processDrainMs = Number(take(flag));
        break;
      case '--uninstall-settle-ms':
        opts.uninstallSettleMs = Number(take(flag));
        break;
      case '--install-timeout-ms':
        opts.installTimeoutMs = Number(take(flag));
        break;
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if (!opts.setupExe) throw new Error('Missing --setup-exe');
  if (!opts.workDir) throw new Error('Missing --work-dir');
  opts.workDir = path.resolve(opts.workDir);
  opts.installDir = path.resolve(opts.installDir || path.join(opts.workDir, 'install'));
  opts.reportJson = path.resolve(opts.reportJson || path.join(opts.workDir, 'summary.json'));
  if (opts.workDir === path.parse(opts.workDir).root) {
    throw new Error('Refusing filesystem root as --work-dir');
  }
  if (!isStrictChildPath(opts.workDir, opts.installDir, platform === 'win32')) {
    throw new Error(
      `--install-dir must be a strict subdirectory of --work-dir: ${opts.installDir}`,
    );
  }
  for (const [key, min] of [
    ['bootObserveMs', 1_000],
    ['gracefulCloseMs', 1_000],
    ['processDrainMs', 0],
    ['uninstallSettleMs', 1_000],
    ['installTimeoutMs', 1_000],
  ]) {
    if (!Number.isFinite(opts[key]) || opts[key] < min) {
      throw new Error(`Invalid --${key}=${opts[key]} (minimum ${min})`);
    }
  }
  return opts;
}

function readNshStorageFolderNames(nshConfigPath = DEFAULT_NSH_CONFIG_PATH) {
  const config = JSON.parse(fs.readFileSync(nshConfigPath, 'utf8'));
  const names = [];
  for (const raw of [config?.id, config?.name]) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed === '.' || trimmed === '..' || /[\\/]/.test(trimmed)) {
      throw new Error(`Invalid NSH storage folder name in nsh.json: ${trimmed}`);
    }
    if (!names.includes(trimmed)) names.push(trimmed);
  }
  if (names.length === 0) {
    throw new Error(`No valid id or name found in ${nshConfigPath}`);
  }
  return names;
}

export function seedIsolatedCloseBehaviorStorage({
  workDir,
  env,
  platform = process.platform,
  nshConfigPath = DEFAULT_NSH_CONFIG_PATH,
}) {
  if (!workDir || typeof workDir !== 'string') {
    throw new Error('workDir is required to seed isolated close-behavior storage');
  }
  const caseInsensitive = platform === 'win32';
  const resolvedWorkDir = path.resolve(workDir);
  const rawEnvRoots = [env?.APPDATA, env?.LOCALAPPDATA, env?.USERPROFILE].filter(
    (value) => typeof value === 'string' && value.trim() !== '',
  );
  if (rawEnvRoots.length === 0) {
    throw new Error(
      'Isolated env must define APPDATA, LOCALAPPDATA, or USERPROFILE inside workDir',
    );
  }
  for (const rawRoot of rawEnvRoots) {
    const resolvedRoot = path.resolve(rawRoot);
    if (!isStrictChildPath(resolvedWorkDir, resolvedRoot, caseInsensitive)) {
      throw new Error(
        `Refusing to seed storage.json outside workDir (must be a strict subdirectory): ${resolvedRoot}`,
      );
    }
  }
  const candidateRoots = [];
  if (typeof env?.APPDATA === 'string' && env.APPDATA.trim()) {
    candidateRoots.push(path.resolve(env.APPDATA));
  }
  if (typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()) {
    candidateRoots.push(path.resolve(env.LOCALAPPDATA));
  }
  if (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim()) {
    const profileRoot = path.resolve(env.USERPROFILE);
    candidateRoots.push(path.join(profileRoot, 'AppData', 'Roaming'));
    candidateRoots.push(path.join(profileRoot, 'AppData', 'Local'));
  }
  const folderNames = readNshStorageFolderNames(nshConfigPath);
  const targetFiles = [];
  const seen = new Set();
  for (const baseRoot of candidateRoots) {
    for (const folder of folderNames) {
      const targetFile = path.resolve(baseRoot, folder, 'storage.json');
      if (!isStrictChildPath(resolvedWorkDir, targetFile, caseInsensitive)) {
        throw new Error(
          `Refusing to seed storage.json outside workDir (must be a strict subdirectory): ${targetFile}`,
        );
      }
      const dedupeKey = caseInsensitive ? targetFile.toLowerCase() : targetFile;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        targetFiles.push(targetFile);
      }
    }
  }
  for (const targetFile of targetFiles) {
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    let existing = {};
    if (fs.existsSync(targetFile)) {
      const parsed = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    }
    const next = { ...existing, [CLOSE_BEHAVIOR_STORAGE_KEY]: CLOSE_BEHAVIOR_QUIT };
    fs.writeFileSync(targetFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  }
  return targetFiles;
}

export function spawnInstalledApp(exePath, { cwd, env, logPath }) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, 'a');
  const child = spawn(exePath, [], {
    cwd: path.resolve(cwd),
    env,
    stdio: ['ignore', logFd, logFd],
    windowsHide: false,
    detached: false,
  });
  fs.closeSync(logFd);
  return child;
}

function registryKeyExists(run) {
  const script = `if (Test-Path '${HKCU_CAIRN_KEY}') { 'yes' } else { 'no' }`;
  const res = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeoutMs: 20_000,
  });
  return (
    String(res.stdout ?? '')
      .trim()
      .toLowerCase() === 'yes'
  );
}

function readRegistryProtocolCommand(run) {
  const script =
    `$p = '${HKCU_CAIRN_KEY}\\shell\\open\\command'; ` +
    `if (Test-Path $p) { (Get-ItemProperty -Path $p -Name '(default)' -ErrorAction Stop).'(default)' }`;
  const res = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeoutMs: 20_000,
  });
  return String(res.stdout ?? '').trim();
}

function listShortcutSnapshot(run) {
  const script =
    `$d = Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'; ` +
    `if (Test-Path $d) { Get-ChildItem -Path $d -Filter 'Cairn.lnk' -Recurse -File | ForEach-Object { $_.FullName } }`;
  const res = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeoutMs: 20_000,
  });
  return String(res.stdout ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function exeProductVersion(exePath, run) {
  const script =
    '(Get-Item -LiteralPath $env:CAIRN_ACCEPT_EXE -ErrorAction Stop).VersionInfo.ProductVersion';
  const res = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeoutMs: 20_000,
    env: { ...process.env, CAIRN_ACCEPT_EXE: exePath },
  });
  return String(res.stdout ?? '').trim();
}

function queryInstallProcessesStrict(installDir, platform, run) {
  if (platform !== 'win32') return [];
  const resolved = path.resolve(installDir).replace(/'/g, "''");
  const script =
    `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and ` +
    `$_.ExecutablePath.StartsWith('${resolved}', [System.StringComparison]::OrdinalIgnoreCase) } | ` +
    'Select-Object ProcessId, ExecutablePath | ConvertTo-Json -Compress';
  const res = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeoutMs: 30_000,
  });
  const text = String(res.stdout ?? '').trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list
    .filter((item) => item && Number.isInteger(Number(item.ProcessId)))
    .map((item) => ({
      pid: Number(item.ProcessId),
      exePath: String(item.ExecutablePath ?? ''),
    }))
    .filter((item) => item.exePath && isStrictChildPath(installDir, item.exePath, true));
}

export async function runInstallerAcceptance(opts, deps = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32' && deps.allowNonWindows !== true) {
    throw new Error(`Installer acceptance requires win32 runner, got ${platform}`);
  }
  const run = deps.runCommand ?? runCommand;
  const spawnApp = deps.spawnInstalledApp ?? spawnInstalledApp;
  const closeGracefully = deps.gracefulCloseProcesses ?? gracefulCloseProcesses;
  const alive = deps.isPidAlive ?? isPidAlive;
  const sleepFn = deps.sleep ?? sleep;
  const now = deps.now ?? Date.now;
  const exists = deps.existsSync ?? fs.existsSync;
  const queryProcs =
    deps.queryInstallProcesses ?? ((dir) => queryInstallProcessesStrict(dir, platform, run));

  const checks = [];
  let child = null;
  let childExit = null;
  const logPath = path.join(opts.workDir, 'logs', 'installed-app.log');
  const launchCwd = path.join(opts.workDir, 'launch-cwd');
  fs.mkdirSync(launchCwd, { recursive: true });
  const exePath = path.join(opts.installDir, 'Cairn.exe');
  const uninstPath = path.join(opts.installDir, 'unins000.exe');
  let shortcutsBefore = new Set();

  const push = (name, ok, extra = {}) => {
    checks.push({ name, ok: Boolean(ok), ...extra });
    console.log(`[installer-acceptance] ${ok ? 'PASS' : 'FAIL'} ${name}`);
  };

  try {
    shortcutsBefore = new Set(listShortcutSnapshot(run).map((s) => s.toLowerCase()));
    const keyBefore = registryKeyExists(run);
    const preflightOk = !keyBefore && exists(opts.setupExe);
    push('preflight-clean-state', preflightOk, {
      protocolKeyExistedBefore: keyBefore,
      setupExeExists: exists(opts.setupExe),
    });

    if (preflightOk) {
      let installError = null;
      try {
        run(opts.setupExe, buildInnoInstallArgs(opts.installDir), {
          timeoutMs: opts.installTimeoutMs,
        });
      } catch (err) {
        installError = String(err.message || err);
      }
      const protocolCommand =
        !installError && registryKeyExists(run) ? readRegistryProtocolCommand(run) : '';
      const exePresent = exists(exePath);
      const uninstPresent = exists(uninstPath);
      const normProto = protocolCommand.replace(/\\/g, '/').replace(/"/g, '').toLowerCase();
      const normInstall = path.resolve(opts.installDir).replace(/\\/g, '/').toLowerCase();
      const protocolOk = protocolCommand !== '' && normProto.includes(`${normInstall}/cairn.exe`);
      push('inno-silent-install', !installError && exePresent && uninstPresent && protocolOk, {
        installError,
        exePresent,
        uninstPresent,
        protocolRegistered: protocolOk,
      });

      if (!installError && exePresent && uninstPresent) {
        let versionInfo = null;
        if (opts.expectVersion) {
          try {
            versionInfo = exeProductVersion(exePath, run);
          } catch (err) {
            versionInfo = `query-error:${err.message}`;
          }
        }
        const versionOk = !opts.expectVersion || String(versionInfo).startsWith(opts.expectVersion);

        const isolatedEnv = {
          ...buildIsolatedChildEnv(path.join(opts.workDir, 'child-env')),
          USERPROFILE: path.join(opts.workDir, 'user-profile'),
          HOME: path.join(opts.workDir, 'user-profile'),
        };
        fs.mkdirSync(isolatedEnv.USERPROFILE, { recursive: true });
        seedIsolatedCloseBehaviorStorage({
          workDir: opts.workDir,
          env: isolatedEnv,
          platform,
        });
        child = spawnApp(exePath, { cwd: launchCwd, env: isolatedEnv, logPath });
        child.once('exit', (code, signal) => {
          childExit = { code, signal };
        });
        child.once('error', (err) => {
          childExit = { error: err.message };
        });
        const pid = child.pid;

        const observeStart = now();
        let exitedDuringObserve = false;
        while (now() - observeStart < opts.bootObserveMs) {
          await sleepFn(Math.min(500, Math.max(50, opts.bootObserveMs)));
          if (childExit || !alive(pid)) {
            exitedDuringObserve = true;
            break;
          }
        }
        if (!exitedDuringObserve && !alive(pid)) exitedDuringObserve = true;
        push('first-boot-stays-alive', !exitedDuringObserve && versionOk, {
          observedMs: now() - observeStart,
          exitedDuringObserve,
          exitDetail: childExit,
          productVersion: versionInfo,
          expectVersion: opts.expectVersion || null,
          logTail: readLogTailSafe(logPath, 2000),
        });

        const closeTargets = new Set([pid]);
        for (const proc of queryProcs(opts.installDir)) {
          if (Number.isInteger(proc?.pid) && proc.pid > 0) {
            closeTargets.add(proc.pid);
          }
        }
        const closeResult = await closeGracefully([...closeTargets], {
          timeoutMs: opts.gracefulCloseMs,
        });
        push('graceful-exit-without-force', closeResult.allExited === true, {
          remainingPids: closeResult.remainingPids ?? [],
          attempts: closeResult.attempts ?? [],
        });

        const drainStart = now();
        let installProcs = queryProcs(opts.installDir);
        while (installProcs.length > 0 && now() - drainStart < opts.processDrainMs) {
          await sleepFn(500);
          installProcs = queryProcs(opts.installDir);
        }
        push('no-leftover-processes-after-exit', installProcs.length === 0, {
          remainingInstallPids: installProcs.map((p) => p.pid),
        });

        let uninstallError = null;
        let uninstallSkippedReason = null;
        if (closeResult.allExited) {
          try {
            run(uninstPath, buildInnoUninstallArgs(), {
              timeoutMs: opts.installTimeoutMs,
            });
          } catch (err) {
            uninstallError = String(err.message || err);
          }
        } else {
          uninstallSkippedReason =
            'Graceful close did not exit; skipped uninstall to preserve failure evidence';
        }

        // Inno's unins000.exe launcher exits before its temp copy deletes unins000.exe itself.
        // Poll with a bound until self-deletion and residue checks converge instead of assuming sync exit.
        const settleStart = now();
        let keyAfter = true;
        let shortcutsAfter = [];
        let finalProcs = [];
        for (;;) {
          keyAfter = registryKeyExists(run);
          shortcutsAfter = listShortcutSnapshot(run).filter(
            (s) => !shortcutsBefore.has(s.toLowerCase()),
          );
          finalProcs = queryProcs(opts.installDir);
          const converged =
            !exists(exePath) &&
            !exists(uninstPath) &&
            !keyAfter &&
            shortcutsAfter.length === 0 &&
            finalProcs.length === 0;
          if (
            uninstallError ||
            uninstallSkippedReason ||
            converged ||
            now() - settleStart >= opts.uninstallSettleMs
          ) {
            break;
          }
          await sleepFn(500);
        }
        const uninstallOk =
          !uninstallError && !uninstallSkippedReason && !exists(exePath) && !exists(uninstPath);
        push('inno-silent-uninstall', uninstallOk, {
          uninstallError,
          skippedReason: uninstallSkippedReason,
          uninstallerStillExists: exists(uninstPath),
          exeStillExists: exists(exePath),
          settleObservedMs: now() - settleStart,
        });
        push(
          'clean-after-uninstall',
          uninstallOk && !keyAfter && shortcutsAfter.length === 0 && finalProcs.length === 0,
          {
            protocolKeyStillPresent: keyAfter,
            leftoverShortcuts: shortcutsAfter,
            remainingInstallPids: finalProcs.map((p) => p.pid),
            settleObservedMs: now() - settleStart,
          },
        );
      }
    }
  } catch (err) {
    push('fatal-error', false, { error: String(err?.stack || err?.message || err) });
  } finally {
    const teardownPids = new Set();
    if (child?.pid && alive(child.pid)) teardownPids.add(child.pid);
    try {
      for (const p of queryProcs(opts.installDir)) teardownPids.add(p.pid);
    } catch {
      // Ignore teardown query failure; PIDs already collected above are still cleaned.
    }
    for (const pid of teardownPids) {
      try {
        run('taskkill', buildTeardownTaskkillArgs(assertPositivePid(pid)), { timeoutMs: 20_000 });
      } catch {
        // Best-effort teardown of test-owned PIDs only; never counts as graceful exit.
      }
    }
  }

  const verdict = classifyInstallerAcceptance(checks);
  const summary = {
    passed: verdict.passed,
    platform,
    setupExe: opts.setupExe,
    workDir: opts.workDir,
    installDir: opts.installDir,
    missingChecks: verdict.missingChecks,
    failedChecks: verdict.failedChecks,
    failureReason: verdict.failureReason,
    checks,
  };
  fs.mkdirSync(path.dirname(opts.reportJson), { recursive: true });
  fs.writeFileSync(opts.reportJson, `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const opts = parseInstallerAcceptanceArgs(argv, { platform: deps.platform ?? process.platform });
  return runInstallerAcceptance(opts, deps);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH)) {
  main()
    .then((summary) => {
      if (!summary.passed) {
        console.error(`[installer-acceptance] FAILED: ${summary.failureReason}`);
        process.exitCode = 1;
      } else {
        console.log('[installer-acceptance] PASSED');
      }
    })
    .catch((err) => {
      console.error(`[installer-acceptance] ERROR: ${err.stack || err.message}`);
      process.exitCode = 1;
    });
}
