import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { connect as netConnect, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type {
  DesktopNextStep,
  DesktopPermissionState,
  MachineDesktop,
  MachineDesktopGrantTarget,
} from '@cairn/shared';
import {
  CUA_BINARY_NAME,
  CUA_DRIVER_INSTALL_COMMAND,
  CUA_DRIVER_MIN_SELF_CHECK_VERSION,
  CUA_WINDOWS_INSTALL_COMMAND,
  createAbortError,
  cuaReleaseFor,
  DEFAULT_MAC_GRANT_TARGET,
  type DesktopStreamDeps,
  displayOf,
  findOnPath,
  isExecutable,
  MAC_PERMISSION_PROBE_TIMEOUT_MS,
  type MacDesktopPermissions,
  type MacScreenSharingStatus,
  resolveWin32CuaDriverBinary,
  runningUnderVitest,
  sleepMs,
  toolInstallRoot,
  UNPROBED_MAC_PERMISSIONS,
} from './desktop-stream-types.js';
import { probeLinuxDesktop } from './linux-desktop-install.js';
import { MAC_SCREEN_SHARING_HOST, MAC_SCREEN_SHARING_PORT } from './mac-vnc-stream.js';

const execFileAsync = promisify(execFile);

export function probeMacScreenSharingPort(
  options: {
    readonly host?: string;
    readonly port?: number;
    readonly timeoutMs?: number;
    readonly openSocket?: (port: number, host: string) => Socket;
  } = {},
): Promise<MacScreenSharingStatus> {
  const host = options.host ?? MAC_SCREEN_SHARING_HOST;
  const port = options.port ?? MAC_SCREEN_SHARING_PORT;
  const timeoutMs = options.timeoutMs ?? 500;
  return new Promise((resolve) => {
    let settled = false;
    const socket = options.openSocket ? options.openSocket(port, host) : netConnect(port, host);
    const finish = (result: MacScreenSharingStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({
        ready: false,
        detail: `macOS Screen Sharing (${host}:${port}) timed out`,
      });
    }, timeoutMs);
    timer.unref?.();
    socket.once('connect', () => finish({ ready: true }));
    socket.once('error', (err: Error) => {
      finish({
        ready: false,
        detail: `macOS Screen Sharing (${host}:${port}) unavailable: ${err.message}`,
      });
    });
  });
}

export function resolveCuaDriverBinary(options: {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly cairnHome?: string;
  readonly hasBinary?: (name: string) => boolean;
  readonly darwinAppDirs?: readonly string[];
}): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home =
    options.home ??
    (options.env !== undefined ? (options.env.HOME ?? options.env.USERPROFILE) : homedir());
  const explicit = env.CUA_DRIVER_BINARY ?? env.CUA_DRIVER_PATH;
  if (explicit !== undefined && explicit !== '') {
    return isExecutable(explicit, platform) ? explicit : null;
  }

  if (platform === 'darwin') {
    const appDirs = options.darwinAppDirs ?? [
      '/Applications',
      ...(home !== undefined && home !== '' ? [join(home, 'Applications')] : []),
    ];
    for (const dir of appDirs) {
      const candidate = join(dir, 'CuaDriver.app', 'Contents', 'MacOS', 'cua-driver');
      if (isExecutable(candidate)) return candidate;
    }
    return null;
  }

  if (platform === 'linux') {
    const candidates = [
      ...(options.cairnHome !== undefined
        ? [join(toolInstallRoot(options.cairnHome, 'cua-driver'), 'current', CUA_BINARY_NAME)]
        : []),
      ...(home !== undefined && home !== ''
        ? [
            join(home, '.cua-driver', 'packages', 'current', CUA_BINARY_NAME),
            join(home, '.local', 'bin', CUA_BINARY_NAME),
          ]
        : []),
    ];
    for (const candidate of candidates) {
      if (isExecutable(candidate)) return candidate;
    }
    const onPathBin = findOnPath(CUA_BINARY_NAME, env);
    if (onPathBin !== null) return onPathBin;
    if (options.hasBinary?.(CUA_BINARY_NAME) === true) return CUA_BINARY_NAME;
    return null;
  }

  if (platform === 'win32') {
    return resolveWin32CuaDriverBinary({
      env,
      home,
      cairnHome: options.cairnHome,
      hasBinary: options.hasBinary,
    });
  }

  return null;
}

function parseSemverCore(version: string): [number, number, number] | null {
  const cleaned = version.trim().replace(/^v/i, '').split(/[+-]/, 1)[0] ?? '';
  if (cleaned === '') return null;
  const parts = cleaned.split('.');
  if (parts.length === 0 || parts.length > 3) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    nums.push(Number(part));
  }
  return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0];
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemverCore(a);
  const pb = parseSemverCore(b);
  if (pa === null || pb === null) return 0;
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

