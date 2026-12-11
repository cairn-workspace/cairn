import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DESKTOP_SHELL_USER_AGENT, isAppPath, isSecureHostOrigin } from '@cairn/shared';
import {
  app,
  BrowserWindow,
  clipboard,
  type IpcMainEvent,
  ipcMain,
  Menu,
  screen,
  shell,
} from 'electron';
import { activeConnectionOf, readConnectionCatalog } from '../connections.js';
import { installContextMenu } from '../context-menu.js';
import { desktopLocale, readPersistedDesktopLocale, resolvedDesktopLocale } from '../locale.js';
import { offlinePageHtml } from '../offline-page.js';
import { createOfflineRecovery } from '../offline-recovery.js';
import {
  parseRelaunchWindow,
  RELAUNCH_WINDOW_FILE_NAME,
  type RelaunchWindow,
  relaunchWindowAtRoot,
  relaunchWindowOf,
  restoredUrl,
} from '../relaunch-window.js';
import {
  isAllowedRemoteAuthUrl,
  isAllowedSameOriginArtifactUrl,
  isOfflineHttpStatus,
  isSameOriginUrl,
} from '../remote-auth.js';
import { messageOf } from '../updater.js';
import {
  clampBounds,
  createWindowStateStore,
  DEFAULT_WINDOW_SIZE,
  MIN_WINDOW_SIZE,
  WINDOW_STATE_FILE_NAME,
  type WindowStateStore,
} from '../window-state.js';
import {
  BACKGROUND_LAUNCH,
  desktopRuntime,
  ERR_ABORTED,
  isWebUrl,
  MENU_COMMANDS,
  shellDescriptorArg,
} from './env-and-paths.js';
import {
  broadcastDesktopPresence,
  isRemoteClerkOrigin,
  probeOriginReachable,
  refreshRemoteClerkIssuer,
} from './presence-and-network.js';

export function windowStateStore(): WindowStateStore {
  if (desktopRuntime.windowState !== null) return desktopRuntime.windowState;
  const path = join(app.getPath('userData'), WINDOW_STATE_FILE_NAME);
  desktopRuntime.windowState = createWindowStateStore({
    read: () => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return null;
      }
    },
    write: (contents) => writeFileSync(path, contents),
  });
  return desktopRuntime.windowState;
}

function restoredBounds(store: WindowStateStore) {
  const saved = store.current().bounds;
  if (saved === null) return DEFAULT_WINDOW_SIZE;
  return clampBounds(
    saved,
    screen.getAllDisplays().map((display) => display.workArea),
    screen.getPrimaryDisplay().workArea,
  );
}

function rememberWindow(window: BrowserWindow, store: WindowStateStore): void {
  const saveBounds = () => {
    if (!window.isFullScreen()) store.update({ bounds: window.getNormalBounds() });
  };
  window.on('resize', saveBounds);
  window.on('move', saveBounds);
  window.on('hide', () => store.flush());
}

function relaunchWindowPath(): string {
  return join(app.getPath('userData'), RELAUNCH_WINDOW_FILE_NAME);
}

export function rememberWindowForRelaunch(rootPage = false): void {
  const window = desktopRuntime.mainWindow;
  const origin = desktopRuntime.appOrigin;
  if (window === null || window.isDestroyed() || origin === null) return;
  const windowLike = {
    isVisible: () => desktopRuntime.mainWindowShown,
    isMinimized: () => window.isMinimized(),
    isMaximized: () => window.isMaximized(),
    isFullScreen: () => window.isFullScreen(),
    url: window.webContents.getURL(),
  };
  const saved = rootPage
    ? relaunchWindowAtRoot(windowLike, origin)
    : relaunchWindowOf(windowLike, origin);
  try {
    writeFileSync(relaunchWindowPath(), `${JSON.stringify(saved)}\n`);
  } catch (error) {
    console.error('could not remember the window for the relaunch:', messageOf(error));
  }
}

