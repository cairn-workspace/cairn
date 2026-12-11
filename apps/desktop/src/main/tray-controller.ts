import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { release } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DESKTOP_SHELL_USER_AGENT,
  DESKTOP_TRAY_PATH,
  type DesktopRunnerState,
  type DesktopTrayState,
  isKeepAwakeMode,
  type NativeTrayMenu,
} from '@cairn/shared';
import {
  app,
  BrowserWindow,
  globalShortcut,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  type NativeImage,
  nativeImage,
  nativeTheme,
  powerMonitor,
  powerSaveBlocker,
  screen,
  systemPreferences,
  Tray,
} from 'electron';
import { createKeepAwake } from '../keep-awake.js';
import type { DesktopLocale } from '../locale.js';
import {
  createNativeTrayMenuReceiver,
  type NativeTray,
  nativeMenuWithHostState,
  nativeTrayAction,
  skeletonTrayMenu,
  startNativeTray,
} from '../native-tray.js';
import { createRestartBudget } from '../restart-budget.js';
import { addLiquidGlass } from '../tray-glass.js';
import { trayMenuTemplate } from '../tray-menu.js';
import {
  hasLiquidGlass,
  TRAY_POPOVER_RADIUS,
  TRAY_POPOVER_WIDTH,
  trayPopoverBounds,
} from '../tray-popover.js';
import {
  desktopRuntime,
  desktopUiLocale,
  ERR_ABORTED,
  IS_MAC,
  NATIVE_TRAY_RESTART_MAX,
  NATIVE_TRAY_STABLE_MS,
  NEW_TASK_SHORTCUT,
  shellDescriptorArg,
  TRAY_DARK_FILL,
  TRAY_FIRST_HEIGHT,
  TRAY_LIGHT_FILL,
  TRAY_MAX_HEIGHT,
  TRAY_QUEUED_OPEN_MS,
  TRAY_REFRESH_MS,
  TRAY_REOPEN_GUARD_MS,
} from './env-and-paths.js';
import { focusWindow, openFromTray, sendToWindow } from './window-manager.js';

export interface TrayControls {
  connectionLabel: string | null;
  runner: () => DesktopRunnerState;
  stepsInFlight: () => number;
  setRunner: (on: boolean) => Promise<void>;
}

function createTrayPopover(): BrowserWindow {
  const popover = new BrowserWindow({
    width: TRAY_POPOVER_WIDTH,
    height: TRAY_FIRST_HEIGHT,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: true,
    ...(IS_MAC
      ? { type: 'panel', transparent: true, roundedCorners: true }
      : { backgroundColor: nativeTheme.shouldUseDarkColors ? TRAY_DARK_FILL : TRAY_LIGHT_FILL }),
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      preload: join(app.getAppPath(), 'dist', 'preload.cjs'),
      additionalArguments: [shellDescriptorArg()],
    },
  });
  if (IS_MAC) {
    const glass =
      hasLiquidGlass(process.platform, release()) && addLiquidGlass(popover, TRAY_POPOVER_RADIUS);
    if (!glass) popover.setVibrancy('menu');
  }
  popover.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
  popover.webContents.setUserAgent(
    `${popover.webContents.getUserAgent()} ${DESKTOP_SHELL_USER_AGENT}`,
  );
  popover.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  popover.webContents.on('will-navigate', (event) => event.preventDefault());
  return popover;
}

function systemAccent(): string | null {
  if (!IS_MAC) return null;
  return `#${systemPreferences.getAccentColor().slice(0, 6)}`;
}

function nativeTrayHelper(): string | null {
  if (!IS_MAC) return null;
  const helper = app.isPackaged
    ? join(process.resourcesPath, 'tray', 'CairnTray')
    : join(app.getAppPath(), 'tray-helper', process.arch, 'CairnTray');
  return existsSync(helper) ? helper : null;
}