export function isOutdatedCuaDriverVersion(version: string): boolean {
  if (parseSemverCore(version) === null) return false;
  return compareSemver(version, CUA_DRIVER_MIN_SELF_CHECK_VERSION) < 0;
}

function readPlistString(plistXml: string, key: string): string | undefined {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(
    `<key>\\s*${escapedKey}\\s*</key>\\s*<string>([^<]*)</string>`,
    'm',
  ).exec(plistXml);
  const raw = match?.[1]?.trim();
  if (raw === undefined || raw === '') return undefined;
  const xmlEntities: Record<string, string> = {
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&apos;': "'",
    '&amp;': '&',
  };
  return raw.replace(/&(lt|gt|quot|apos|amp);/g, (entity) => xmlEntities[entity] ?? entity);
}

export function readMacAppGrantTarget(binaryPath: string): MachineDesktopGrantTarget {
  const suffix = '/Contents/MacOS/cua-driver';
  const appPath = binaryPath.endsWith(suffix)
    ? binaryPath.slice(0, -suffix.length) || DEFAULT_MAC_GRANT_TARGET.path
    : DEFAULT_MAC_GRANT_TARGET.path;
  try {
    const xml = readFileSync(`${appPath}/Contents/Info.plist`, 'utf8');
    const appName =
      readPlistString(xml, 'CFBundleDisplayName') ??
      readPlistString(xml, 'CFBundleName') ??
      DEFAULT_MAC_GRANT_TARGET.appName;
    const bundleId =
      readPlistString(xml, 'CFBundleIdentifier') ?? DEFAULT_MAC_GRANT_TARGET.bundleId;
    const version = readPlistString(xml, 'CFBundleShortVersionString');
    return {
      appName,
      bundleId,
      path: appPath,
      ...(version !== undefined ? { version } : {}),
    };
  } catch {
    return {
      appName: DEFAULT_MAC_GRANT_TARGET.appName,
      bundleId: DEFAULT_MAC_GRANT_TARGET.bundleId,
      path: appPath,
    };
  }
}

function parsePermissionField(value: unknown): DesktopPermissionState | null {
  if (typeof value === 'boolean') return value ? 'granted' : 'denied';
  if (value === 'granted' || value === 'denied' || value === 'unknown') return value;
  return null;
}

export function parseCuaPermissionsStatus(stdout: string): MacDesktopPermissions | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const accessibility = parsePermissionField(rec.accessibility);
  const screenRecording = parsePermissionField(rec.screen_recording);
  if (accessibility !== null && screenRecording !== null) {
    return {
      accessibility,
      screenRecording,
      ...(typeof rec.daemon_running === 'boolean' ? { daemonRunning: rec.daemon_running } : {}),
      ...(typeof rec.reason === 'string' && rec.reason.trim() !== '' ? { detail: rec.reason } : {}),
    };
  }
  if (rec.status === 'unknown' || rec.daemon_running === false) {
    return {
      accessibility: 'unknown',
      screenRecording: 'unknown',
      ...(typeof rec.daemon_running === 'boolean' ? { daemonRunning: rec.daemon_running } : {}),
      ...(typeof rec.reason === 'string' && rec.reason.trim() !== '' ? { detail: rec.reason } : {}),
      ...(rec.status === 'unknown' && rec.daemon_running === undefined
        ? { needsUpgrade: true }
        : {}),
    };
  }
  return null;
}

