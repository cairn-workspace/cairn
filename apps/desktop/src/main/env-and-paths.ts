import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { format } from 'node:util';
import {
  ACCESS_TOKEN_FILE_NAME,
  createDesktopShellDescriptor,
  type DesktopActivity,
  type DesktopMenuCommand,
  parseAccessTokenFile,
  type RemoteVersionState,
} from '@cairn/shared';
import type { ShellEnvironmentPatch } from '@cairn/shared/shell-env';
import {
  app,
  BrowserWindow,
  dialog,
  type MessageBoxOptions,
  type MessageBoxReturnValue,
  type UtilityProcess,
} from 'electron';
import { activeConnectionOf, readConnectionCatalog } from '../connections.js';
import type { createDesktopNotificationController } from '../desktop-notifications.js';
import {
  type DesktopLocale,
  readPersistedDesktopLocale,
  resolvedDesktopLocale,
  resolveWindowLocale,
} from '../locale.js';
import type { OfflineRecoveryController } from '../offline-recovery.js';
import type { CapturePage } from '../page-capture.js';
import type { RemoteVersionController } from '../remote-version.js';
import type { LocalRunner } from '../runner.js';
import { runnerHomeFor } from '../runner-home.js';
import { createServerLog } from '../server-log.js';
import type { GuardAction, GuardEvent } from '../update-guard.js';
import { BACKGROUND_LAUNCH_FLAG, runningBundle, type Updater } from '../updater.js';
import type { WindowStateStore } from '../window-state.js';

export const LOOPBACK = '127.0.0.1';
export const READY_TIMEOUT_MS = 60_000;
export const READY_POLL_MS = 250;
export const STOP_TIMEOUT_MS = 10_000;
export const SERVER_RESTART_MAX = 3;
export const SERVER_RESTART_STABLE_MS = 60_000;
export const UPDATE_FIRST_CHECK_MS = 10_000;
export const UPDATE_CHECK_EVERY_MS = 5 * 60 * 1000;
export const UPDATE_CHECK_ON_FOCUS_AFTER_MS = 10 * 60 * 1000;
export const HEALTH_PROBE_MS = 5_000;
export const HEALTH_PROBE_TIMEOUT_MS = 5_000;
export const IDLE_TICK_MS = 60_000;
export const BOOT_LOCK_WAIT_MS = 60_000;
export const SERVED_RUNNER_RECHECK_MS = 30_000;
export const NEW_TASK_SHORTCUT = 'Control+Alt+N';
export const TRAY_FIRST_HEIGHT = 440;
export const TRAY_MAX_HEIGHT = 900;
export const TRAY_REFRESH_MS = 2_000;
export const TRAY_REOPEN_GUARD_MS = 250;
export const TRAY_QUEUED_OPEN_MS = 2_000;
export const ERR_ABORTED = -3;
export const TRAY_LIGHT_FILL = '#f6f6f6';
export const TRAY_DARK_FILL = '#2b2b2b';
export const NATIVE_TRAY_RESTART_MAX = 3;
export const NATIVE_TRAY_STABLE_MS = 60_000;
export const IS_MAC = process.platform === 'darwin';
export const BACKGROUND_LAUNCH = process.argv.includes(BACKGROUND_LAUNCH_FLAG);
export const MENU_COMMANDS: ReadonlySet<string> = new Set<DesktopMenuCommand>([
  'settings',
  'new-task',
  'search',
]);

export interface RunningServer {
  process: UtilityProcess;
  origin: string;
  exitCode: number | null;
}

export interface VersionGuard {
  step(event: GuardEvent, reason: string): Promise<GuardAction>;
  rollingBack(): boolean;
  settled(): boolean;
}

export interface DesktopRestartActions {
  restartApp: (args: string[], rememberWindow: () => void, quit?: () => void) => void;
  restartForSwitch: () => void;
  switchDesktopHost: (userData: string, id: string) => void;
}

