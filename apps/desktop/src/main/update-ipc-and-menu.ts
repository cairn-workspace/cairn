import { join } from 'node:path';
import type { DesktopUpdateInstallResult, DesktopUpdateState } from '@cairn/shared';
import {
  app,
  BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  session,
} from 'electron';
import {
  antigravityCancelLogin,
  antigravityLocalStatus,
  antigravitySignIn,
} from '../antigravity-auth.js';
import { appMenuTemplate, localizeApplicationMenu } from '../app-menu.js';
import { devinCancelLogin, devinLocalStatus } from '../devin-auth.js';
import {
  desktopStateToHostStatus,
  initialHandledHostRequestId,
  isManualHostUpdateRequest,
  readHostRollbackNotice,
  readHostUpdateRequest,
  shouldHandleHostUpdateRequest,
  writeHostUpdateStatus,
} from '../host-update.js';
import { desktopCredentialActions } from '../local-credential-actions.js';
import { serveLocalProviderIpc } from '../local-provider-ipc.js';
import { scanLocalProviders } from '../local-providers.js';
import { writePersistedDesktopLocale } from '../locale.js';
import { createUpdateChannelHandlers } from '../remote-version.js';
import { readRunnerRegistration } from '../runner.js';
import {
  installUpdateCopy,
  unsupportedUpdateCopy,
  updateCheckFailedCopy,
  updateInstallFailedCopy,
  updateOfflineCopy,
  upToDateCopy,
} from '../update-copy.js';
import { installDesktopUpdate } from '../update-ipc.js';
import { readUpdateState, type UpdateNotice, updateStatePath } from '../update-state.js';
import { createUpdater, messageOf } from '../updater.js';
import {
  cairnHome,
  type DesktopRestartActions,
  desktopRuntime,
  desktopUiLocale,
  messageBox,
  runnerHome,
  UPDATE_CHECK_EVERY_MS,
  UPDATE_CHECK_ON_FOCUS_AFTER_MS,
  UPDATE_FIRST_CHECK_MS,
  windowLocale,
} from './env-and-paths.js';
import { probeLocalServerVersion } from './presence-and-network.js';
import { rememberWindowForRelaunch, sendToWindow } from './window-manager.js';