export function showTray(
  origin: string,
  controls: TrayControls,
): { refreshLocale: () => void; destroy: () => void } {
  const trayIcon = (name: string): NativeImage => {
    const image = nativeImage.createFromPath(join(app.getAppPath(), 'assets', name));
    image.setTemplateImage(true);
    return image;
  };
  const idleIcon = trayIcon('trayTemplate.png');
  const awakeIcon = trayIcon('trayAwakeTemplate.png');
  const keepAwake = createKeepAwake(powerSaveBlocker, join(app.getPath('userData'), 'keep-awake'));
  const tooltip =
    controls.connectionLabel === null ? 'Cairn' : `Cairn · ${controls.connectionLabel}`;
  let created: Tray | null = null;
  let native: NativeTray | null = null;
  let pageMenu: NativeTrayMenu | null = null;
  let pageLocale: DesktopLocale | null = null;
  let sentMenu: NativeTrayMenu = skeletonTrayMenu(desktopUiLocale());
  let sentMenuJson = '';
  let fallbackMenuJson = '';
  const acceptPageMenu = createNativeTrayMenuReceiver((line) => console.error(line));
  const trayLocale = (): DesktopLocale => pageLocale ?? desktopUiLocale();
  const sendIcon = (): void => {
    native?.send({ type: 'icon', awake: keepAwake.isHolding(), tooltip });
  };
  const refreshIcon = (): void => {
    created?.setImage(keepAwake.isHolding() ? awakeIcon : idleIcon);
    sendIcon();
  };
  const lidClosedAvailable = (): boolean => IS_MAC && !powerMonitor.isOnBatteryPower();
  const fallbackTemplate = (): MenuItemConstructorOptions[] =>
    trayMenuTemplate(
      controls.connectionLabel,
      keepAwake.mode(),
      lidClosedAvailable(),
      {
        open: focusWindow,
        setKeepAwake,
        changeHost: () => sendToWindow('desktop-menu', 'change-host'),
        runnerServed: controls.runner() === 'served',
        quit: () => app.quit(),
      },
      trayLocale(),
    );
  const refreshFallback = (): void => {
    if (created === null || IS_MAC) return;
    const template = fallbackTemplate();
    const json = JSON.stringify(template);
    if (json === fallbackMenuJson) return;
    fallbackMenuJson = json;
    created.setContextMenu(Menu.buildFromTemplate(template));
  };
  const pushMenu = (force = false): void => {
    const menu = nativeMenuWithHostState(pageMenu, trayLocale(), {
      keepAwake: keepAwake.mode(),
      lidClosedAvailable: lidClosedAvailable(),
      runner: controls.runner(),
    });
    const json = JSON.stringify(menu);
    if (native !== null && (force || json !== sentMenuJson)) {
      sentMenu = menu;
      sentMenuJson = json;
      native.send({ type: 'menu', menu });
    }
    refreshFallback();
  };
  const setKeepAwake = (mode: unknown): void => {
    if (!isKeepAwakeMode(mode)) return;
    if (mode === 'lid-closed' && !lidClosedAvailable()) return;
    keepAwake.setMode(mode);
    syncPower();
    refreshFallback();
  };
  const syncPower = (): void => {
    keepAwake.sync({ runner: controls.runner(), inFlight: controls.stepsInFlight() });
    refreshIcon();
  };
  globalShortcut.register(NEW_TASK_SHORTCUT, () => sendToWindow('desktop-menu', 'new-task'));
  const popover = createTrayPopover();
  const contents = popover.webContents;
  const trayUrl = `${origin}${DESKTOP_TRAY_PATH}`;
  let height = TRAY_FIRST_HEIGHT;
  let hiddenAt = 0;
  let documentState: 'loading' | 'usable' | 'failed' = 'failed';
  let navigation = 0;
  let waitingForCommit = false;
  let pendingLoadStart = false;
  const state = (): DesktopTrayState => ({
    runner: controls.runner(),
    keepAwake: keepAwake.mode(),
    lidClosedAvailable: lidClosedAvailable(),
    accent: systemAccent(),
  });
  const publish = (): void => {
    syncPower();
    if (!contents.isDestroyed()) contents.send('desktop-tray:state', state());
    pushMenu();
  };
  powerMonitor.on('on-ac', publish);
  powerMonitor.on('on-battery', publish);
  syncPower();
  const place = (): void => {
    if (created === null) return;
    const iconBounds = created.getBounds();
    popover.setBounds(
      trayPopoverBounds(iconBounds, screen.getDisplayMatching(iconBounds).workArea, height),
    );
  };
  const hide = (): void => {
    desktopRuntime.trayOpenUntil = 0;
    if (popover.isVisible()) popover.hide();
  };
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key !== 'Escape') return;
    if (popover.isVisible()) event.preventDefault();
    hide();
  });
  popover.on('close', (event) => {
    if (desktopRuntime.quitting) return;
    event.preventDefault();
    hide();
  });
  popover.on('blur', () => {
    hiddenAt = Date.now();
    hide();
  });
  if (IS_MAC) {
    app.on('did-resign-active', () => {
      desktopRuntime.trayOpenUntil = 0;
    });
  }
  const show = (): void => {
    if (desktopRuntime.quitting) return;
    place();
    popover.show();
    if (!IS_MAC) popover.focus();
    publish();
  };
  const failDocument = (): void => {
    documentState = 'failed';
    hide();
  };
  const reconcileStoppedLoad = (attempt = navigation): void => {
    setImmediate(() => {
      if (
        attempt === navigation &&
        documentState === 'loading' &&
        !pendingLoadStart &&
        !contents.isDestroyed() &&
        !contents.isLoading()
      ) {
        failDocument();
      }
    });
  };
  const loadTray = (): void => {
    navigation++;
    waitingForCommit = true;
    pendingLoadStart = true;
    documentState = 'loading';
    const load = popover.loadURL(trayUrl);
    const attempt = navigation;
    void load.catch(() => {
      if (attempt === navigation) pendingLoadStart = false;
      reconcileStoppedLoad(attempt);
    });
  };
  const toggle = (): void => {
    if (popover.isVisible() || Date.now() - hiddenAt < TRAY_REOPEN_GUARD_MS) {
      hide();
      return;
    }
    if (documentState === 'usable') {
      show();
      return;
    }
    const now = performance.now();
    desktopRuntime.trayOpenUntil =
      now < desktopRuntime.trayOpenUntil
        ? 0
        : documentState === 'failed'
          ? Number.POSITIVE_INFINITY
          : now + TRAY_QUEUED_OPEN_MS;
    if (documentState === 'failed') loadTray();
  };
  contents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (!isMainFrame || isSameDocument) return;
    navigation++;
    pendingLoadStart = false;
    if (documentState === 'failed') {
      waitingForCommit = true;
      documentState = 'loading';
    }
  });
  contents.on('did-navigate', () => {
    waitingForCommit = false;
    pendingLoadStart = false;
    documentState = 'loading';
    if (popover.isVisible()) hide();
  });
  contents.on('did-finish-load', () => {
    if (documentState !== 'loading' || waitingForCommit) return;
    documentState = 'usable';
    const shouldOpen = performance.now() < desktopRuntime.trayOpenUntil;
    desktopRuntime.trayOpenUntil = 0;
    if (shouldOpen) show();
  });
  contents.on('did-fail-provisional-load', (_event, _code, _description, _url, isMainFrame) => {
    if (isMainFrame) reconcileStoppedLoad();
  });
  contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
    if (!isMainFrame || pendingLoadStart) return;
    if (code === ERR_ABORTED) reconcileStoppedLoad();
    else failDocument();
  });
  contents.on('did-stop-loading', () => reconcileStoppedLoad());
  contents.on('render-process-gone', failDocument);
  const showFallback = (): void => {
    if (created !== null || desktopRuntime.quitting) return;
    const fallback = new Tray(keepAwake.isHolding() ? awakeIcon : idleIcon);
    if (IS_MAC) fallback.setIgnoreDoubleClickEvents(true);
    fallback.setToolTip(tooltip);
    fallback.on('click', toggle);
    if (IS_MAC) fallback.on('right-click', toggle);
    created = fallback;
    fallbackMenuJson = '';
    refreshFallback();
  };
  const hideFallback = (): void => {
    hide();
    created?.destroy();
    created = null;
  };
  const runNativeAction = (id: string): void => {
    const action = nativeTrayAction(sentMenu, id);
    if (action === null) return;
    if (action.kind === 'open') {
      app.focus({ steal: true });
      openFromTray(action.target);
    } else if (action.kind === 'runner') {
      void controls.setRunner(action.on).then(publish);
    } else if (action.kind === 'keep-awake') {
      setKeepAwake(action.mode);
      publish();
    } else {
      app.quit();
    }
  };
  const helper = nativeTrayHelper();
  if (helper === null) {
    showFallback();
  } else {
    native = startNativeTray({
      command: helper,
      args: [dirname(helper)],
      spawn,
      budget: createRestartBudget(NATIVE_TRAY_RESTART_MAX, NATIVE_TRAY_STABLE_MS),
      host: {
        up: () => {
          hideFallback();
          pushMenu(true);
          sendIcon();
        },
        down: showFallback,
        event: (event) => {
          if (event.type === 'opened' && !contents.isDestroyed()) {
            contents.send('desktop-tray:opened');
          } else if (event.type === 'action') {
            runNativeAction(event.id);
          }
        },
        log: (line) => console.error(`Cairn tray: ${line}`),
      },
    });
  }
  const refreshTimer = setInterval(publish, TRAY_REFRESH_MS);
  const fromPopover = (event: IpcMainInvokeEvent | IpcMainEvent): boolean =>
    event.sender === popover.webContents && event.senderFrame?.origin === origin;
  ipcMain.handle('desktop-tray:state', (event) => (fromPopover(event) ? state() : null));
  ipcMain.on('desktop-tray:open', (event, target: unknown) => {
    if (!fromPopover(event)) return;
    hide();
    openFromTray(target);
  });
  ipcMain.handle('desktop-tray:runner', async (event, on: unknown) => {
    if (!fromPopover(event)) return;
    await controls.setRunner(on === true);
    publish();
  });
  ipcMain.on('desktop-tray:keep-awake', (event, mode: unknown) => {
    if (!fromPopover(event)) return;
    setKeepAwake(mode);
    publish();
  });
  ipcMain.on('desktop-tray:resize', (event, next: unknown) => {
    if (!fromPopover(event) || typeof next !== 'number' || !Number.isFinite(next) || next <= 0)
      return;
    height = Math.min(next, TRAY_MAX_HEIGHT);
    if (popover.isVisible()) place();
  });
  ipcMain.on('desktop-tray:hide', (event) => {
    if (fromPopover(event)) hide();
  });
  ipcMain.on('desktop-tray:quit', (event) => {
    if (fromPopover(event)) app.quit();
  });
  ipcMain.on('desktop-tray:menu', (event, menu: unknown, locale: unknown) => {
    if (!fromPopover(event)) return;
    const accepted = acceptPageMenu(menu);
    if (accepted === null) return;
    pageLocale = locale === 'zh' || locale === 'en' ? locale : null;
    pageMenu = accepted;
    pushMenu();
  });
  loadTray();
  return {
    refreshLocale: () => pushMenu(true),
    destroy: () => {
      clearInterval(refreshTimer);
      powerMonitor.off('on-ac', publish);
      powerMonitor.off('on-battery', publish);
      native?.stop();
      native = null;
      created?.destroy();
      created = null;
    },
  };
}
