import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, connect as netConnect, type Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import type {
  ComputerScreenRequest,
  DesktopNextStep,
  DesktopPermissionState,
  MachineDesktop,
  MachineDesktopGrantTarget,
} from '@cairn/shared';
import {
  DOWNLOAD_TIMEOUT_MS,
  isMuslLinux,
  MAX_DOWNLOAD_BYTES,
  safeFetch,
} from '../backend/managed-runtime.js';
import type { ComputerScreenConnection } from '../browser/agent-browser-stream.js';
import { ensurePrivateDir } from '../private-fs.js';

function toolInstallRoot(cairnHome: string, name: string): string {
  return join(cairnHome, 'tools', name);
}

import { CuaDriverMcpClient } from './cua-driver-mcp.js';
import {
  createLinuxDesktopController,
  type LinuxDesktopController,
  type LinuxDesktopDeps,
  probeLinuxDesktop,
  resolveLinuxDisplay,
} from './linux-desktop-install.js';
import { type MacLockscreenState, probeMacLockscreen } from './mac-lockscreen.js';
import { hasMacUnlockCredentials, loadMacUnlockCredentials } from './mac-vnc-credentials.js';
import {
  connectMacVncStream,
  MAC_SCREEN_SHARING_HOST,
  MAC_SCREEN_SHARING_PORT,
  resolveLocalVncPassword,
} from './mac-vnc-stream.js';

const execFileAsync = promisify(execFile);

const VNC_BINARY = 'x11vnc';
const CUA_BINARY_NAME = 'cua-driver';
const READY_TIMEOUT_MS = 5_000;
const READY_POLL_MS = 100;
const MAC_PERMISSIONS_GRANTED_TTL_MS = 30_000;
const MAC_PERMISSIONS_DENIED_TTL_MS = 5_000;
/** How often a needs-permission macOS desktop re-reads TCC grants, read-only. */
const MAC_PERMISSIONS_POLL_MS = 4_000;
const MAC_LOCK_ACTIVE_POLL_MS = 10_000;
const MAC_PERMISSION_PROBE_TIMEOUT_MS = 8_000;
const MAC_AUTO_START_COOLDOWN_MS = 15_000;

const UNPROBED_MAC_PERMISSIONS: MacDesktopPermissions = {
  accessibility: 'unknown',
  screenRecording: 'unknown',
  detail: 'Could not read CuaDriver.app permission status',
};

const FALLBACK_MAC_LOCKSCREEN_STATE: MacLockscreenState = {
  screenLocked: false,
  onConsole: true,
  loginWindow: false,
  source: 'fallback',
};

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

function createAbortError(signal: AbortSignal): Error {
  const err = new Error('desktop screen connection aborted');
  err.name = 'AbortError';
  if (signal.reason !== undefined) {
    err.cause = signal.reason;
  }
  return err;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw createAbortError(signal);
  }
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

function invokeAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

