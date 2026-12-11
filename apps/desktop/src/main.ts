import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { reapCredentialProfiles } from '@cairn/shared/credential-profile';
import {
  applyShellEnvironment,
  discoverShellEnvironment,
  SHELL_ENV_RESOLVED_VAR,
} from '@cairn/shared/shell-env';
import { app, BrowserWindow, dialog, globalShortcut, nativeTheme, shell } from 'electron';
import { stopAntigravityLogin } from './antigravity-auth.js';
import {
  readCachedShellEnv,
  runParallelDesktopBoot,
  SHELL_ENV_CACHE_FILE,
  writeCachedShellEnv,
} from './boot-pipeline.js';
import { BOOT_SPLASH_ACTIONS, bootSplashHtml } from './boot-splash-page.js';
import {
  activeConnectionOf,
  isInsecureRemote,
  LOCAL_CONNECTION_ID,
  readConnectionCatalog,
  runnerHomeForConnection,
} from './connections.js';
import { stopDevinLogin } from './devin-auth.js';
import { switchActiveHost } from './host-lifecycle.js';
import {
  createHostRestarter,
  launchServicesCommand,
  type ReplacementTarget,
} from './host-restart.js';
import {
  resolveBootConnection,
  startLocalVersionPolling,
  trayStepsInFlight,
} from './main/boot-connection.js';
import {
  BACKGROUND_LAUNCH,
  cairnHome,
  captureMainConsole,
  desktopRuntime,
  desktopUiLocale,
  messageBox,
  runnerHome,
  STOP_TIMEOUT_MS,
  type VersionGuard,
  windowLocale,
} from './main/env-and-paths.js';
import {
  registerHostIpc,
  serveNotifications,
  serveOwnComputer,
  servePageActivity,
  startRunnerManager,
} from './main/ipc-and-runner.js';
import { stopServer } from './main/server-lifecycle.js';
import { showTray } from './main/tray-controller.js';
import {
  armVersionGuard,
  confirmAfterBoot,
  keepUpdaterAgent,
  settleLaunch,
  startHealthWatch,
  takeRollbackNotice,
  watchIdleUpdate,
} from './main/update-guard-controller.js';
import { serveUpdates } from './main/update-ipc-and-menu.js';
import {
  focusWindow,
  openWindow,
  rememberWindowForRelaunch,
  takeRelaunchWindow,
} from './main/window-manager.js';
import { desktopOtelEnv } from './otel-config.js';
import { finishQuit } from './quit-steps.js';
import { clearServerOwner } from './resident-host.js';
import { localRunnerHome } from './runner-home.js';
import { otelHeaderSecrets, serverLogPath } from './server-log.js';
import { couldNotStartCopy } from './update-copy.js';
import { appendUpdateLog, updateLogPath } from './update-log.js';
import { readUpdateState, updateStatePath } from './update-state.js';
import {
  BACKGROUND_LAUNCH_FLAG,
  messageOf,
  relaunchArgs,
  removeLeftoverUpdates,
} from './updater.js';

const restartHosts = createHostRestarter();

function restartApp(
  args: string[],
  rememberWindow: () => void,
  quit: () => void = () => app.quit(),
): void {
  setTimeout(() => app.exit(0), STOP_TIMEOUT_MS + 3_000).unref();
  if (process.platform !== 'darwin') {
    app.relaunch({ args });
    quit();
    return;
  }
  const target: ReplacementTarget = {
    pid: process.pid,
    command: launchServicesCommand(process.execPath, args, args.includes(BACKGROUND_LAUNCH_FLAG)),
    logPath: updateLogPath(app.getPath('userData')),
  };
  appendUpdateLog(
    app.getPath('userData'),
    `relaunch queued: waiting for pid ${process.pid} to exit`,
  );
  restartHosts(
    {
      rememberWindow,
      quit,
      fallback: () => {
        appendUpdateLog(
          app.getPath('userData'),
          'relaunch waiter could not start; Electron relaunches',
        );
        app.relaunch({ args });
      },
    },
    target,
  );
}

function restartForSwitch(): void {
  restartApp(relaunchArgs(false), () => rememberWindowForRelaunch(true));
}

function switchDesktopHost(userData: string, id: string): void {
  switchActiveHost(userData, id, {
    locale: desktopUiLocale(),
    say: (line) => void messageBox({ type: 'warning', message: line }),
    restart: restartForSwitch,
  });
}