export const desktopRuntime = {
  server: null as RunningServer | null,
  serverOtelFile: null as string | null,
  desktopShellEnv: {} as ShellEnvironmentPatch,
  mainWindow: null as BrowserWindow | null,
  bootSplashWindow: null as BrowserWindow | null,
  bootFailed: false,
  appOrigin: null as string | null,
  remoteClerkIssuer: null as string | null,
  localHostOwned: false,
  showingOfflinePage: false,
  expectedOfflineUrl: null as string | null,
  offlineRecovery: null as OfflineRecoveryController | null,
  activeRemoteHostName: null as string | null,
  mainWindowShown: false,
  windowState: null as WindowStateStore | null,
  tray: null as { refreshLocale: () => void; destroy: () => void } | null,
  trayOpenUntil: 0,
  runner: null as LocalRunner | null,
  runnerStarting: null as Promise<void> | null,
  quitting: false,
  updater: null as Updater | null,
  remoteVersion: null as RemoteVersionController | null,
  remoteVersionState: null as RemoteVersionState | null,
  publishRemoteState: null as ((state: RemoteVersionState) => void) | null,
  hostUpdateRequestHandler: null as (() => void) | null,
  hostIdleState: { remoteRequested: false, serverBusy: false },
  pageActivity: null as DesktopActivity | null,
  openMessageBoxes: 0,
  launchActivationPending: BACKGROUND_LAUNCH,
  activeGuard: null as VersionGuard | null,
  desktopClientId: randomUUID(),
  desktopPresenceSeq: 0,
  screenLockedState: false,
  notificationController: null as ReturnType<typeof createDesktopNotificationController> | null,
  otelHeaderLogSecrets: [] as string[],
  ownerTokenLogSecret: null as string | null,
  currentRunnerHome: null as string | null,
  ownerChannelKey: randomBytes(32).toString('base64url'),
  pageCapture: null as CapturePage | null,
  onWindowShow: null as (() => void) | null,
  onStartHealthWatch: null as ((running: RunningServer, guard: VersionGuard | null) => void) | null,
};

export function cairnHome(): string {
  return join(app.getPath('userData'), 'home');
}

export function logSecrets(): string[] {
  if (desktopRuntime.ownerTokenLogSecret === null) {
    try {
      desktopRuntime.ownerTokenLogSecret = parseAccessTokenFile(
        readFileSync(join(cairnHome(), ACCESS_TOKEN_FILE_NAME), 'utf8'),
      );
    } catch (error) {
      console.debug('cairn: recoverable operation failed', error);
    }
  }
  return desktopRuntime.ownerTokenLogSecret === null
    ? desktopRuntime.otelHeaderLogSecrets
    : [...desktopRuntime.otelHeaderLogSecrets, desktopRuntime.ownerTokenLogSecret];
}

export function runnerHome(): string {
  return runnerHomeFor({
    userData: app.getPath('userData'),
    defaultUserData: join(app.getPath('appData'), app.getName()),
    bundle: runningBundle(),
    installedBundle: '/Applications/Cairn.app',
    home: homedir(),
  });
}

export function bundledRoot(name: string): string {
  return app.isPackaged ? join(process.resourcesPath, name) : join(app.getAppPath(), name);
}

export function isWebUrl(url: string): boolean {
  return url.startsWith('https://') || url.startsWith('http://');
}

export async function windowLocale(): Promise<DesktopLocale> {
  const seen = new Set<BrowserWindow>();
  const ordered: BrowserWindow[] = [];
  for (const window of [desktopRuntime.mainWindow, ...BrowserWindow.getAllWindows()]) {
    if (window === null || seen.has(window)) continue;
    seen.add(window);
    ordered.push(window);
  }
  return resolveWindowLocale(
    ordered.map((window) => {
      const destroyed = window.isDestroyed() || window.webContents.isDestroyed();
      return {
        destroyed,
        loading: !destroyed && window.webContents.isLoadingMainFrame(),
        url: destroyed ? '' : window.webContents.getURL(),
        readLang: () => window.webContents.executeJavaScript('document.documentElement.lang'),
      };
    }),
    app.getLocale(),
  );
}

export function desktopUiLocale(): DesktopLocale {
  return resolvedDesktopLocale(
    readPersistedDesktopLocale(app.getPath('userData')),
    app.getLocale(),
  );
}

export function shellDescriptorArg(): string {
  const localMode =
    activeConnectionOf(readConnectionCatalog(app.getPath('userData'))).kind === 'local';
  return `--cairn-shell=${JSON.stringify(
    createDesktopShellDescriptor({
      shellVersion: app.getVersion(),
      localMode,
      isMac: IS_MAC,
    }),
  )}`;
}

export async function messageBox(options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
  desktopRuntime.openMessageBoxes += 1;
  try {
    return await dialog.showMessageBox(options);
  } finally {
    desktopRuntime.openMessageBoxes -= 1;
  }
}

export function captureMainConsole(): void {
  const log = createServerLog(join(app.getPath('userData'), 'logs', 'main.log'), logSecrets);
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      log.write(`${new Date().toISOString()} ${level} ${format(...args)}\n`);
    };
  }
}