export const CUA_DRIVER_VERSION = '0.73.7';
export const CUA_DRIVER_MIN_SELF_CHECK_VERSION = '0.70.0';
const DEFAULT_MAC_GRANT_TARGET: MachineDesktopGrantTarget = {
  appName: 'CuaDriver',
  bundleId: 'com.trycua.driver',
  path: '/Applications/CuaDriver.app',
};
export const CUA_DRIVER_INSTALL_COMMAND = 'curl -fsSL https://cua.ai/driver/install.sh | bash';
const CUA_RELEASE_BASE = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}`;

export const MACOS_ACCESSIBILITY_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
export const MACOS_SCREEN_RECORDING_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';

const LSREGISTER_PATH =
  '/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister';

/**
 * Shared library & X11 runtime dependencies required by `cua-driver` + RFB streaming on Debian/Ubuntu X11.
 * Shared with `s113-linux-desktop-install`.
 */
export interface CuaReleaseAsset {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly isMacBundle?: boolean;
}

export const CUA_DRIVER_RELEASES: Readonly<Record<string, CuaReleaseAsset>> = {
  'darwin-arm64': {
    version: CUA_DRIVER_VERSION,
    url: `${CUA_RELEASE_BASE}/cua-driver-rs-${CUA_DRIVER_VERSION}-darwin-universal.tar.gz`,
    sha256: 'fddbfc2f633e6d9309bc75ef7fd4211368f4ca732cf0dcaccd5c4d5e49b0551c',
    isMacBundle: true,
  },
  'darwin-x64': {
    version: CUA_DRIVER_VERSION,
    url: `${CUA_RELEASE_BASE}/cua-driver-rs-${CUA_DRIVER_VERSION}-darwin-universal.tar.gz`,
    sha256: 'fddbfc2f633e6d9309bc75ef7fd4211368f4ca732cf0dcaccd5c4d5e49b0551c',
    isMacBundle: true,
  },
  'linux-x64': {
    version: CUA_DRIVER_VERSION,
    url: `${CUA_RELEASE_BASE}/cua-driver-rs-${CUA_DRIVER_VERSION}-linux-x86_64-binary.tar.gz`,
    sha256: 'dd1fe766084961b7b13117b87321d7fc501ace870eb2d50330ef94921ba1081e',
  },
  'linux-arm64': {
    version: CUA_DRIVER_VERSION,
    url: `${CUA_RELEASE_BASE}/cua-driver-rs-${CUA_DRIVER_VERSION}-linux-arm64-binary.tar.gz`,
    sha256: '78fb9aa5808d9957a5d2fa1f6d65bd490ca1a724806760a71d38c51afd26d680',
  },
};

export interface MacDesktopPermissions {
  readonly accessibility: DesktopPermissionState;
  readonly screenRecording: DesktopPermissionState;
  readonly daemonRunning?: boolean;
  readonly detail?: string;
  readonly needsUpgrade?: boolean;
}

export interface MacScreenSharingStatus {
  readonly ready: boolean;
  readonly detail?: string;
}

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

export interface DesktopStreamDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  cairnHome?: string;
  env?: NodeJS.ProcessEnv;
  /** Resolved X11 display, so a runner booted without `DISPLAY` still finds a later `:0`. */
  display?: string;
  home?: string;
  uid?: number;
  hasBinary?: (name: string) => boolean;
  /** Explicit resolved cua-driver path (`null` forces absent in tests; `undefined` probes disk/PATH). */
  cuaBinary?: string | null;
  /** Pre-probed macOS TCC permission states for synchronous `probeDesktop` calls. */
  macPermissions?: MacDesktopPermissions;
  /** Pre-probed macOS grant target metadata for deterministic tests. */
  macGrantTarget?: MachineDesktopGrantTarget;
  macScreenSharing?: MacScreenSharingStatus;
  darwinAppDirs?: readonly string[];
  socketExists?: (path: string) => boolean;
  readOsRelease?: () => string;
  passwordlessSudo?: () => boolean;
  freePort?: () => Promise<number>;
  spawnProcess?: (command: string, args: readonly string[]) => ChildProcess;
  openSocket?: (port: number) => Socket;
  sleep?: (ms: number) => Promise<void>;
  mcpClient?: CuaDriverMcpClient;
  macVncHost?: string;
  macVncPort?: number;
  macVncPassword?: string;
  macArdUsername?: string;
  macUnlockServiceName?: string;
  macLockState?: {
    readonly screenLocked: boolean;
    readonly loginWindow?: boolean;
    readonly autoUnlockConfigured?: boolean;
  };
  warmIdleTtlMs?: number;
  warmPool?: WarmDesktopStreamPool;
}

export const DEFAULT_WARM_VNC_IDLE_TTL_MS = 180_000;

interface WarmVncEntry {
  display: string;
  port: number;
  child: ChildProcess;
  activeConnections: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface WarmDesktopStreamPool {
  get(display: string): WarmVncEntry | undefined;
  set(display: string, entry: WarmVncEntry): void;
  evict(display: string, killProcess?: boolean): void;
  dispose(): void;
}

const DEFAULT_VNC_KILL_GRACE_MS = 2_000;

function terminateVncChild(child: ChildProcess, graceMs = DEFAULT_VNC_KILL_GRACE_MS): void {
  if (child.exitCode != null || child.signalCode != null) return;
  try {
    child.kill('SIGTERM');
  } catch {}
  child.unref?.();
  const forceKill = setTimeout(() => {
    if (child.exitCode == null && child.signalCode == null) {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  }, graceMs);
  forceKill.unref?.();
  child.once('exit', () => clearTimeout(forceKill));
}

export function createWarmDesktopStreamPool(options?: {
  killGraceMs?: number;
}): WarmDesktopStreamPool {
  const killGraceMs = options?.killGraceMs ?? DEFAULT_VNC_KILL_GRACE_MS;
  const entries = new Map<string, WarmVncEntry>();
  const clearTimer = (entry: WarmVncEntry) => {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  };
  const evict = (display: string, killProcess = true) => {
    const entry = entries.get(display);
    if (entry === undefined) return;
    clearTimer(entry);
    entries.delete(display);
    if (killProcess) {
      terminateVncChild(entry.child, killGraceMs);
    }
  };
  return {
    get: (display) => entries.get(display),
    set: (display, entry) => {
      const previous = entries.get(display);
      if (previous !== undefined && previous !== entry) {
        evict(display, true);
      }
      entries.set(display, entry);
    },
    evict,
    dispose: () => {
      for (const display of [...entries.keys()]) {
        evict(display, true);
      }
    },
  };
}

const defaultWarmDesktopStreamPool = createWarmDesktopStreamPool();

function resolveWarmVncIdleTtlMs(deps: DesktopStreamDeps, env: NodeJS.ProcessEnv): number {
  if (deps.warmIdleTtlMs !== undefined) {
    return Number.isFinite(deps.warmIdleTtlMs) && deps.warmIdleTtlMs > 0 ? deps.warmIdleTtlMs : 0;
  }
  const raw = env.CAIRN_DESKTOP_WARM_TTL_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed > 0 ? parsed : 0;
  }
  return DEFAULT_WARM_VNC_IDLE_TTL_MS;
}

function isExecutable(filePath: string): boolean {
  if (filePath === '') return false;
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function displayOf(env: NodeJS.ProcessEnv, deps: DesktopStreamDeps = {}): string | undefined {
  if (deps.display !== undefined && deps.display !== '') return deps.display;
  const display = env.DISPLAY;
  if (display !== undefined && display !== '') return display;
  return resolveLinuxDisplay(env, {
    ...(deps.socketExists !== undefined ? { socketExists: deps.socketExists } : {}),
  });
}

function hasLinuxDisplay(env: NodeJS.ProcessEnv, deps: DesktopStreamDeps = {}): boolean {
  return displayOf(env, deps) !== undefined || (env.WAYLAND_DISPLAY ?? '') !== '';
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
  const home = options.home ?? (options.env !== undefined ? options.env.HOME : homedir());
  const explicit = env.CUA_DRIVER_BINARY ?? env.CUA_DRIVER_PATH;
  if (explicit !== undefined && explicit !== '') {
    return isExecutable(explicit) ? explicit : null;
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
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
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

async function reapStalePermissionProbes(): Promise<number> {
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
    } catch {}
  }
  await sleepMs(150);
  for (const pid of pids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, 'SIGKILL');
    } catch {}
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

function probeMacPermissionsAsync(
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
      } catch {}
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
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

export function cuaReleaseFor(
  platform: NodeJS.Platform,
  arch: string,
  musl = platform === 'linux' && isMuslLinux(),
): CuaReleaseAsset | null {
  if (musl) return null;
  return CUA_DRIVER_RELEASES[`${platform}-${arch}`] ?? null;
}

/** What this runner can serve and drive of its own desktop, with a typed reason when it cannot. */
export function probeDesktop(deps: DesktopStreamDeps = {}): MachineDesktop {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const env = deps.env ?? process.env;
  if (platform !== 'linux' && platform !== 'darwin') {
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

  // Linux: Wayland-only desktop needs only cua-driver; X11 / headless server checks Xvfb/openbox/x11vnc first.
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

export interface DesktopToolDriverResolution {
  readonly binary: string | null;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly embeddedSocket?: string;
  readonly unavailableReason: string | null;
}

export interface DesktopControllerOptions {
  readonly cairnHome: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly autoInstall?: boolean;
  readonly hasBinary?: (name: string) => boolean;
  readonly cuaBinaryOverride?: string | null;
  readonly releaseOverride?: CuaReleaseAsset | null;
  readonly fetchImpl?: typeof fetch;
  readonly readMacPermissions?: (binary: string) => Promise<MacDesktopPermissions>;
  readonly probeMacScreenSharing?: () => Promise<MacScreenSharingStatus>;
  readonly darwinAppDirs?: readonly string[];
  readonly macGrantTarget?: MachineDesktopGrantTarget;
  /** Interval for the read-only TCC grant watcher while macOS reports needs-permission. */
  readonly permissionPollMs?: number;
  readonly permissionProbeTimeoutMs?: number;
  readonly execCommand?: (
    command: string,
    args: readonly string[],
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly readMacLockscreen?: () => Promise<MacLockscreenState> | MacLockscreenState;
  readonly hasMacAutoUnlock?: () => Promise<boolean> | boolean;
  readonly lockPollMs?: number;
  readonly idleLockPollMs?: number | null;
  readonly linuxDeps?: Omit<
    LinuxDesktopDeps,
    'platform' | 'env' | 'hasBinary' | 'onStateChange' | 'log'
  >;
  readonly screenDeps?: Pick<
    DesktopStreamDeps,
    | 'openSocket'
    | 'macVncHost'
    | 'macVncPort'
    | 'macVncPassword'
    | 'spawnProcess'
    | 'freePort'
    | 'sleep'
  >;
  readonly onStateChange?: () => void;
  readonly log?: (line: string) => void;
}

export interface DesktopController {
  current(): MachineDesktop;
  refresh(): Promise<MachineDesktop>;
  resolveToolDriver(): DesktopToolDriverResolution;
  install(): Promise<MachineDesktop>;
  openPermissionSettings(permission?: 'accessibility' | 'screenRecording'): Promise<void>;
  startDriver(): Promise<void>;
  connectScreen(
    request: Pick<ComputerScreenRequest, 'kind'> & { signal: AbortSignal },
  ): Promise<ComputerScreenConnection>;
  readonly mcpClient: CuaDriverMcpClient;
  close(): Promise<void>;
}

function findExtractedFile(dir: string, targetName: string): string | null {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.name === targetName) return full;
    if (entry.isDirectory() && !entry.name.endsWith('.app')) {
      const nested = findExtractedFile(full, targetName);
      if (nested !== null) return nested;
    }
  }
  return null;
}

function runningUnderVitest(
  env: NodeJS.ProcessEnv = process.env,
  globals: Record<string, unknown> = globalThis as Record<string, unknown>,
): boolean {
  return (
    env.VITEST !== undefined ||
    env.VITEST_WORKER_ID !== undefined ||
    env.VITEST_POOL_ID !== undefined ||
    '__vitest_worker__' in globals
  );
}

export function cuaInstallStagingParent(platform: NodeJS.Platform, cairnHome?: string): string {
  if (platform === 'darwin' || !cairnHome) return tmpdir();
  const root = toolInstallRoot(cairnHome, 'cua-driver');
  ensurePrivateDir(root);
  return root;
}

export function shouldAutoInstallLinuxCuaDriver(input: {
  readonly autoInstall?: boolean;
  readonly hasOverrides: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly inVitest?: boolean;
}): boolean {
  if (input.hasOverrides) return false;
  if (input.autoInstall !== undefined) return input.autoInstall;
  const env = input.env ?? process.env;
  if (env.CAIRN_CUA_DRIVER_AUTO_INSTALL === '1') return true;
  if (env.CAIRN_CUA_DRIVER_AUTO_INSTALL === '0') return false;
  return !(input.inVitest ?? runningUnderVitest(env));
}

export function createDesktopController(options: DesktopControllerOptions): DesktopController {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const autoInstallLinuxCua = shouldAutoInstallLinuxCuaDriver({
    ...(options.autoInstall !== undefined ? { autoInstall: options.autoInstall } : {}),
    hasOverrides: options.cuaBinaryOverride !== undefined || options.releaseOverride !== undefined,
    env,
  });
  const fetchImpl = options.fetchImpl ?? fetch;
  const mcpClient = new CuaDriverMcpClient();
  const execCmd =
    options.execCommand ??
    (async (command: string, args: readonly string[]) => {
      const res = await execFileAsync(command, [...args], {
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return { stdout: String(res.stdout), stderr: String(res.stderr) };
    });

  const probeTimeoutMs = options.permissionProbeTimeoutMs ?? MAC_PERMISSION_PROBE_TIMEOUT_MS;

  const readMacPerms =
    options.readMacPermissions ??
    ((binary: string) => probeMacPermissionsAsync(binary, probeTimeoutMs));

  let installPhase: 'idle' | 'installing' | 'failed' = 'idle';
  let installDetail: string | undefined;
  let installingPromise: Promise<MachineDesktop> | null = null;
  let cachedMacPerms: MacDesktopPermissions | undefined;
  let cachedMacScreenSharing: MacScreenSharingStatus | undefined;
  let macPermsCheckedAt = Number.NEGATIVE_INFINITY;
  let lastMacProbeTimedOut = false;
  let macPermsInFlight: Promise<void> | null = null;
  let unprobedPermsObserved = false;
  let unprobedLockStateObserved = false;
  let lastAutoStartAt = Number.NEGATIVE_INFINITY;
  let autoStartInFlight: Promise<void> | null = null;
  let permPollTimer: ReturnType<typeof setTimeout> | undefined;
  let lockPollTimer: ReturnType<typeof setTimeout> | undefined;
  let lockStateInFlight: Promise<void> | null = null;
  let activeScreenConnections = 0;
  let cachedMacLockState:
    | {
        readonly screenLocked: boolean;
        readonly loginWindow: boolean;
        readonly autoUnlockConfigured: boolean;
      }
    | undefined;
  const scheduledTimers = new Set<ReturnType<typeof setTimeout>>();
  let controllerClosed = false;

  const scheduleTimer = (fn: () => void, ms: number): void => {
    const timer = setTimeout(() => {
      scheduledTimers.delete(timer);
      if (!controllerClosed) fn();
    }, ms);
    timer.unref?.();
    scheduledTimers.add(timer);
  };

  const resolveBinary = (): string | null =>
    options.cuaBinaryOverride !== undefined
      ? options.cuaBinaryOverride
      : resolveCuaDriverBinary({
          platform,
          env,
          cairnHome: options.cairnHome,
          ...(options.hasBinary !== undefined ? { hasBinary: options.hasBinary } : {}),
          ...(options.darwinAppDirs !== undefined ? { darwinAppDirs: options.darwinAppDirs } : {}),
        });

  const linuxStreamDeps = (): DesktopStreamDeps => ({
    ...(options.linuxDeps?.home !== undefined ? { home: options.linuxDeps.home } : {}),
    ...(options.linuxDeps?.uid !== undefined ? { uid: options.linuxDeps.uid } : {}),
    ...(options.linuxDeps?.socketExists !== undefined
      ? { socketExists: options.linuxDeps.socketExists }
      : {}),
    ...(options.linuxDeps?.readOsRelease !== undefined
      ? { readOsRelease: options.linuxDeps.readOsRelease }
      : {}),
    ...(options.linuxDeps?.passwordlessSudo !== undefined
      ? { passwordlessSudo: options.linuxDeps.passwordlessSudo }
      : {}),
  });

  const maybeAutoProvisionLinuxCua = (): void => {
    if (
      platform !== 'linux' ||
      !autoInstallLinuxCua ||
      controllerClosed ||
      installPhase !== 'idle' ||
      installingPromise !== null
    ) {
      return;
    }
    if (!hasLinuxDisplay(env, linuxStreamDeps())) return;
    if (resolveBinary() !== null) return;
    const release =
      options.releaseOverride !== undefined
        ? options.releaseOverride
        : cuaReleaseFor(platform, arch);
    if (release === null) return;
    void install();
  };

  const linuxController: LinuxDesktopController | null =
    platform === 'linux'
      ? createLinuxDesktopController({
          platform: 'linux',
          env,
          ...(options.hasBinary !== undefined ? { hasBinary: options.hasBinary } : {}),
          ...(options.linuxDeps ?? {}),
          ...(options.log !== undefined ? { log: options.log } : {}),
          onStateChange: (next) => {
            if (controllerClosed) return;
            const release =
              options.releaseOverride !== undefined
                ? options.releaseOverride
                : cuaReleaseFor(platform, arch);
            // When the owner manually runs `install.command` in the no-sudo flow, Xvfb/openbox/x11vnc
            // come online externally; auto-install user-space cua-driver into ~/.cairn/tools if missing.
            if (
              next.ready &&
              resolveBinary() === null &&
              installPhase === 'idle' &&
              installingPromise === null &&
              release !== null
            ) {
              void install();
              return;
            }
            options.onStateChange?.();
          },
        })
      : null;

  const macPermsTtl = (): number =>
    cachedMacPerms?.accessibility === 'granted' && cachedMacPerms.screenRecording === 'granted'
      ? MAC_PERMISSIONS_GRANTED_TTL_MS
      : MAC_PERMISSIONS_DENIED_TTL_MS;

  const stopPermPoll = (): void => {
    if (permPollTimer === undefined) return;
    clearTimeout(permPollTimer);
    permPollTimer = undefined;
  };

  const lockDetectionEnabled =
    platform === 'darwin' && (options.readMacLockscreen !== undefined || !runningUnderVitest(env));

  const applyMacLockState = (next: {
    readonly screenLocked: boolean;
    readonly loginWindow: boolean;
    readonly autoUnlockConfigured: boolean;
  }): void => {
    if (controllerClosed) return;
    const prev = cachedMacLockState;
    const observedUnprobedLock = unprobedLockStateObserved;
    cachedMacLockState = next;
    unprobedLockStateObserved = false;
    if (
      (prev !== undefined &&
        (prev.screenLocked !== next.screenLocked ||
          prev.loginWindow !== next.loginWindow ||
          prev.autoUnlockConfigured !== next.autoUnlockConfigured)) ||
      (prev === undefined && observedUnprobedLock)
    ) {
      options.onStateChange?.();
    }
  };

  const stopLockPoll = (): void => {
    if (lockPollTimer === undefined) return;
    clearTimeout(lockPollTimer);
    lockPollTimer = undefined;
  };

  const resolveLockPollDelayMs = (): number | null => {
    if (controllerClosed || !lockDetectionEnabled) return null;
    if (activeScreenConnections > 0) {
      return options.lockPollMs ?? MAC_LOCK_ACTIVE_POLL_MS;
    }
    if (options.idleLockPollMs !== undefined) {
      return options.idleLockPollMs;
    }
    return null;
  };

  const refreshMacLockState = (): Promise<void> => {
    if (!lockDetectionEnabled || controllerClosed) return Promise.resolve();
    if (lockStateInFlight !== null) return lockStateInFlight;

    const readLock = options.readMacLockscreen ?? (() => probeMacLockscreen({ platform }));
    const readUnlock = options.hasMacAutoUnlock ?? (() => hasMacUnlockCredentials({ platform }));

    let lockResult: Promise<MacLockscreenState> | MacLockscreenState;
    try {
      lockResult = readLock();
    } catch {
      lockResult = FALLBACK_MAC_LOCKSCREEN_STATE;
    }

    let unlockResult: Promise<boolean> | boolean;
    try {
      unlockResult = readUnlock();
    } catch {
      unlockResult = false;
    }

    if (!isPromiseLike(lockResult) && !isPromiseLike(unlockResult)) {
      applyMacLockState({
        screenLocked: lockResult.screenLocked,
        loginWindow: lockResult.loginWindow,
        autoUnlockConfigured: unlockResult,
      });
      return Promise.resolve();
    }

    const run = Promise.all([
      Promise.resolve(lockResult).catch(() => FALLBACK_MAC_LOCKSCREEN_STATE),
      Promise.resolve(unlockResult).catch(() => false),
    ])
      .then(([lock, autoUnlock]) => {
        applyMacLockState({
          screenLocked: lock.screenLocked,
          loginWindow: lock.loginWindow,
          autoUnlockConfigured: autoUnlock,
        });
      })
      .finally(() => {
        if (lockStateInFlight === run) lockStateInFlight = null;
        if (!controllerClosed) scheduleLockPoll();
      });
    lockStateInFlight = run;
    return run;
  };

  function scheduleLockPoll(): void {
    const delay = resolveLockPollDelayMs();
    if (delay === null) {
      stopLockPoll();
      return;
    }
    if (lockPollTimer !== undefined || lockStateInFlight !== null) return;
    lockPollTimer = setTimeout(() => {
      lockPollTimer = undefined;
      if (controllerClosed || resolveLockPollDelayMs() === null) return;
      void refreshMacLockState().finally(() => {
        if (!controllerClosed) scheduleLockPoll();
      });
    }, delay);
    lockPollTimer.unref?.();
  }

  const macPermsMissing = (): boolean => {
    if (platform !== 'darwin' || resolveBinary() === null) return false;
    const perms = cachedMacPerms;
    return (
      perms === undefined ||
      perms.accessibility !== 'granted' ||
      perms.screenRecording !== 'granted'
    );
  };

  /** Watches TCC grants while macOS reports needs-permission so a grant reaches the
   * server without waiting for the next heartbeat. `permissions status --json` only
   * reads the current state; it never asks the owner for access. */
  function schedulePermPoll(): void {
    if (controllerClosed || !macPermsMissing()) {
      stopPermPoll();
      return;
    }
    if (permPollTimer !== undefined) return;
    permPollTimer = setTimeout(() => {
      permPollTimer = undefined;
      if (controllerClosed || !macPermsMissing()) return;
      void refreshMacPerms(true).finally(schedulePermPoll);
    }, options.permissionPollMs ?? MAC_PERMISSIONS_POLL_MS);
    permPollTimer.unref?.();
  }

  const refreshMacPerms = async (force = false): Promise<void> => {
    if (platform !== 'darwin' || controllerClosed) return;
    const bin = resolveBinary();
    if (bin === null) {
      cachedMacPerms = undefined;
      return;
    }
    if (!force && !lastMacProbeTimedOut && Date.now() - macPermsCheckedAt < macPermsTtl()) return;
    if (macPermsInFlight !== null) {
      await macPermsInFlight;
      return;
    }
    const p = (async () => {
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<MacDesktopPermissions>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve({
            accessibility: 'unknown',
            screenRecording: 'unknown',
            detail: 'Timed out reading macOS desktop permission status',
          });
        }, probeTimeoutMs);
        timer.unref?.();
      });
      const perms = await Promise.race([
        invokeAsync(() => readMacPerms(bin)).catch(
          (error): MacDesktopPermissions => ({
            accessibility: 'unknown',
            screenRecording: 'unknown',
            detail:
              error instanceof Error && error.message !== ''
                ? error.message
                : 'Could not read macOS desktop permission status',
          }),
        ),
        timeoutPromise,
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (controllerClosed) return;
      const hitTimeout =
        timedOut || perms.detail === 'Timed out reading macOS desktop permission status';
      if (hitTimeout) {
        lastMacProbeTimedOut = true;
        macPermsCheckedAt = Number.NEGATIVE_INFINITY;
        await reapStalePermissionProbes();
        if (controllerClosed) return;
      } else {
        lastMacProbeTimedOut = false;
        macPermsCheckedAt = Date.now();
      }
      const prev = cachedMacPerms;
      const prevScreenSharing = cachedMacScreenSharing;
      const observedUnprobed = unprobedPermsObserved;
      cachedMacPerms = perms;
      unprobedPermsObserved = false;
      if (!macPermsMissing()) {
        stopPermPoll();
      }
      if (
        perms.accessibility === 'granted' &&
        perms.screenRecording === 'granted' &&
        (options.probeMacScreenSharing !== undefined || !runningUnderVitest(env))
      ) {
        const probeScreen = options.probeMacScreenSharing ?? (() => probeMacScreenSharingPort());
        const screenStatus = await invokeAsync(probeScreen).catch(
          (error): MacScreenSharingStatus => ({
            ready: false,
            detail:
              error instanceof Error && error.message !== ''
                ? error.message
                : 'macOS Screen Sharing unavailable',
          }),
        );
        if (controllerClosed) return;
        cachedMacScreenSharing = screenStatus;
      } else {
        cachedMacScreenSharing = undefined;
      }
      if (
        !controllerClosed &&
        ((prev !== undefined &&
          (prev.accessibility !== perms.accessibility ||
            prev.screenRecording !== perms.screenRecording)) ||
          (prev === undefined &&
            observedUnprobed &&
            (perms.accessibility !== 'unknown' || perms.screenRecording !== 'unknown')) ||
          prevScreenSharing?.ready !== cachedMacScreenSharing?.ready ||
          prevScreenSharing?.detail !== cachedMacScreenSharing?.detail)
      ) {
        options.onStateChange?.();
      }
      if (!hitTimeout && !controllerClosed) {
        const grantTarget = options.macGrantTarget ?? readMacAppGrantTarget(bin);
        const nextStep = resolveMacNextStep({
          installed: true,
          perms,
          ...(grantTarget.version !== undefined ? { version: grantTarget.version } : {}),
        });
        if (
          nextStep === 'start-driver' &&
          autoStartInFlight === null &&
          Date.now() - lastAutoStartAt >= MAC_AUTO_START_COOLDOWN_MS
        ) {
          lastAutoStartAt = Date.now();
          autoStartInFlight = startDriver()
            .catch((err) => {
              options.log?.(
                `macOS desktop driver auto-start failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            })
            .finally(() => {
              autoStartInFlight = null;
            });
        }
      }
    })();
    macPermsInFlight = p;
    try {
      await p;
    } finally {
      if (macPermsInFlight === p) macPermsInFlight = null;
    }
  };

  const current = (): MachineDesktop => {
    if (installPhase === 'installing') {
      return { ready: false, reason: 'installing' };
    }
    if (platform === 'linux' && linuxController !== null) {
      const isWaylandOnly =
        displayOf(env, linuxStreamDeps()) === undefined && (env.WAYLAND_DISPLAY ?? '') !== '';
      if (!isWaylandOnly) {
        const linuxState = linuxController.current();
        if (!linuxState.ready) {
          return linuxState;
        }
      }
    }
    if (installPhase === 'failed') {
      const release =
        options.releaseOverride !== undefined
          ? options.releaseOverride
          : cuaReleaseFor(platform, arch);
      return {
        ready: false,
        reason: 'install-failed',
        ...(installDetail !== undefined ? { detail: installDetail } : {}),
        install: { auto: release !== null, command: CUA_DRIVER_INSTALL_COMMAND },
      };
    }
    if (platform === 'darwin' && cachedMacPerms === undefined && resolveBinary() !== null) {
      unprobedPermsObserved = true;
      void refreshMacPerms(true);
    }
    if (lockDetectionEnabled && cachedMacLockState === undefined) {
      void refreshMacLockState();
      if (cachedMacLockState === undefined) {
        unprobedLockStateObserved = true;
      }
    }
    schedulePermPoll();
    scheduleLockPoll();
    return probeDesktop({
      platform,
      arch,
      cairnHome: options.cairnHome,
      env,
      ...linuxStreamDeps(),
      ...(options.hasBinary !== undefined ? { hasBinary: options.hasBinary } : {}),
      cuaBinary: resolveBinary(),
      ...(cachedMacPerms !== undefined ? { macPermissions: cachedMacPerms } : {}),
      ...(cachedMacScreenSharing !== undefined ? { macScreenSharing: cachedMacScreenSharing } : {}),
      ...(options.macGrantTarget !== undefined ? { macGrantTarget: options.macGrantTarget } : {}),
      ...(cachedMacLockState !== undefined ? { macLockState: cachedMacLockState } : {}),
    });
  };

  const refresh = async (): Promise<MachineDesktop> => {
    if (linuxController !== null) {
      await linuxController.refresh();
    }
    await Promise.all([refreshMacPerms(false), refreshMacLockState()]);
    return current();
  };

  const effectiveDriverEnv = (): NodeJS.ProcessEnv => {
    if (platform !== 'linux') return env;
    const resolved = displayOf(env, linuxStreamDeps());
    if (resolved !== undefined && (env.DISPLAY === undefined || env.DISPLAY === '')) {
      return { ...env, DISPLAY: resolved };
    }
    return env;
  };

  const resolveToolDriver = (): DesktopToolDriverResolution => {
    const driverEnv = effectiveDriverEnv();
    if (installPhase === 'installing' || linuxController?.current().reason === 'installing') {
      return {
        binary: null,
        platform,
        env: driverEnv,
        unavailableReason: 'cua-driver is currently installing on this computer',
      };
    }
    const bin = resolveBinary();
    const embeddedSocket =
      env.CUA_DRIVER_EMBEDDED === '1' && typeof env.CUA_DRIVER_SOCKET === 'string'
        ? env.CUA_DRIVER_SOCKET
        : undefined;
    if (platform !== 'linux' && platform !== 'darwin') {
      return {
        binary: null,
        platform,
        env: driverEnv,
        unavailableReason: `cua-driver is not supported on ${platform}`,
      };
    }
    if (platform === 'linux' && !hasLinuxDisplay(env, linuxStreamDeps())) {
      return {
        binary: null,
        platform,
        env: driverEnv,
        unavailableReason: 'this computer has no active display (not-installed)',
      };
    }
    if (bin === null) {
      return {
        binary: null,
        platform,
        env: driverEnv,
        unavailableReason:
          installPhase === 'failed' && installDetail !== undefined
            ? `cua-driver install failed: ${installDetail}`
            : 'cua-driver is not installed on this computer',
      };
    }
    if (platform === 'darwin') {
      const grantTarget = options.macGrantTarget ?? readMacAppGrantTarget(bin);
      if (cachedMacPerms === undefined) {
        unprobedPermsObserved = true;
        if (!controllerClosed) {
          void refreshMacPerms(true);
          schedulePermPoll();
        }
      }
      const perms = cachedMacPerms ?? UNPROBED_MAC_PERMISSIONS;
      if (perms.accessibility !== 'granted' || perms.screenRecording !== 'granted') {
        const nextStep = resolveMacNextStep({
          installed: true,
          perms,
          ...(grantTarget.version !== undefined ? { version: grantTarget.version } : {}),
        });
        return {
          binary: null,
          platform,
          env: driverEnv,
          unavailableReason: missingMacPermissionsDetail(perms, grantTarget, nextStep),
        };
      }
    }
    return {
      binary: bin,
      platform,
      env: driverEnv,
      ...(embeddedSocket !== undefined ? { embeddedSocket } : {}),
      unavailableReason: null,
    };
  };

  const runInstall = async (): Promise<MachineDesktop> => {
    if (platform === 'linux' && linuxController !== null) {
      const isWaylandOnly =
        displayOf(env, linuxStreamDeps()) === undefined && (env.WAYLAND_DISPLAY ?? '') !== '';
      if (!isWaylandOnly && !linuxController.current().ready) {
        const linuxRes = await linuxController.install();
        if (!linuxRes.ready) {
          options.onStateChange?.();
          return current();
        }
      }
      if (resolveBinary() !== null) {
        installPhase = 'idle';
        installDetail = undefined;
        options.onStateChange?.();
        return current();
      }
    }

    const release =
      options.releaseOverride !== undefined
        ? options.releaseOverride
        : cuaReleaseFor(platform, arch);
    if (release === null) {
      installPhase = 'failed';
      installDetail = `automatic cua-driver install is unavailable on ${platform}-${arch}`;
      options.onStateChange?.();
      return current();
    }

    if (platform === 'darwin') {
      const existingBin = resolveBinary();
      if (existingBin !== null) {
        const ver = await execCmd(existingBin, ['--version']).catch(() => null);
        if (ver?.stdout.includes(release.version)) {
          installPhase = 'idle';
          installDetail = undefined;
          await refreshMacPerms(false);
          options.onStateChange?.();
          return current();
        }
      }
    }

    installPhase = 'installing';
    installDetail = undefined;
    options.onStateChange?.();

    const staging = mkdtempSync(
      join(cuaInstallStagingParent(platform, options.cairnHome), '.cairn-cua-install-'),
    );
    try {
      const parsedUrl = new URL(release.url);
      const allowLoopbackHttp =
        parsedUrl.protocol === 'http:' &&
        (parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost');
      const downloaded = await safeFetch(fetchImpl, release.url, {
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        maxBytes: MAX_DOWNLOAD_BYTES,
        allowLoopbackHttp,
      });
      if (!downloaded.ok) {
        throw new Error(`cua-driver download failed (HTTP ${downloaded.status})`);
      }
      const actualSha = createHash('sha256').update(downloaded.bytes).digest('hex');
      if (actualSha !== release.sha256) {
        throw new Error(
          `cua-driver archive checksum mismatch (expected ${release.sha256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
        );
      }

      const tarball = join(staging, 'cua-driver.tar.gz');
      const unpacked = join(staging, 'unpacked');
      writeFileSync(tarball, downloaded.bytes);
      mkdirSync(unpacked, { recursive: true });
      await execCmd('tar', ['-xzf', tarball, '-C', unpacked]);

      await mcpClient.close();

      if (platform === 'darwin') {
        const srcApp = findExtractedFile(unpacked, 'CuaDriver.app');
        if (srcApp === null) {
          throw new Error('downloaded macOS archive does not contain CuaDriver.app');
        }
        await execCmd('codesign', ['--verify', '--deep', '--strict', srcApp]);
        const oldBin = resolveBinary();
        if (oldBin !== null) {
          await execCmd(oldBin, ['stop']).catch(() => {});
        }
        let appDest = '/Applications/CuaDriver.app';
        try {
          accessSync('/Applications', constants.W_OK);
        } catch {
          const userApps = join(homedir(), 'Applications');
          mkdirSync(userApps, { recursive: true });
          appDest = join(userApps, 'CuaDriver.app');
        }
        const backup = `${appDest}.cairn-backup-${process.pid}`;
        rmSync(backup, { recursive: true, force: true });
        const hadExisting = existsSync(appDest);
        if (hadExisting) renameSync(appDest, backup);
        try {
          await execCmd('ditto', [srcApp, appDest]);
          await execCmd('codesign', ['--verify', '--deep', '--strict', appDest]);
          if (isExecutable(LSREGISTER_PATH)) {
            await execCmd(LSREGISTER_PATH, ['-f', appDest]).catch(() => {});
          }
          rmSync(backup, { recursive: true, force: true });
        } catch (err) {
          rmSync(appDest, { recursive: true, force: true });
          if (hadExisting && existsSync(backup)) renameSync(backup, appDest);
          throw err;
        }
      } else {
        const srcBin = findExtractedFile(unpacked, CUA_BINARY_NAME);
        if (srcBin === null) {
          throw new Error('downloaded archive does not contain cua-driver binary');
        }
        const root = toolInstallRoot(options.cairnHome, 'cua-driver');
        ensurePrivateDir(root);
        const releasesDir = join(root, 'releases');
        ensurePrivateDir(releasesDir);
        const versionDir = join(releasesDir, `${release.version}-${platform}-${arch}`);
        rmSync(versionDir, { recursive: true, force: true });
        mkdirSync(versionDir, { recursive: true });
        const destBin = join(versionDir, CUA_BINARY_NAME);
        renameSync(srcBin, destBin);
        chmodSync(destBin, 0o755);

        const themeSrc = findExtractedFile(unpacked, 'cua-cursor-theme');
        if (themeSrc !== null) {
          const destTheme = join(versionDir, 'cua-cursor-theme');
          renameSync(themeSrc, destTheme);
          chmodSync(destTheme, 0o755);
        }

        const { stdout } = await execCmd(destBin, ['--version']);
        if (!stdout.includes(release.version)) {
          throw new Error(`cua-driver validation failed: ${stdout.trim().slice(0, 120)}`);
        }

        const currentLink = join(root, 'current');
        const tmpLink = join(root, `.current-${process.pid}`);
        rmSync(tmpLink, { recursive: true, force: true });
        symlinkSync(versionDir, tmpLink);
        try {
          renameSync(tmpLink, currentLink);
        } catch {
          rmSync(currentLink, { recursive: true, force: true });
          renameSync(tmpLink, currentLink);
        }
      }

      installPhase = 'idle';
      installDetail = undefined;
      await refreshMacPerms(true);
    } catch (error) {
      installPhase = 'failed';
      installDetail =
        error instanceof Error && error.message !== ''
          ? error.message.slice(0, 400)
          : 'cua-driver installation failed';
      options.log?.(`desktop cua-driver install failed: ${installDetail}`);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }

    options.onStateChange?.();
    return current();
  };

  const install = (): Promise<MachineDesktop> => {
    if (installingPromise !== null) return installingPromise;
    const p = runInstall().finally(() => {
      if (installingPromise === p) installingPromise = null;
    });
    installingPromise = p;
    return p;
  };

  const openPermissionSettings = async (
    permission?: 'accessibility' | 'screenRecording',
  ): Promise<void> => {
    if (platform !== 'darwin') return;
    await refreshMacPerms(true);
    let targetUrl: string;
    if (permission === 'accessibility') {
      targetUrl = MACOS_ACCESSIBILITY_SETTINGS_URL;
    } else if (permission === 'screenRecording') {
      targetUrl = MACOS_SCREEN_RECORDING_SETTINGS_URL;
    } else if (
      cachedMacPerms?.accessibility === 'granted' &&
      cachedMacPerms.screenRecording !== 'granted'
    ) {
      targetUrl = MACOS_SCREEN_RECORDING_SETTINGS_URL;
    } else {
      targetUrl = MACOS_ACCESSIBILITY_SETTINGS_URL;
    }
    // Never invoke raw `cua-driver serve` on macOS: open the exact System Settings Privacy pane.
    await execCmd('/usr/bin/open', [targetUrl]);
    for (const delay of [1_500, 3_500, 6_000, 10_000, 15_000]) {
      scheduleTimer(() => {
        void refreshMacPerms(true);
      }, delay);
    }
  };

  const startDriver = async (): Promise<void> => {
    if (platform !== 'darwin') return;
    const appPath = options.macGrantTarget?.path ?? DEFAULT_MAC_GRANT_TARGET.path;
    const targetApp =
      options.macGrantTarget === undefined && !existsSync(appPath) ? 'CuaDriver' : appPath;
    // Launch CuaDriver.app under its own macOS LaunchServices identity (com.trycua.driver,
    // parent_pid: 1) in the background without stealing focus — never run raw `cua-driver serve`.
    await execCmd('/usr/bin/open', ['-g', '-a', targetApp]);
    for (const delay of [300, 1_000, 2_500, 4_500]) {
      scheduleTimer(() => {
        void refreshMacPerms(true);
      }, delay);
    }
  };

  const trackActiveScreenConnection = (
    connection: ComputerScreenConnection,
    signal: AbortSignal,
  ): ComputerScreenConnection => {
    if (!lockDetectionEnabled) return connection;
    activeScreenConnections += 1;
    if (activeScreenConnections === 1) {
      stopLockPoll();
      scheduleLockPoll();
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      signal.removeEventListener('abort', release);
      connection.stream.off('close', release);
      connection.stream.off('end', release);
      connection.stream.off('error', release);
      activeScreenConnections = Math.max(0, activeScreenConnections - 1);
      if (activeScreenConnections === 0) {
        stopLockPoll();
        scheduleLockPoll();
      }
    };
    if (signal.aborted || connection.stream.destroyed || connection.stream.closed) {
      release();
    } else {
      signal.addEventListener('abort', release, { once: true });
      connection.stream.once('close', release);
      connection.stream.once('end', release);
      connection.stream.once('error', release);
    }
    return {
      stream: connection.stream,
      close: async () => {
        release();
        await connection.close();
      },
    };
  };

  const warmPool = createWarmDesktopStreamPool();
  const connectScreen = async (
    request: Pick<ComputerScreenRequest, 'kind'> & { signal: AbortSignal },
  ): Promise<ComputerScreenConnection> => {
    if (controllerClosed) {
      throw new Error('desktop controller is closed');
    }
    throwIfAborted(request.signal);
    if (lockDetectionEnabled && !controllerClosed) {
      void refreshMacLockState();
    }
    await awaitWithAbort(refreshMacPerms(false), request.signal);
    if (controllerClosed) {
      throw new Error('desktop controller is closed');
    }
    throwIfAborted(request.signal);
    const bin = resolveBinary();
    try {
      const connection = await connectDesktopScreen(request, {
        platform,
        arch,
        cairnHome: options.cairnHome,
        env,
        ...linuxStreamDeps(),
        ...options.screenDeps,
        ...(options.hasBinary !== undefined ? { hasBinary: options.hasBinary } : {}),
        cuaBinary: bin,
        ...(cachedMacPerms !== undefined ? { macPermissions: cachedMacPerms } : {}),
        ...(cachedMacScreenSharing !== undefined
          ? { macScreenSharing: cachedMacScreenSharing }
          : {}),
        mcpClient,
        warmPool,
      });
      if (controllerClosed || request.signal.aborted) {
        await Promise.resolve(connection.close()).catch(() => {});
        throw controllerClosed
          ? new Error('desktop controller is closed')
          : createAbortError(request.signal);
      }
      if (platform === 'darwin' && cachedMacScreenSharing?.ready === false) {
        cachedMacScreenSharing = { ready: true };
        options.onStateChange?.();
      }
      return trackActiveScreenConnection(connection, request.signal);
    } catch (error) {
      if (platform === 'darwin' && !controllerClosed && !request.signal.aborted) {
        const detail = error instanceof Error ? error.message : String(error);
        if (/Screen Sharing|VNC|RFB|5900/i.test(detail)) {
          cachedMacScreenSharing = { ready: false, detail };
          options.onStateChange?.();
        }
      }
      throw error;
    }
  };

  maybeAutoProvisionLinuxCua();

  return {
    current,
    refresh,
    resolveToolDriver,
    install,
    openPermissionSettings,
    startDriver,
    connectScreen,
    mcpClient,
    close: async () => {
      controllerClosed = true;
      activeScreenConnections = 0;
      stopPermPoll();
      stopLockPoll();
      for (const timer of scheduledTimers) clearTimeout(timer);
      scheduledTimers.clear();
      linuxController?.dispose();
      warmPool.dispose();
      await mcpClient.close();
    },
  };
}

async function ephemeralPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function openWhenListening(
  open: (port: number) => Socket,
  port: number,
  child: ChildProcess,
  signal: AbortSignal,
  sleep: (ms: number) => Promise<void>,
): Promise<Socket> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let exited = child.exitCode !== null;
  child.once('exit', () => {
    exited = true;
  });
  while (!exited && !signal.aborted && Date.now() < deadline) {
    const socket = open(port);
    const opened = await new Promise<boolean>((resolve) => {
      socket.once('connect', () => resolve(true));
      socket.once('error', () => resolve(false));
    });
    if (opened) return socket;
    socket.destroy();
    await sleep(READY_POLL_MS);
  }
  throw new Error(
    exited ? 'the desktop VNC server exited' : 'the desktop VNC server never came up',
  );
}

export async function writeSystemClipboard(
  text: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly display?: string;
  } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform === 'darwin') {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/bin/pbcopy', [], {
        env: { ...env, LANG: env.LANG ?? 'en_US.UTF-8', LC_ALL: env.LC_ALL ?? 'en_US.UTF-8' },
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      child.once('error', reject);
      child.once('exit', (code) =>
        code === 0 ? resolve() : reject(new Error(`pbcopy exited ${code ?? 'unknown'}`)),
      );
      child.stdin.end(text, 'utf8');
    });
    return;
  }
  if (platform === 'linux') {
    const display = displayOf(
      env,
      options.display !== undefined ? { display: options.display } : {},
    );
    const childEnv = display !== undefined ? { ...env, DISPLAY: display } : env;
    const candidates: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['xsel', ['-b', '-i']],
      ['xclip', ['-selection', 'clipboard', '-i']],
    ];
    for (const [cmd, args] of candidates) {
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(cmd, [...args], {
            env: childEnv,
            stdio: ['pipe', 'ignore', 'ignore'],
          });
          child.once('error', reject);
          child.once('exit', (code) =>
            code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code ?? 'unknown'}`)),
          );
          child.stdin.end(text, 'utf8');
        });
        return;
      } catch {}
    }
  }
}