function hostMenuEntries(userData: string) {
  const catalog = readConnectionCatalog(userData);
  return [
    {
      id: LOCAL_CONNECTION_ID,
      label: 'This computer',
      active: catalog.activeId === LOCAL_CONNECTION_ID,
    },
    ...catalog.items.map((item) => ({
      id: item.id,
      label: item.name,
      active: catalog.activeId === item.id,
    })),
  ];
}

function ensureBootSplashWindow(userData: string): BrowserWindow {
  if (desktopRuntime.bootSplashWindow !== null && !desktopRuntime.bootSplashWindow.isDestroyed()) {
    return desktopRuntime.bootSplashWindow;
  }
  const splash = new BrowserWindow({
    width: 400,
    height: 230,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#292c2f' : '#f4f4f4',
    resizable: false,
    maximizable: false,
    minimizable: false,
    show: true,
    title: 'Cairn',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  splash.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  splash.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (url === BOOT_SPLASH_ACTIONS.openLogs) {
      const logPath = serverLogPath(userData);
      if (existsSync(logPath)) shell.showItemInFolder(logPath);
      else void shell.openPath(dirname(logPath));
      return;
    }
    if (url === BOOT_SPLASH_ACTIONS.retry) {
      desktopRuntime.bootFailed = false;
      restartApp(
        relaunchArgs(false),
        () => {},
        () => app.exit(0),
      );
    }
  });
  splash.on('closed', () => {
    if (desktopRuntime.bootSplashWindow === splash) desktopRuntime.bootSplashWindow = null;
    if (
      desktopRuntime.bootFailed &&
      desktopRuntime.mainWindow === null &&
      !desktopRuntime.quitting
    ) {
      desktopRuntime.quitting = true;
      app.exit(1);
    }
  });
  desktopRuntime.bootSplashWindow = splash;
  return splash;
}