export function takeRelaunchWindow(): RelaunchWindow | null {
  const path = relaunchWindowPath();
  let raw: string | null = null;
  try {
    raw = readFileSync(path, 'utf8');
    rmSync(path, { force: true });
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
  return parseRelaunchWindow(raw);
}

function showRestored(window: BrowserWindow, restore: RelaunchWindow | null): void {
  if (restore === null) {
    window.show();
    return;
  }
  if (!restore.visible && BACKGROUND_LAUNCH) return;
  if (restore.maximized) window.maximize();
  if (BACKGROUND_LAUNCH) window.showInactive();
  else {
    window.show();
    app.focus({ steal: true });
  }
  if (restore.minimized) window.minimize();
  if (!restore.fullScreen) return;
  if (window.isFocused()) window.setFullScreen(true);
  else window.once('focus', () => window.setFullScreen(true));
}

function showOfflineFallback(window: BrowserWindow, origin: string, insecure = false): void {
  if (window.isDestroyed()) return;
  const userData = app.getPath('userData');
  const locale = resolvedDesktopLocale(readPersistedDesktopLocale(userData), app.getLocale());
  const html = offlinePageHtml({
    locale,
    hostName: desktopRuntime.activeRemoteHostName ?? new URL(origin).host,
    hostUrl: origin,
    remote: activeConnectionOf(readConnectionCatalog(userData)).kind === 'remote',
    insecure,
  });
  const offlineUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  desktopRuntime.expectedOfflineUrl = offlineUrl;
  desktopRuntime.showingOfflinePage = true;
  void window.loadURL(offlineUrl);
  if (!window.isVisible() && !BACKGROUND_LAUNCH) window.show();
}

export function reloadMainWindowPreserveDrafts(): void {
  const window = desktopRuntime.mainWindow;
  if (window === null || window.isDestroyed()) return;
  const runReload = (): void => {
    if (window.isDestroyed()) return;
    const token = Date.now();
    const done = (event: IpcMainEvent, received: unknown): void => {
      if (event.sender !== window.webContents || received !== token) return;
      ipcMain.removeListener('desktop-update:prepare-reload-done', done);
      clearTimeout(timeout);
      if (!window.isDestroyed()) window.webContents.reload();
    };
    const timeout = setTimeout(() => {
      ipcMain.removeListener('desktop-update:prepare-reload-done', done);
      if (!window.isDestroyed()) window.webContents.reload();
    }, 1_200);
    timeout.unref();
    ipcMain.on('desktop-update:prepare-reload-done', done);
    window.webContents.send('desktop-update:prepare-reload', token);
  };
  if (desktopRuntime.activeRemoteHostName !== null && desktopRuntime.appOrigin !== null) {
    if (desktopRuntime.offlineRecovery?.isShowingOfflinePage()) return;
    void probeOriginReachable(desktopRuntime.appOrigin).then((reachable) => {
      if (reachable) runReload();
    });
    return;
  }
  runReload();
}

export function openWindow(
  origin: string,
  restore: RelaunchWindow | null = null,
  initialPath?: string,
): BrowserWindow {
  const store = windowStateStore();
  const window = new BrowserWindow({
    ...restoredBounds(store),
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    show: false,
    title: 'Cairn',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: join(app.getAppPath(), 'dist', 'preload.cjs'),
      additionalArguments: [shellDescriptorArg()],
    },
  });
  window.webContents.setUserAgent(
    `${window.webContents.getUserAgent()} ${DESKTOP_SHELL_USER_AGENT}`,
  );
  installContextMenu(window.webContents, { clipboard, Menu }, desktopLocale);
  const clearQueuedTrayOpen = (): void => {
    desktopRuntime.trayOpenUntil = 0;
  };
  window.webContents.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') clearQueuedTrayOpen();
  });
  window.webContents.on('before-mouse-event', (_event, input) => {
    if (input.type === 'mouseDown') clearQueuedTrayOpen();
  });
  window.on('close', clearQueuedTrayOpen);
  window.on('minimize', clearQueuedTrayOpen);
  window.on('hide', clearQueuedTrayOpen);
  window.on('show', () => {
    if (desktopRuntime.mainWindow === window) desktopRuntime.mainWindowShown = true;
    desktopRuntime.onWindowShow?.();
    broadcastDesktopPresence();
  });
  window.on('hide', () => {
    if (desktopRuntime.mainWindow === window) desktopRuntime.mainWindowShown = false;
    broadcastDesktopPresence();
  });
  window.on('focus', broadcastDesktopPresence);
  window.on('blur', broadcastDesktopPresence);
  const publishFullScreen = (fullScreen: boolean): void => {
    if (!window.isDestroyed()) {
      window.webContents.send('desktop-shell:fullscreen', fullScreen);
    }
  };
  window.on('enter-full-screen', () => publishFullScreen(true));
  window.on('leave-full-screen', () => publishFullScreen(false));
  window.once('ready-to-show', () => showRestored(window, restore));
  const forgetActivity = (): void => {
    if (desktopRuntime.mainWindow === window) desktopRuntime.pageActivity = null;
  };
  window.webContents.on('render-process-gone', forgetActivity);
  window.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) forgetActivity();
  });
  window.on('close', (event) => {
    if (desktopRuntime.quitting) return;
    event.preventDefault();
    window.hide();
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedSameOriginArtifactUrl(url, origin)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          parent: window,
          width: 1120,
          height: 820,
          webPreferences: {
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
          },
        },
      };
    }
    if (
      desktopRuntime.activeRemoteHostName !== null &&
      isAllowedRemoteAuthUrl(url, origin, desktopRuntime.remoteClerkIssuer)
    ) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          parent: window,
          width: 480,
          height: 680,
          webPreferences: {
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
          },
        },
      };
    }
    if (isWebUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('did-create-window', (child) => {
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    child.webContents.on('will-navigate', (event, url) => {
      if (
        isAllowedSameOriginArtifactUrl(url, origin) ||
        (desktopRuntime.activeRemoteHostName !== null &&
          isAllowedRemoteAuthUrl(url, origin, desktopRuntime.remoteClerkIssuer))
      ) {
        return;
      }
      event.preventDefault();
      if (isWebUrl(url)) void shell.openExternal(url);
    });
  });
  window.webContents.on('will-navigate', (event, url) => {
    let targetOrigin: string | null = null;
    try {
      targetOrigin = new URL(url).origin;
    } catch {
      targetOrigin = null;
    }
    if (targetOrigin !== null && targetOrigin === origin) return;
    if (
      desktopRuntime.activeRemoteHostName !== null &&
      isAllowedRemoteAuthUrl(url, origin, desktopRuntime.remoteClerkIssuer)
    ) {
      return;
    }
    event.preventDefault();
    if (isWebUrl(url)) void shell.openExternal(url);
  });
  const initialUrl =
    initialPath !== undefined && isAppPath(initialPath)
      ? `${origin}${initialPath}`
      : restore === null
        ? origin
        : restoredUrl(origin, restore.path);
  // A remote page over plain http is not a secure context, so the window shows the page that asks for the
  // https address and never loads, probes or recovers to that origin.
  const insecure = desktopRuntime.activeRemoteHostName !== null && !isSecureHostOrigin(origin);
  desktopRuntime.offlineRecovery?.dispose();
  const recovery = createOfflineRecovery({
    origin,
    initialUrl,
    isRemote: desktopRuntime.activeRemoteHostName !== null,
    probe: () => (insecure ? Promise.resolve(false) : probeOriginReachable(origin)),
    onBeforeRecover: () =>
      isRemoteClerkOrigin() ? refreshRemoteClerkIssuer(origin) : Promise.resolve(),
    showOffline: () => showOfflineFallback(window, origin),
    loadUrl: (url) => {
      desktopRuntime.showingOfflinePage = false;
      desktopRuntime.expectedOfflineUrl = null;
      if (!window.isDestroyed()) void window.loadURL(url);
    },
    reload: () => {
      if (!window.isDestroyed()) window.webContents.reload();
    },
  });
  desktopRuntime.offlineRecovery = recovery;
  window.webContents.on('did-navigate', (_event, url, httpResponseCode) => {
    if (
      desktopRuntime.activeRemoteHostName !== null &&
      isOfflineHttpStatus(httpResponseCode) &&
      isSameOriginUrl(url, origin)
    ) {
      recovery.handleMainFrameFailure(url);
      return;
    }
    if (desktopRuntime.expectedOfflineUrl === null || url !== desktopRuntime.expectedOfflineUrl) {
      desktopRuntime.showingOfflinePage = false;
      desktopRuntime.expectedOfflineUrl = null;
      if (isSameOriginUrl(url, origin)) recovery.markLoaded(url);
    }
  });
  window.webContents.on('did-finish-load', () => {
    const url = window.webContents.getURL();
    if (!desktopRuntime.showingOfflinePage && isSameOriginUrl(url, origin)) {
      recovery.markLoaded(url);
      if (isRemoteClerkOrigin() && desktopRuntime.remoteClerkIssuer === null) {
        void refreshRemoteClerkIssuer(origin);
      }
      desktopRuntime.notificationController?.flushPendingNavigate();
    }
  });
  window.webContents.on(
    'did-fail-load',
    (_event, code, _description, validatedUrl, isMainFrame) => {
      if (
        !isMainFrame ||
        code === ERR_ABORTED ||
        desktopRuntime.activeRemoteHostName === null ||
        validatedUrl.startsWith('data:text/html')
      ) {
        return;
      }
      recovery.handleMainFrameFailure(validatedUrl);
    },
  );
  rememberWindow(window, store);
  if (insecure) showOfflineFallback(window, origin, true);
  else void window.loadURL(initialUrl);
  desktopRuntime.mainWindow = window;
  desktopRuntime.mainWindowShown = false;
  window.on('closed', () => {
    if (desktopRuntime.offlineRecovery === recovery) {
      recovery.dispose();
      desktopRuntime.offlineRecovery = null;
    }
    if (desktopRuntime.mainWindow === window) {
      desktopRuntime.mainWindow = null;
      desktopRuntime.mainWindowShown = false;
      desktopRuntime.pageActivity = null;
    }
    broadcastDesktopPresence();
  });
  return window;
}

export function focusWindow(): void {
  const window = desktopRuntime.mainWindow;
  if (window === null) {
    if (desktopRuntime.appOrigin !== null) openWindow(desktopRuntime.appOrigin);
    return;
  }
  app.focus({ steal: true });
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

export function sendToWindow(channel: string, payload: unknown): void {
  if (
    desktopRuntime.mainWindow === null &&
    channel === 'desktop-navigate' &&
    typeof payload === 'string' &&
    isAppPath(payload) &&
    desktopRuntime.appOrigin !== null
  ) {
    app.focus({ steal: true });
    openWindow(desktopRuntime.appOrigin, null, payload);
    return;
  }
  focusWindow();
  desktopRuntime.mainWindow?.webContents.send(channel, payload);
}

export function openFromTray(target: unknown): void {
  if (typeof target !== 'object' || target === null) return;
  const { kind, path, command } = target as Partial<Record<string, unknown>>;
  if (kind === 'path' && isAppPath(path)) sendToWindow('desktop-navigate', path);
  else if (kind === 'command' && typeof command === 'string' && MENU_COMMANDS.has(command))
    sendToWindow('desktop-menu', command);
}