export async function reapStalePermissionProbes(): Promise<number> {
  if (runningUnderVitest()) return 0;
  let stdout = '';
  try {
    const res = await execFileAsync('ps', ['-eo', 'pid=,args='], {
      timeout: 2_000,
      maxBuffer: 1024 * 1024,
    });
    stdout = String(res.stdout);
  } catch {
    return 0;
  }
  const pids: number[] = [];
  for (const rawLine of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(rawLine);
    if (!match) continue;
    const pid = Number(match[1]);
    const args = match[2] ?? '';
    if (!Number.isFinite(pid) || pid <= 1 || pid === process.pid) continue;
    if (args.includes('__permissions-host-request') && !args.includes('ps -eo')) {
      pids.push(pid);
    }
  }
  if (pids.length === 0) return 0;
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
      if (code !== 'ESRCH') {
        console.warn('[desktop-stream-probe] failed to send SIGTERM to stale permission helper', {
          pid,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  await sleepMs(150);
  for (const pid of pids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, 'SIGKILL');
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
      if (code !== 'ESRCH') {
        console.warn('[desktop-stream-probe] failed to send SIGKILL to stale permission helper', {
          pid,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return pids.length;
}

export function resolveMacNextStep(input: {
  readonly installed: boolean;
  readonly perms: MacDesktopPermissions | null;
  readonly version?: string;
}): DesktopNextStep | null {
  if (!input.installed) return 'install';
  const { perms, version } = input;
  if (perms !== null && perms.accessibility === 'granted' && perms.screenRecording === 'granted') {
    return null;
  }
  if (
    perms?.needsUpgrade === true ||
    (version !== undefined && isOutdatedCuaDriverVersion(version))
  ) {
    return 'upgrade';
  }
  if (perms === null || perms.accessibility === 'unknown' || perms.screenRecording === 'unknown') {
    return 'start-driver';
  }
  if (perms.accessibility === 'denied') return 'grant-accessibility';
  if (perms.screenRecording === 'denied') return 'grant-screen-recording';
  return 'grant-accessibility';
}

export function missingMacPermissionsDetail(
  perms: {
    readonly accessibility: DesktopPermissionState;
    readonly screenRecording: DesktopPermissionState;
    readonly detail?: string;
  },
  grantTarget: MachineDesktopGrantTarget = DEFAULT_MAC_GRANT_TARGET,
  nextStep?: DesktopNextStep | null,
): string {
  if (perms.detail !== undefined && perms.detail.trim() !== '') return perms.detail;
  if (nextStep === 'upgrade') {
    const ver = grantTarget.version !== undefined ? ` (${grantTarget.version})` : '';
    return `${grantTarget.appName}${ver} needs to be upgraded to ${CUA_DRIVER_MIN_SELF_CHECK_VERSION}+ to verify macOS permissions`;
  }
  if (nextStep === 'start-driver') {
    return `Could not read macOS TCC permissions for ${grantTarget.appName} (${grantTarget.bundleId}); start ${grantTarget.appName} and recheck`;
  }
  const missing: string[] = [];
  if (perms.accessibility === 'denied') missing.push('Accessibility');
  if (perms.screenRecording === 'denied') missing.push('Screen Recording');
  if (missing.length > 0) {
    return `Missing macOS ${missing.join(' and ')} permission${missing.length > 1 ? 's' : ''} for ${grantTarget.appName}.app`;
  }
  return `Could not verify macOS permissions for ${grantTarget.appName}.app`;
}

export function probeMacPermissionsAsync(
  binary: string,
  timeoutMs = MAC_PERMISSION_PROBE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<MacDesktopPermissions> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const child = spawn(binary, ['permissions', 'status', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const cleanup = () => {
      clearTimeout(timer);
      if (signal !== undefined) {
        signal.removeEventListener('abort', onAbort);
      }
    };
    const finish = (result: MacDesktopPermissions) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onAbort = () => {
      if (settled || signal === undefined) return;
      settled = true;
      cleanup();
      try {
        child.kill('SIGKILL');
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
        if (code !== 'ESRCH') {
          console.warn('[desktop-stream-probe] failed to kill permission probe child on abort', {
            pid: child.pid,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
        if (code !== 'ESRCH') {
          console.warn('[desktop-stream-probe] failed to kill permission probe child on timeout', {
            pid: child.pid,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
      finish({
        accessibility: 'unknown',
        screenRecording: 'unknown',
        detail: 'Timed out reading macOS desktop permission status',
      });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < 1024 * 1024) stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 64 * 1024) stderr += String(chunk);
    });
    child.once('error', (error) => {
      finish({
        accessibility: 'unknown',
        screenRecording: 'unknown',
        detail:
          error instanceof Error && error.message !== ''
            ? error.message
            : 'Could not read macOS desktop permission status',
      });
    });
    child.once('close', () => {
      finish(
        parseCuaPermissionsStatus(stdout) ?? {
          accessibility: 'unknown',
          screenRecording: 'unknown',
          detail:
            stderr.trim() !== ''
              ? stderr.trim().slice(0, 200)
              : 'Could not read macOS desktop permission status',
        },
      );
    });
    if (signal !== undefined) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export function probeDesktop(deps: DesktopStreamDeps = {}): MachineDesktop {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const env = deps.env ?? process.env;
  if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32') {
    return { ready: false, reason: 'unsupported-platform' };
  }

  const autoSupported = cuaReleaseFor(platform, arch, false) !== null;
  const cuaBin =
    deps.cuaBinary !== undefined
      ? deps.cuaBinary
      : resolveCuaDriverBinary({
          platform,
          env,
          ...(deps.home !== undefined ? { home: deps.home } : {}),
          ...(deps.cairnHome !== undefined ? { cairnHome: deps.cairnHome } : {}),
          ...(deps.hasBinary !== undefined ? { hasBinary: deps.hasBinary } : {}),
          ...(deps.darwinAppDirs !== undefined ? { darwinAppDirs: deps.darwinAppDirs } : {}),
        });

  if (platform === 'win32') {
    if (cuaBin === null) {
      return {
        ready: false,
        reason: 'not-installed',
        detail: 'cua-driver.exe is not installed on this Windows computer',
        nextStep: 'install',
        install: { auto: autoSupported, command: CUA_WINDOWS_INSTALL_COMMAND },
      };
    }
    return { ready: true, nextStep: null };
  }

  if (platform === 'darwin') {
    const lockFields =
      deps.macLockState !== undefined
        ? {
            screenLocked: deps.macLockState.screenLocked,
            ...(deps.macLockState.loginWindow === true ? { loginWindow: true } : {}),
            ...(deps.macLockState.autoUnlockConfigured === true
              ? { autoUnlockConfigured: true }
              : {}),
          }
        : {};
    if (cuaBin === null) {
      return {
        ready: false,
        reason: 'not-installed',
        detail: 'CuaDriver.app is not installed in /Applications',
        grantTarget: deps.macGrantTarget ?? DEFAULT_MAC_GRANT_TARGET,
        nextStep: 'install',
        install: { auto: autoSupported, command: CUA_DRIVER_INSTALL_COMMAND },
        ...lockFields,
      };
    }
    const grantTarget = deps.macGrantTarget ?? readMacAppGrantTarget(cuaBin);
    const perms = deps.macPermissions ?? UNPROBED_MAC_PERMISSIONS;
    const nextStep = resolveMacNextStep({
      installed: true,
      perms,
      ...(grantTarget.version !== undefined ? { version: grantTarget.version } : {}),
    });
    if (perms.accessibility !== 'granted' || perms.screenRecording !== 'granted') {
      return {
        ready: false,
        reason: 'needs-permission',
        detail: missingMacPermissionsDetail(perms, grantTarget, nextStep),
        permissions: {
          accessibility: perms.accessibility,
          screenRecording: perms.screenRecording,
        },
        grantTarget,
        nextStep,
        ...(nextStep === 'upgrade'
          ? { install: { auto: autoSupported, command: CUA_DRIVER_INSTALL_COMMAND } }
          : {}),
        ...lockFields,
      };
    }
    if (deps.macScreenSharing?.ready === false) {
      return {
        ready: false,
        reason: 'screen-sharing-off',
        ...(deps.macScreenSharing.detail !== undefined
          ? { detail: deps.macScreenSharing.detail }
          : {}),
        permissions: { accessibility: 'granted', screenRecording: 'granted' },
        grantTarget,
        nextStep: null,
      };
    }
    return {
      ready: true,
      permissions: { accessibility: 'granted', screenRecording: 'granted' },
      grantTarget,
      nextStep: null,
      ...lockFields,
    };
  }

  if (platform === 'win32') {
    if (cuaBin === null) {
      return {
        ready: false,
        reason: 'not-installed',
        detail: 'cua-driver is not installed on this computer',
        install: { auto: autoSupported, command: CUA_DRIVER_INSTALL_COMMAND },
      };
    }
    return { ready: true };
  }

  const isWaylandOnly = displayOf(env, deps) === undefined && (env.WAYLAND_DISPLAY ?? '') !== '';
  if (!isWaylandOnly) {
    const linuxProbe = probeLinuxDesktop({
      platform,
      env: {
        ...env,
        ...(deps.display !== undefined ? { DISPLAY: deps.display } : {}),
      },
      ...(deps.home !== undefined ? { home: deps.home } : {}),
      ...(deps.uid !== undefined ? { uid: deps.uid } : {}),
      ...(deps.hasBinary !== undefined ? { hasBinary: deps.hasBinary } : {}),
      ...(deps.socketExists !== undefined ? { socketExists: deps.socketExists } : {}),
      ...(deps.readOsRelease !== undefined ? { readOsRelease: deps.readOsRelease } : {}),
      ...(deps.passwordlessSudo !== undefined ? { passwordlessSudo: deps.passwordlessSudo } : {}),
    });
    if (!linuxProbe.ready) {
      return linuxProbe;
    }
  }
  if (cuaBin === null) {
    return {
      ready: false,
      reason: 'not-installed',
      detail: 'cua-driver is not installed on this computer',
      install: { auto: autoSupported, command: CUA_DRIVER_INSTALL_COMMAND },
    };
  }
  return { ready: true };
}