function openBootSplash(userData: string): void {
  const splash = ensureBootSplashWindow(userData);
  const html = bootSplashHtml({ locale: desktopUiLocale(), stage: 'starting' });
  void splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

function closeBootSplash(): void {
  const splash = desktopRuntime.bootSplashWindow;
  desktopRuntime.bootSplashWindow = null;
  if (splash !== null && !splash.isDestroyed()) splash.close();
}

function showBootRecovery(userData: string, reason: string): boolean {
  try {
    desktopRuntime.bootFailed = true;
    const splash = ensureBootSplashWindow(userData);
    splash.setSize(460, 340);
    splash.center();
    const html = bootSplashHtml({
      locale: desktopUiLocale(),
      stage: 'error',
      reason,
      logPath: serverLogPath(userData),
    });
    void splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    if (!splash.isVisible()) splash.show();
    splash.focus();
    return true;
  } catch {
    return false;
  }
}

desktopRuntime.onWindowShow = closeBootSplash;
desktopRuntime.onStartHealthWatch = startHealthWatch;

async function boot(): Promise<void> {
  const userData = app.getPath('userData');
  let guard: VersionGuard | null = null;
  const shellEnvCachePath = join(userData, SHELL_ENV_CACHE_FILE);
  try {
    captureMainConsole();
    try {
      reapCredentialProfiles(userData);
    } catch {
      console.warn('Could not clean abandoned credential profiles');
    }

    type BootServerContext = {
      origin: string;
      ownerToken: string;
      activeConn: ReturnType<typeof activeConnectionOf>;
    };

    const bootResult = await runParallelDesktopBoot<
      ReturnType<typeof readCachedShellEnv>,
      BootServerContext | null
    >({
      prepareWindowShell: () => {
        const backgroundColor = nativeTheme.shouldUseDarkColors ? '#292c2f' : '#f4f4f4';
        if (!BACKGROUND_LAUNCH) {
          openBootSplash(userData);
          const splash = desktopRuntime.bootSplashWindow;
          return {
            backgroundColor,
            reveal: () => {
              if (splash !== null && !splash.isDestroyed() && !splash.isVisible()) {
                splash.show();
              }
            },
          };
        }
        return { backgroundColor, reveal: () => {} };
      },
      seedCachedShellEnv: () => {
        const cachedPatch = readCachedShellEnv(shellEnvCachePath);
        desktopRuntime.desktopShellEnv = cachedPatch;
        applyShellEnvironment(process.env, cachedPatch, process.platform);
        process.env[SHELL_ENV_RESOLVED_VAR] = '1';
        return cachedPatch;
      },
      refreshShellEnvInBackground: async () => {
        const discoveredShell = await discoverShellEnvironment({
          env: process.env,
          cachePath: join(userData, 'shell-environment-cache.json'),
          onWarn: (message) => console.warn(message),
          onRefresh: (refreshed) => {
            desktopRuntime.desktopShellEnv = refreshed.patch;
            applyShellEnvironment(process.env, refreshed.patch, process.platform);
            writeCachedShellEnv(shellEnvCachePath, refreshed.patch);
          },
        });
        desktopRuntime.desktopShellEnv = discoveredShell.patch;
        applyShellEnvironment(process.env, discoveredShell.patch, process.platform);
        writeCachedShellEnv(shellEnvCachePath, discoveredShell.patch);
      },
      onBackgroundError: (error) => {
        console.warn('Background shell environment refresh failed:', messageOf(error));
      },
      startEmbeddedServer: async () => {
        const preLaunchUpdateState = readUpdateState(updateStatePath(userData));
        const bundleVersionChanged =
          preLaunchUpdateState.knownVersion !== null &&
          preLaunchUpdateState.knownVersion !== app.getVersion();
        if ((await settleLaunch(userData, restartApp)) === 'relaunch') return null;
        const notice = takeRollbackNotice(userData);
        guard = armVersionGuard(userData, restartApp);
        desktopRuntime.activeGuard = guard;
        const residentUpdatedAt = preLaunchUpdateState.installed?.at ?? notice?.at ?? null;
        const otelEnvPath = join(userData, 'otel.env');
        const otelEnv = desktopOtelEnv(otelEnvPath, console.error);
        const otelFile = otelEnv.CAIRN_OTEL_ENDPOINT === undefined ? null : otelEnvPath;
        desktopRuntime.serverOtelFile = otelFile;
        desktopRuntime.otelHeaderLogSecrets.push(...otelHeaderSecrets(otelEnv.CAIRN_OTEL_HEADERS));

        const catalog = readConnectionCatalog(userData);
        const activeConn = activeConnectionOf(catalog);
        const heldRepair = readUpdateState(updateStatePath(userData)).repair ?? null;
        if (
          activeConn.kind === 'local' &&
          heldRepair !== null &&
          heldRepair.replacement === null &&
          (app.getVersion() === heldRepair.failedVersion ||
            app.getVersion() === readUpdateState(updateStatePath(userData)).blocked?.version)
        ) {
          appendUpdateLog(
            userData,
            `not starting a local server from ${app.getVersion()} while its failed update is held`,
          );
          await keepUpdaterAgent(userData);
          desktopRuntime.quitting = true;
          const copy = couldNotStartCopy(await windowLocale(), heldRepair.reason);
          dialog.showErrorBox(copy.title, copy.detail);
          app.exit(1);
          return null;
        }

        if (activeConn.kind === 'remote' && isInsecureRemote(activeConn)) {
          // Nothing reaches the saved http host: its window offers a new address or this computer.
          desktopRuntime.activeRemoteHostName = activeConn.name;
          desktopRuntime.appOrigin = activeConn.url;
          registerHostIpc({
            userData,
            origin: activeConn.url,
            otelFile,
            activeConn,
            attachedToResident: false,
            localCandidateHomes: () => [],
            restartForSwitch,
            switchDesktopHost,
          });
          serveUpdates(activeConn.url, notice, '', activeConn.kind, {
            restartApp,
            hostMenuEntries,
            switchDesktopHost,
          });
          return { origin: activeConn.url, ownerToken: '', activeConn };
        }

        const { origin, ownerToken, attachedToResident, localCandidateHomes } =
          await resolveBootConnection({
            userData,
            activeConn,
            bundleVersionChanged,
            residentUpdatedAt,
            otelFile,
            guard,
          });

        const baseRunnerHome = runnerHome();
        const activeRunnerHome = runnerHomeForConnection(
          activeConn.id === LOCAL_CONNECTION_ID
            ? localRunnerHome(baseRunnerHome, join(userData, 'runner-home'), origin)
            : baseRunnerHome,
          userData,
          activeConn.id,
        );
        desktopRuntime.currentRunnerHome = activeRunnerHome;
        const runnerControls = startRunnerManager({
          userData,
          origin,
          ownerToken,
          otelFile,
          activeConn,
          activeRunnerHome,
        });
        desktopRuntime.tray = showTray(origin, {
          connectionLabel:
            activeConn.kind === 'local' ? null : activeConn.name || new URL(origin).host,
          runner: runnerControls.runnerState,
          setRunner: runnerControls.setRunner,
          stepsInFlight: () => trayStepsInFlight(activeRunnerHome),
          hosts: () => hostMenuEntries(app.getPath('userData')),
          switchHost: (id) => switchDesktopHost(app.getPath('userData'), id),
        });
        registerHostIpc({
          userData,
          origin,
          otelFile,
          activeConn,
          attachedToResident,
          localCandidateHomes,
          restartForSwitch,
          switchDesktopHost,
        });
        serveUpdates(origin, notice, ownerToken, activeConn.kind, {
          restartApp,
          hostMenuEntries,
          switchDesktopHost,
        });
        serveNotifications(origin);
        servePageActivity(origin);
        serveOwnComputer(origin, activeRunnerHome);
        watchIdleUpdate(activeRunnerHome);
        return { origin, ownerToken, activeConn };
      },
      paintReadyWindow: (_shell, serverResult) => {
        if (serverResult === null) return;
        const restore = takeRelaunchWindow();
        if (restore !== null || !BACKGROUND_LAUNCH) openWindow(serverResult.origin, restore);
        closeBootSplash();
      },
      postPaintProbes: [
        () => removeLeftoverUpdates(),
        async () => {
          const serverResult = bootResult.server;
          if (serverResult !== null) {
            startLocalVersionPolling(
              serverResult.activeConn,
              serverResult.origin,
              serverResult.ownerToken,
            );
            if (
              desktopRuntime.server === null &&
              readUpdateState(updateStatePath(userData)).repair == null
            ) {
              confirmAfterBoot(guard);
            }
          }
          await keepUpdaterAgent(userData);
        },
      ],
    });
  } catch (error) {
    const reason = messageOf(error);
    const activeGuard = guard ?? desktopRuntime.activeGuard;
    if (activeGuard !== null) {
      await activeGuard.step('boot-failed', reason);
      if (activeGuard.rollingBack()) return;
    }
    desktopRuntime.server?.process.kill();
    if (!BACKGROUND_LAUNCH && showBootRecovery(userData, reason)) return;
    desktopRuntime.quitting = true;
    const copy = couldNotStartCopy(await windowLocale(), reason);
    dialog.showErrorBox(copy.title, copy.detail);
    app.exit(1);
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', focusWindow);
  app.on('activate', () => {
    if (desktopRuntime.launchActivationPending) {
      desktopRuntime.launchActivationPending = false;
      return;
    }
    focusWindow();
  });
  app.on('will-quit', () => desktopRuntime.windowState?.flush());
  app.on('before-quit', (event) => {
    if (desktopRuntime.quitting) return;
    desktopRuntime.quitting = true;
    globalShortcut.unregisterAll();
    event.preventDefault();
    if (desktopRuntime.mainWindow !== null && !desktopRuntime.mainWindow.isDestroyed()) {
      desktopRuntime.mainWindow.hide();
    }
    if (
      desktopRuntime.bootSplashWindow !== null &&
      !desktopRuntime.bootSplashWindow.isDestroyed()
    ) {
      desktopRuntime.bootSplashWindow.hide();
    }
    desktopRuntime.tray?.destroy();
    desktopRuntime.tray = null;
    app.dock?.hide?.();
    const running = desktopRuntime.server;
    void finishQuit({
      stopHelpers: () =>
        Promise.all([stopAntigravityLogin(), stopDevinLogin(), desktopRuntime.runner?.stop()]),
      stopOwnServer:
        running === null
          ? null
          : () => stopServer(running).then(() => clearServerOwner(cairnHome(), process.pid)),
      rollingBack: () => desktopRuntime.activeGuard?.rollingBack() === true,
      applyUpdate: async () => {
        await desktopRuntime.updater?.apply('none');
      },
    })
      .catch((error: unknown) =>
        console.error('finishing the pending update on quit failed:', messageOf(error)),
      )
      .then(() => {
        desktopRuntime.tray?.destroy();
        app.quit();
      });
  });
  void app.whenReady().then(boot);
}