export function serveUpdates(
  origin: string,
  notice: UpdateNotice | null,
  ownerToken: string,
  connectionKind: 'local' | 'remote',
  deps: {
    restartApp: DesktopRestartActions['restartApp'];
  },
): void {
  const allowLocalCredentials = connectionKind === 'local';
  const credentialFetch: typeof fetch | undefined =
    connectionKind === 'remote'
      ? (input, init) => session.defaultSession.fetch(input as string, init)
      : undefined;
  const showMenu = (state: DesktopUpdateState): void => {
    const locale = desktopUiLocale();
    const menu = Menu.buildFromTemplate(
      appMenuTemplate(
        state,
        {
          check: () => void checkFromMenu(),
          install: () =>
            desktopRuntime.remoteVersion !== null
              ? void desktopRuntime.remoteVersion.retry()
              : void installFromMenu(),
        },
        {
          send: (command) => sendToWindow('desktop-menu', command),
          back: () => BrowserWindow.getFocusedWindow()?.webContents.navigationHistory.goBack(),
          forward: () =>
            BrowserWindow.getFocusedWindow()?.webContents.navigationHistory.goForward(),
          reload: () => {
            const focused = BrowserWindow.getFocusedWindow();
            if (focused === null) return;
            if (focused === desktopRuntime.mainWindow && desktopRuntime.offlineRecovery !== null) {
              void desktopRuntime.offlineRecovery.requestSafeReload();
              return;
            }
            focused.webContents.reload();
          },
          forceReload: () => {
            const focused = BrowserWindow.getFocusedWindow();
            if (focused === null) return;
            if (
              focused === desktopRuntime.mainWindow &&
              desktopRuntime.offlineRecovery !== null &&
              desktopRuntime.activeRemoteHostName !== null
            ) {
              void desktopRuntime.offlineRecovery.requestSafeReload();
              return;
            }
            focused.webContents.reloadIgnoringCache();
          },
        },
        locale,
      ),
    );
    localizeApplicationMenu(menu, locale);
    Menu.setApplicationMenu(menu);
  };
  let handledHostRequestId = initialHandledHostRequestId(cairnHome());
  let forcedRetryActive = false;
  const writeHostStatus = (state: DesktopUpdateState): void => {
    try {
      const rollback =
        forcedRetryActive || state.status === 'installing' || state.status === 'restarting'
          ? null
          : (readHostRollbackNotice(cairnHome()) ?? undefined);
      writeHostUpdateStatus(
        cairnHome(),
        desktopStateToHostStatus(state, {
          handledRequestId: handledHostRequestId,
          ...(rollback !== undefined ? { rollback } : {}),
        }),
      );
    } catch (error) {
      console.error('could not write the host update status:', messageOf(error));
    }
  };
  const publishLocalState = (state: DesktopUpdateState): void => {
    if (
      state.status === 'idle' ||
      state.status === 'current' ||
      state.status === 'error' ||
      state.status === 'offline' ||
      state.status === 'unsupported'
    ) {
      desktopRuntime.hostIdleState.remoteRequested = false;
      forcedRetryActive = false;
    }
    showMenu(state);
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send('desktop-update:state', state);
    }
    writeHostStatus(state);
  };
  const created = createUpdater(publishLocalState, {
    beforeRelaunch: rememberWindowForRelaunch,
    relaunch: (args) => deps.restartApp(args, () => {}),
  });
  desktopRuntime.updater = created;
  writeHostStatus(created.state());
  desktopRuntime.publishRemoteState = (state) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send('desktop-update:remote-state', state);
    }
  };
  if (desktopRuntime.remoteVersionState !== null) {
    desktopRuntime.publishRemoteState(desktopRuntime.remoteVersionState);
  }
  const handleHostUpdateRequest = (): void => {
    const request = readHostUpdateRequest(cairnHome());
    if (
      request === null ||
      !shouldHandleHostUpdateRequest(request, {
        appVersion: app.getVersion(),
        handledRequestId: handledHostRequestId,
      })
    ) {
      return;
    }
    handledHostRequestId = request.id;
    if (isManualHostUpdateRequest(request)) {
      desktopRuntime.hostIdleState.remoteRequested = true;
    }
    if (request.force === true) forcedRetryActive = true;
    writeHostStatus(created.state());
    if (allowLocalCredentials) {
      void probeLocalServerVersion(origin, ownerToken);
    }
    void created.check().catch((error: unknown) => {
      console.error('the requested host update check failed:', messageOf(error));
    });
  };
  desktopRuntime.hostUpdateRequestHandler = handleHostUpdateRequest;
  handleHostUpdateRequest();
  setInterval(handleHostUpdateRequest, 5_000).unref();
  let lastCheckedAt = 0;
  const check = (): Promise<void> => {
    lastCheckedAt = Date.now();
    return created.check();
  };
  const runShellInstall = async (fromMain: boolean): Promise<DesktopUpdateInstallResult> => {
    if (!fromMain) {
      return {
        ok: false,
        reason: 'Update installation can only be started from the main Cairn window.',
      };
    }
    const locale = await windowLocale();
    return installDesktopUpdate({
      fromMainPage: fromMain,
      updater: created,
      errorMessage: messageOf,
      messages: {
        notMainWindow: 'Update installation can only be started from the main Cairn window.',
        noPendingUpdate: 'no update is pending to install',
        offline: updateOfflineCopy(locale).detail,
        current: (version) => upToDateCopy(locale, version).detail,
        unsupported: (blocker) => unsupportedUpdateCopy(locale, blocker).detail,
      },
    });
  };
  const channels = createUpdateChannelHandlers({
    localUpdater: {
      state: () => created.state(),
      check,
      install: () => runShellInstall(true),
    },
    remote: () => desktopRuntime.remoteVersion,
  });
  const installFromMenu = async (): Promise<void> => {
    try {
      await installChosenUpdate();
    } catch (error) {
      const copy = updateInstallFailedCopy(await windowLocale(), messageOf(error));
      await messageBox({ type: 'warning', message: copy.title, detail: copy.detail });
    }
  };
  const installChosenUpdate = async (): Promise<void> => {
    const state = created.state();
    if (state.status === 'ready') {
      await created.apply('foreground');
      return;
    }
    if (state.status !== 'available') return;
    const blocked =
      readUpdateState(updateStatePath(app.getPath('userData'))).blocked?.version === state.version;
    const copy = installUpdateCopy(await windowLocale(), state.version, app.getVersion(), blocked);
    const { response } = await messageBox({
      type: 'question',
      message: copy.title,
      detail: copy.detail,
      buttons: copy.buttons ?? [],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) {
      await created.install();
      await created.apply('foreground');
    }
  };
  const checkFromMenu = async (): Promise<void> => {
    await check();
    if (desktopRuntime.remoteVersion !== null) {
      void desktopRuntime.remoteVersion.retry();
    }
    const state = created.state();
    if (state.status === 'available' || state.status === 'ready') await installFromMenu();
    else if (state.status === 'current') {
      const copy = upToDateCopy(await windowLocale(), state.version);
      await messageBox({ type: 'info', message: copy.title, detail: copy.detail });
    } else if (state.status === 'unsupported') {
      const copy = unsupportedUpdateCopy(await windowLocale(), state.blocker);
      await messageBox({ type: 'info', message: copy.title, detail: copy.detail });
    } else if (state.status === 'offline') {
      const copy = updateOfflineCopy(await windowLocale());
      await messageBox({ type: 'info', message: copy.title, detail: copy.detail });
    } else if (state.status === 'error') {
      const copy = updateCheckFailedCopy(await windowLocale(), state.message);
      await messageBox({ type: 'warning', message: copy.title, detail: copy.detail });
    }
  };
  showMenu(created.state());
  let pendingNotice = notice;
  const fromOwnPage = (event: IpcMainInvokeEvent | IpcMainEvent): boolean =>
    event.senderFrame?.origin === origin;
  const fromMainPage = (event: IpcMainInvokeEvent): boolean =>
    !desktopRuntime.quitting &&
    desktopRuntime.mainWindow?.webContents === event.sender &&
    event.senderFrame === event.sender.mainFrame &&
    fromOwnPage(event);
  ipcMain.handle('desktop-update:rollback-notice', (event) => {
    if (!fromMainPage(event)) return null;
    const pending = pendingNotice;
    pendingNotice = null;
    return pending === null
      ? null
      : {
          failedVersion: pending.failedVersion,
          restoredVersion: pending.restoredVersion,
          logPath: pending.logPath,
        };
  });
  ipcMain.on('window-controls:set-visible', (event, visible: unknown) => {
    if (!fromOwnPage(event)) return;
    BrowserWindow.fromWebContents(event.sender)?.setWindowButtonVisibility(visible === true);
  });
  ipcMain.handle('desktop-shell:fullscreen', (event) => {
    if (!fromOwnPage(event)) return false;
    return BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false;
  });
  ipcMain.on('desktop-shell:locale', (event, locale: unknown) => {
    if (!fromOwnPage(event) || (locale !== 'zh' && locale !== 'en')) return;
    writePersistedDesktopLocale(app.getPath('userData'), locale);
    desktopRuntime.tray?.refreshLocale();
    showMenu(created.state());
  });
  ipcMain.handle('desktop-update:state', (event) =>
    fromOwnPage(event) ? channels.shellState() : null,
  );
  ipcMain.handle('desktop-update:check', (event) =>
    fromMainPage(event) ? channels.shellCheck() : undefined,
  );
  ipcMain.handle('desktop-update:install', (event) =>
    fromMainPage(event) ? channels.shellInstall() : runShellInstall(false),
  );
  ipcMain.handle('desktop-update:remote-state', (event) =>
    fromOwnPage(event) ? channels.remoteState() : null,
  );
  ipcMain.handle('desktop-update:remote-retry', (event) =>
    fromOwnPage(event) ? channels.remoteRetry() : undefined,
  );
  const workerPath = join(
    app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'dist'),
    'credential-login-worker.mjs',
  );
  const currentRunnerId = () =>
    readRunnerRegistration(desktopRuntime.currentRunnerHome ?? runnerHome())?.machineId;
  const credentials = desktopCredentialActions(
    origin,
    ownerToken,
    desktopRuntime.ownerChannelKey,
    app.getPath('userData'),
    workerPath,
    credentialFetch,
    currentRunnerId,
  );
  const fromLocalMainPage = (event: IpcMainInvokeEvent): boolean =>
    allowLocalCredentials && fromMainPage(event);
  serveLocalProviderIpc({
    ipc: ipcMain,
    fromMainPage,
    scan: scanLocalProviders,
    importProviders: (input) => credentials.importProviders(input),
  });
  ipcMain.handle('devin:status', (event) =>
    fromLocalMainPage(event) ? devinLocalStatus() : { loggedIn: false, canLogin: false },
  );
  ipcMain.handle('devin:import', (event, input: unknown) =>
    fromLocalMainPage(event) ? credentials.importDevin(input) : { ok: false, reason: 'cancelled' },
  );
  ipcMain.handle('devin:login', (event, input: unknown) =>
    fromLocalMainPage(event) ? credentials.loginDevin(input) : { ok: false, reason: 'cancelled' },
  );
  ipcMain.handle('devin:cancel-login', (event) => {
    if (fromLocalMainPage(event)) devinCancelLogin();
  });
  ipcMain.handle('antigravity:status', async (event) => {
    if (!fromMainPage(event)) return { installed: false, loggedIn: false, canLogin: false };
    const status = await antigravityLocalStatus();
    if (!allowLocalCredentials) return { ...status, loggedIn: false };
    const runnerId = currentRunnerId();
    return runnerId === undefined ? status : { ...status, runnerId };
  });
  ipcMain.handle('antigravity:import', (event, input: unknown) =>
    fromLocalMainPage(event)
      ? credentials.importAntigravity(input)
      : { ok: false, reason: 'cancelled' },
  );
  ipcMain.handle('antigravity:sign-in', async (event) => {
    if (!fromMainPage(event)) return { ok: false, reason: 'cancelled' };
    const controller = new AbortController();
    const cancel = () => controller.abort();
    event.sender.once('render-process-gone', cancel);
    event.sender.once('destroyed', cancel);
    try {
      return await antigravitySignIn(
        currentRunnerId(),
        (phase) => {
          if (!event.sender.isDestroyed()) event.sender.send('antigravity:login-progress', phase);
        },
        controller.signal,
      );
    } finally {
      event.sender.removeListener('render-process-gone', cancel);
      event.sender.removeListener('destroyed', cancel);
    }
  });
  ipcMain.handle('antigravity:cancel-login', (event) => {
    if (fromMainPage(event)) antigravityCancelLogin();
  });
  const periodicCheck = (): void => {
    void check();
    void desktopRuntime.remoteVersion?.check();
  };
  setTimeout(periodicCheck, UPDATE_FIRST_CHECK_MS);
  setInterval(periodicCheck, UPDATE_CHECK_EVERY_MS);
  app.on('browser-window-focus', () => {
    if (lastCheckedAt !== 0 && Date.now() - lastCheckedAt >= UPDATE_CHECK_ON_FOCUS_AFTER_MS) {
      void check();
      void desktopRuntime.remoteVersion?.check();
    }
  });
}
