import type { ChildProcess } from 'node:child_process';
import { accessSync, constants, readdirSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type {
  ComputerScreenRequest,
  DesktopPermissionState,
  MachineDesktop,
  MachineDesktopGrantTarget,
} from '@cairn/shared';
import { isMuslLinux } from '../backend/managed-runtime.js';
import type { ComputerScreenConnection } from '../browser/agent-browser-stream.js';
import { ensurePrivateDir } from '../machine/private-fs.js';
import type { CuaDriverMcpClient } from './cua-driver-mcp.js';
import { type LinuxDesktopDeps, resolveLinuxDisplay } from './linux-desktop-install.js';
import type { MacLockscreenState } from './mac-lockscreen.js';
import type { FrameH264AccessUnitInput } from './mac-screen-capture.js';

export function toolInstallRoot(cairnHome: string, name: string): string {
  return join(cairnHome, 'tools', name);
}

export const VNC_BINARY = 'x11vnc';
export const CUA_BINARY_NAME = 'cua-driver';
export const CUA_WINDOWS_BINARY_NAME = 'cua-driver.exe';
export function cuaBinaryNameFor(platform: NodeJS.Platform): string {
  return platform === 'win32' ? CUA_WINDOWS_BINARY_NAME : CUA_BINARY_NAME;
}

export function win32CuaCandidates(input: {
  readonly cairnHome?: string | undefined;
  readonly home?: string | undefined;
  readonly localAppData?: string | undefined;
}): readonly string[] {
  return [
    ...(input.cairnHome !== undefined
      ? [join(toolInstallRoot(input.cairnHome, 'cua-driver'), 'current', CUA_WINDOWS_BINARY_NAME)]
      : []),
    ...(input.home !== undefined && input.home !== ''
      ? [
          join(input.home, '.cua-driver', 'packages', 'current', CUA_WINDOWS_BINARY_NAME),
          join(input.home, '.local', 'bin', CUA_WINDOWS_BINARY_NAME),
        ]
      : []),
    ...(input.localAppData !== undefined && input.localAppData !== ''
      ? [
          join(input.localAppData, 'cua-driver', 'packages', 'current', CUA_WINDOWS_BINARY_NAME),
          join(input.localAppData, 'Programs', 'cua-driver', CUA_WINDOWS_BINARY_NAME),
          join(input.localAppData, 'CuaDriver', CUA_WINDOWS_BINARY_NAME),
        ]
      : []),
  ];
}
export const CUA_WINDOWS_INSTALL_COMMAND = 'irm https://cua.ai/driver/install.ps1 | iex';
export const READY_TIMEOUT_MS = 5_000;
export const READY_POLL_MS = 100;
export const MAC_PERMISSIONS_GRANTED_TTL_MS = 30_000;
export const MAC_PERMISSIONS_DENIED_TTL_MS = 5_000;
export const MAC_PERMISSIONS_POLL_MS = 4_000;
export const MAC_LOCK_ACTIVE_POLL_MS = 10_000;
export const MAC_PERMISSION_PROBE_TIMEOUT_MS = 8_000;
export const MAC_AUTO_START_COOLDOWN_MS = 15_000;

export const UNPROBED_MAC_PERMISSIONS: MacDesktopPermissions = {
  accessibility: 'unknown',
  screenRecording: 'unknown',
  detail: 'Could not read CuaDriver.app permission status',
};

export const FALLBACK_MAC_LOCKSCREEN_STATE: MacLockscreenState = {
  screenLocked: false,
  onConsole: true,
  loginWindow: false,
  source: 'fallback',
};

export function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

export function createAbortError(signal: AbortSignal): Error {
  const err = new Error('desktop screen connection aborted');
  err.name = 'AbortError';
  if (signal.reason !== undefined) {
    err.cause = signal.reason;
  }
  return err;
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw createAbortError(signal);
  }
}

export function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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

export function invokeAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