/**
 * Serves this runner's own desktop as raw RFB bytes for one channel.
 * - Linux X11: starts `x11vnc` on loopback (`-viewonly` for `view` channels) and exits with the channel.
 * - macOS (and Wayland fallback): speaks standard RFB 3.8 (`SecurityType = None`) backed by `cua-driver`
 *   screen captures, strictly ignoring client pointer/key messages on `view` channels.
 */
export async function connectDesktopScreen(
  request: Pick<ComputerScreenRequest, 'kind'> & { signal: AbortSignal },
  deps: DesktopStreamDeps = {},
): Promise<ComputerScreenConnection> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  let effectiveDeps = deps;
  if (platform === 'darwin' && deps.macPermissions === undefined) {
    throwIfAborted(request.signal);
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
    if (cuaBin !== null) {
      const macPermissions = await probeMacPermissionsAsync(
        cuaBin,
        MAC_PERMISSION_PROBE_TIMEOUT_MS,
        request.signal,
      );
      throwIfAborted(request.signal);
      effectiveDeps = { ...deps, cuaBinary: cuaBin, macPermissions };
    }
  }
  const probe = probeDesktop(effectiveDeps);
  if (!probe.ready) throw new Error(`the desktop is unavailable (${probe.reason})`);
  if (request.kind === 'terminal') throw new Error('the desktop has no terminal');

  const display = displayOf(env, deps);
  if (platform === 'linux' && display !== undefined) {
    const run =
      deps.spawnProcess ?? ((command, args) => spawn(command, [...args], { stdio: 'ignore' }));
    const openSocket = deps.openSocket ?? ((target) => netConnect(target, '127.0.0.1'));
    const sleep = deps.sleep ?? sleepMs;
    const warmIdleTtlMs = resolveWarmVncIdleTtlMs(deps, env);
    if (warmIdleTtlMs <= 0) {
      run('xset', ['-display', display, 'dpms', 'force', 'on']).once('error', () => {});
      const port = await (deps.freePort ?? ephemeralPort)();
      const child = run(VNC_BINARY, [
        '-display',
        display,
        '-localhost',
        '-nopw',
        '-noxdamage',
        '-once',
        '-rfbport',
        String(port),
        '-q',
      ]);
      let socket: Socket;
      try {
        socket = await openWhenListening(openSocket, port, child, request.signal, sleep);
      } catch (error) {
        terminateVncChild(child);
        throw error;
      }
      socket.once('close', () => terminateVncChild(child));
      return {
        stream: socket,
        close: () => {
          socket.destroy();
          terminateVncChild(child);
        },
      };
    }

    const pool = deps.warmPool ?? defaultWarmDesktopStreamPool;
    const attachToWarmEntry = async (entry: WarmVncEntry): Promise<ComputerScreenConnection> => {
      if (entry.idleTimer !== null) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      entry.activeConnections += 1;
      let socket: Socket;
      try {
        socket = await openWhenListening(
          openSocket,
          entry.port,
          entry.child,
          request.signal,
          sleep,
        );
      } catch (error) {
        entry.activeConnections = Math.max(0, entry.activeConnections - 1);
        throw error;
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        entry.activeConnections = Math.max(0, entry.activeConnections - 1);
        if (entry.activeConnections === 0 && pool.get(display) === entry) {
          if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
          const timer = setTimeout(() => {
            if (entry.activeConnections === 0 && pool.get(display) === entry) {
              pool.evict(display, true);
            }
          }, warmIdleTtlMs);
          timer.unref?.();
          entry.idleTimer = timer;
        }
      };
      socket.once('close', release);
      return {
        stream: socket,
        close: () => {
          socket.destroy();
          release();
        },
      };
    };

    const existing = pool.get(display);
    if (existing !== undefined && existing.child.exitCode === null && !existing.child.killed) {
      try {
        return await attachToWarmEntry(existing);
      } catch {
        pool.evict(display, true);
      }
    } else if (existing !== undefined) {
      pool.evict(display, false);
    }

    run('xset', ['-display', display, 'dpms', 'force', 'on']).once('error', () => {});
    const port = await (deps.freePort ?? ephemeralPort)();
    const child = run(VNC_BINARY, [
      '-display',
      display,
      '-localhost',
      '-nopw',
      '-noxdamage',
      '-forever',
      '-shared',
      '-rfbport',
      String(port),
      '-q',
    ]);
    const entry: WarmVncEntry = {
      display,
      port,
      child,
      activeConnections: 0,
      idleTimer: null,
    };
    pool.set(display, entry);
    child.once('exit', () => {
      if (pool.get(display) === entry) {
        pool.evict(display, false);
      }
    });
    try {
      return await attachToWarmEntry(entry);
    } catch (error) {
      pool.evict(display, true);
      throw error;
    }
  }

  if (platform === 'darwin') {
    throwIfAborted(request.signal);
    const vncPassword = await awaitWithAbort(
      resolveLocalVncPassword({
        ...(deps.macVncPassword !== undefined ? { explicitPassword: deps.macVncPassword } : {}),
        env,
        ...(deps.cairnHome !== undefined ? { cairnHome: deps.cairnHome } : {}),
      }),
      request.signal,
    );
    throwIfAborted(request.signal);
    const explicitArdUsername = deps.macArdUsername ?? env.CAIRN_MAC_ARD_USERNAME;
    const unlockCreds =
      explicitArdUsername !== undefined && explicitArdUsername !== '' && vncPassword !== undefined
        ? undefined
        : await awaitWithAbort(
            loadMacUnlockCredentials({
              platform,
              ...(deps.macUnlockServiceName !== undefined
                ? { serviceName: deps.macUnlockServiceName }
                : {}),
            }),
            request.signal,
          );
    throwIfAborted(request.signal);
    const password =
      explicitArdUsername !== undefined && explicitArdUsername !== '' && vncPassword !== undefined
        ? vncPassword
        : (unlockCreds?.password ?? vncPassword);
    const ardUsername =
      explicitArdUsername !== undefined && explicitArdUsername !== ''
        ? explicitArdUsername
        : unlockCreds?.username;
    const openSocket = deps.openSocket;
    return await connectMacVncStream({
      host: deps.macVncHost ?? MAC_SCREEN_SHARING_HOST,
      port: deps.macVncPort ?? MAC_SCREEN_SHARING_PORT,
      ...(password !== undefined ? { password } : {}),
      ...(ardUsername !== undefined && ardUsername !== '' ? { ardUsername } : {}),
      signal: request.signal,
      ...(openSocket !== undefined ? { openSocket: (targetPort) => openSocket(targetPort) } : {}),
    });
  }

  throw new Error(`the desktop stream is unavailable on ${platform}`);
}