export const CUA_DRIVER_VERSION = '0.73.7';
export const CUA_DRIVER_MIN_SELF_CHECK_VERSION = '0.70.0';
export const DEFAULT_MAC_GRANT_TARGET: MachineDesktopGrantTarget = {
  appName: 'CuaDriver',
  bundleId: 'com.trycua.driver',
  path: '/Applications/CuaDriver.app',
};
export const CUA_DRIVER_INSTALL_COMMAND = 'curl -fsSL https://cua.ai/driver/install.sh | bash';
export const CUA_RELEASE_BASE = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}`;

export const MACOS_ACCESSIBILITY_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
export const MACOS_SCREEN_RECORDING_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';

export const LSREGISTER_PATH =
  '/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister';

export interface CuaReleaseAsset {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly isMacBundle?: boolean;
  readonly archiveFormat?: 'tar.gz' | 'zip';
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
  'win32-x64': {
    version: CUA_DRIVER_VERSION,
    url: `${CUA_RELEASE_BASE}/cua-driver-rs-${CUA_DRIVER_VERSION}-windows-x86_64-binary.zip`,
    sha256: '6c631eabe1504c613d16567a2df245c441a7f37f11ca7818416e5085f9b2d8c3',
    archiveFormat: 'zip',
  },
  'win32-arm64': {
    version: CUA_DRIVER_VERSION,
    url: `${CUA_RELEASE_BASE}/cua-driver-rs-${CUA_DRIVER_VERSION}-windows-arm64-binary.zip`,
    sha256: '61699be20963de8b535d60717da7c5205e416656da2d4e112dd13ccf46590190',
    archiveFormat: 'zip',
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

export interface DesktopStreamDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  cairnHome?: string;
  env?: NodeJS.ProcessEnv;
  display?: string;
  home?: string;
  uid?: number;
  hasBinary?: (name: string) => boolean;
  cuaBinary?: string | null;
  macPermissions?: MacDesktopPermissions;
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
  windowsCaptureSource?: () => Promise<FrameH264AccessUnitInput | null>;
}

export const DEFAULT_WARM_VNC_IDLE_TTL_MS = 180_000;

export interface WarmVncEntry {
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

export const DEFAULT_VNC_KILL_GRACE_MS = 2_000;

export function isExecutable(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (filePath === '') return false;
  try {
    accessSync(filePath, platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const rawPath = env.PATH ?? (platform === 'win32' ? env.Path : undefined) ?? '';
  const sep = platform === 'win32' ? ';' : delimiter;
  for (const dir of rawPath.split(sep)) {
    if (dir === '') continue;
    const candidate = join(dir, name);
    if (isExecutable(candidate, platform)) return candidate;
  }
  return null;
}

export function displayOf(
  env: NodeJS.ProcessEnv,
  deps: DesktopStreamDeps = {},
): string | undefined {
  if (deps.display !== undefined && deps.display !== '') return deps.display;
  const display = env.DISPLAY;
  if (display !== undefined && display !== '') return display;
  return resolveLinuxDisplay(env, {
    ...(deps.socketExists !== undefined ? { socketExists: deps.socketExists } : {}),
  });
}

export function hasLinuxDisplay(env: NodeJS.ProcessEnv, deps: DesktopStreamDeps = {}): boolean {
  return displayOf(env, deps) !== undefined || (env.WAYLAND_DISPLAY ?? '') !== '';
}

export function cuaReleaseFor(
  platform: NodeJS.Platform,
  arch: string,
  musl = platform === 'linux' && isMuslLinux(),
): CuaReleaseAsset | null {
  if (musl) return null;
  return CUA_DRIVER_RELEASES[`${platform}-${arch}`] ?? null;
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

export function findExtractedFile(dir: string, targetName: string): string | null {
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

export function runningUnderVitest(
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

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveWin32CuaDriverBinary(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly home?: string | undefined;
  readonly cairnHome?: string | undefined;
  readonly hasBinary?: ((name: string) => boolean) | undefined;
}): string | null {
  for (const candidate of win32CuaCandidates({
    cairnHome: options.cairnHome,
    home: options.home,
    localAppData: options.env.LOCALAPPDATA,
  })) {
    if (isExecutable(candidate, 'win32')) return candidate;
  }
  const onPathExe = findOnPath(CUA_WINDOWS_BINARY_NAME, options.env, 'win32');
  if (onPathExe !== null) return onPathExe;
  if (
    options.hasBinary?.(CUA_WINDOWS_BINARY_NAME) === true ||
    options.hasBinary?.(CUA_BINARY_NAME) === true
  ) {
    return CUA_WINDOWS_BINARY_NAME;
  }
  return null;
}
