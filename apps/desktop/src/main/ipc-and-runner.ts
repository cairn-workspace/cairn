import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  type DesktopRunnerState,
  isDesktopActivity,
  isDesktopDismissTag,
  isDesktopNotifyPayload,
} from '@cairn/shared';
import {
  app,
  BrowserWindow,
  type IpcMainInvokeEvent,
  ipcMain,
  Notification,
  powerMonitor,
  session,
} from 'electron';
import {
  type ActiveConnection,
  addRemoteConnection,
  changeRemoteConnectionUrl,
  InsecureRemoteUrlError,
  LOCAL_CONNECTION_ID,
  normalizeRemoteUrl,
  readConnectionCatalog,
  removeRemoteConnection,
} from '../connections.js';
import { createDesktopNotificationController } from '../desktop-notifications.js';
import { canInvokeHostIpc, canSwitchHost, probeRemoteReachable } from '../host-lifecycle.js';
import { resolveLocalHostOwner } from '../local-host-owner.js';
import {
  clearServerOwner,
  handoffFromResidentHost,
  handoffToResidentHost,
  installResidentHost,
  isResidentInstalled,
  readServerOwner,
  uninstallResidentHost,
  waitForResidentExit,
  waitForResidentServer,
  writeServerOwner,
} from '../resident-host.js';
import { RunnerAlreadyServingError, RunnerAuthPendingError, startLocalRunner } from '../runner.js';
import { migrateRunnerHome } from '../runner-home.js';
import {
  bundledCaptureHelper,
  bundledRoot,
  cairnHome,
  type DesktopRestartActions,
  desktopRuntime,
  IS_MAC,
  messageBox,
  SERVED_RUNNER_RECHECK_MS,
  STOP_TIMEOUT_MS,
} from './env-and-paths.js';
import { broadcastDesktopPresence, currentDesktopPresence } from './presence-and-network.js';
import {
  serverExited,
  serverPort,
  serverPortOf,
  startServer,
  stopServer,
  waitUntilServing,
} from './server-lifecycle.js';
import { startHealthWatch } from './update-guard-controller.js';
import { openWindow, sendToWindow } from './window-manager.js';

export function serveOwnComputer(_origin: string, _runnerHomePath: string | null): void {
  // Full-desktop own-computer IPC retired; keep channels returning null cleanly.
  for (const channel of [
    'own-computer:guide',
    'own-computer:permissions',
    'own-computer:machine-id',
    'own-computer:step-done',
    'own-computer:mark-step-done',
  ]) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, () => null);
  }
}

export function servePageActivity(origin: string): void {
  ipcMain.on('desktop-activity', (event, activity: unknown) => {
    if (
      desktopRuntime.mainWindow?.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame?.origin !== origin ||
      !isDesktopActivity(activity)
    ) {
      return;
    }
    desktopRuntime.pageActivity = {
      turnInFlight: activity.turnInFlight,
      dialogOpen: activity.dialogOpen,
      ...(activity.activeAgentTurns !== undefined
        ? { activeAgentTurns: activity.activeAgentTurns }
        : {}),
      ...(activity.liveLocalPtys !== undefined ? { liveLocalPtys: activity.liveLocalPtys } : {}),
      ...(activity.unsentDraftCount !== undefined
        ? { unsentDraftCount: activity.unsentDraftCount }
        : {}),
    };
  });
}

export function serveNotifications(origin: string): void {
  desktopRuntime.notificationController = createDesktopNotificationController({
    isSupported: () => Notification.isSupported(),
    createNotification: (opts) => new Notification(opts),
    getHistory: async () => {
      const api = Notification as typeof Notification & {
        getHistory?: () => Promise<Array<{ id: string; tag?: string; close: () => void }>>;
      };
      return typeof api.getHistory === 'function' ? api.getHistory() : [];
    },
    appFocus: () => app.focus({ steal: true }),
    hasMainWindow: () =>
      desktopRuntime.mainWindow !== null && !desktopRuntime.mainWindow.isDestroyed(),
    isMainWindowLoading: () =>
      desktopRuntime.mainWindow !== null &&
      !desktopRuntime.mainWindow.isDestroyed() &&
      desktopRuntime.mainWindow.webContents.isLoadingMainFrame(),
    openWindowAt: (href) => {
      if (desktopRuntime.appOrigin === null) return;
      const win = openWindow(desktopRuntime.appOrigin, null, href);
      win.once('ready-to-show', () => {
        app.focus({ steal: true });
        win.show();
        win.focus();
      });
    },
    focusAndSend: (href) => sendToWindow('desktop-navigate', href),
    onDialogFallback: (dialogOpts) => {
      void messageBox({
        type: 'warning',
        message: dialogOpts.title,
        detail: dialogOpts.detail,
      });
    },
    onDeliveryFailed: (deliveryId) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send('desktop-notify:failed', deliveryId);
        }
      }
    },
  });
  ipcMain.on('desktop-notify', (event, payload: unknown) => {
    if (event.senderFrame?.origin !== origin || !isDesktopNotifyPayload(payload)) return;
    desktopRuntime.notificationController?.show(payload);
  });
  ipcMain.on('desktop-notify:dismiss', (event, tag: unknown) => {
    if (event.senderFrame?.origin !== origin || !isDesktopDismissTag(tag)) return;
    void desktopRuntime.notificationController?.dismiss(tag);
  });
  ipcMain.handle('desktop-presence:state', (event) =>
    event.senderFrame?.origin === origin ? currentDesktopPresence() : null,
  );
  ipcMain.on('desktop-presence:seq', (event) => {
    if (event.senderFrame?.origin !== origin) {
      event.returnValue = null;
      return;
    }
    desktopRuntime.desktopPresenceSeq += 1;
    event.returnValue = desktopRuntime.desktopPresenceSeq;
  });
  app.on('browser-window-focus', broadcastDesktopPresence);
  app.on('browser-window-blur', broadcastDesktopPresence);
  powerMonitor.on('lock-screen', () => {
    desktopRuntime.screenLockedState = true;
    broadcastDesktopPresence();
  });
  powerMonitor.on('unlock-screen', () => {
    desktopRuntime.screenLockedState = false;
    broadcastDesktopPresence();
  });
  powerMonitor.on('suspend', broadcastDesktopPresence);
  powerMonitor.on('resume', () => {
    desktopRuntime.screenLockedState = powerMonitor.getSystemIdleState(1) === 'locked';
    broadcastDesktopPresence();
  });
}

export function startRunnerManager(opts: {
  userData: string;
  origin: string;
  ownerToken: string;
  otelFile: string | null;
  activeConn: ActiveConnection;
  activeRunnerHome: string;
}): {
  runnerState: () => DesktopRunnerState;
  setRunner: (on: boolean) => Promise<void>;
  bringRunnerUp: () => Promise<void>;
} {
  let runnerWanted = true;
  let served: { home: string | null } | null = null;
  let serveCheck: NodeJS.Timeout | null = null;
  const watchServedRunner = (): void => {
    if (serveCheck !== null) return;
    serveCheck = setInterval(() => {
      if (
        desktopRuntime.quitting ||
        !runnerWanted ||
        desktopRuntime.runner !== null ||
        desktopRuntime.runnerStarting !== null
      ) {
        return;
      }
      void bringRunnerUp();
    }, SERVED_RUNNER_RECHECK_MS);
    serveCheck.unref();
  };
  const bringRunnerUp = (): Promise<void> => {
    if (desktopRuntime.runner !== null) {
      desktopRuntime.runner.ensureRunning();
      return Promise.resolve();
    }
    const legacyRunnerDir = join(app.getPath('userData'), 'runner');
    if (opts.activeConn.id === LOCAL_CONNECTION_ID) {
      migrateRunnerHome(legacyRunnerDir, opts.activeRunnerHome);
    }
    const useTokenAuth = opts.activeConn.kind === 'local' || desktopRuntime.localHostOwned;
    desktopRuntime.runnerStarting ??= startLocalRunner({
      root: bundledRoot('runner'),
      home: opts.activeRunnerHome,
      legacyHomes:
        opts.activeConn.id === LOCAL_CONNECTION_ID
          ? [legacyRunnerDir, join(app.getPath('userData'), 'runner-home')]
          : [],
      origin: opts.origin,
      keepAwakeFile: join(app.getPath('userData'), 'keep-awake'),
      ownerToken: opts.ownerToken,
      ownerChannelKey: desktopRuntime.server !== null ? desktopRuntime.ownerChannelKey : '',
      authMode: useTokenAuth ? 'token' : 'session',
      ...(!useTokenAuth
        ? {
            fetchImpl: ((input, init) =>
              session.defaultSession.fetch(input as string, init as RequestInit)) as typeof fetch,
          }
        : {}),
      otelFile: opts.otelFile,
      captureHelper: bundledCaptureHelper(),
      shellEnv: () => desktopRuntime.desktopShellEnv,
      isQuitting: () => desktopRuntime.quitting,
    })
      .then(
        (started) => {
          desktopRuntime.runner = started;
          served = null;
        },
        (error: unknown) => {
          if (error instanceof RunnerAuthPendingError) {
            console.info(error.message);
            return;
          }
          if (error instanceof RunnerAlreadyServingError) {
            const home = error.servingHome;
            if (served?.home !== home) console.info(`Cairn Runner: ${error.message}`);
            served = { home };
            watchServedRunner();
            return;
          }
          console.error('Cairn Runner did not start:', error);
        },
      )
      .finally(() => {
        desktopRuntime.runnerStarting = null;
      });
    return desktopRuntime.runnerStarting;
  };
  if (opts.activeConn.kind === 'remote' && !desktopRuntime.localHostOwned) {
    const originHost = new URL(opts.origin).hostname.toLowerCase();
    session.defaultSession.cookies.on('changed', (_event, cookie, _cause, removed) => {
      if (removed || cookie.name !== 'cairn_auth') {
        return;
      }
      const rawDomain = cookie.domain?.toLowerCase() ?? '';
      const domain = rawDomain.replace(/^\./, '');
      if (
        domain !== '' &&
        (domain === originHost || (rawDomain.startsWith('.') && originHost.endsWith(`.${domain}`)))
      ) {
        desktopRuntime.remoteVersion?.onAuthChanged();
        if (
          runnerWanted &&
          desktopRuntime.runner === null &&
          desktopRuntime.runnerStarting === null
        ) {
          void bringRunnerUp();
        }
      }
    });
  }
  void bringRunnerUp();
  powerMonitor.on('resume', () => {
    if (runnerWanted) void bringRunnerUp();
    void desktopRuntime.offlineRecovery?.nudge();
  });
  ipcMain.handle('local-runner:reconnect', (event) => {
    if (event.senderFrame?.origin !== opts.origin) return undefined;
    runnerWanted = true;
    return bringRunnerUp();
  });
  return {
    runnerState: () => {
      if (desktopRuntime.runner !== null) {
        if (desktopRuntime.runner.isRunning()) return 'on';
        return runnerWanted ? 'failed' : 'off';
      }
      if (desktopRuntime.runnerStarting !== null) return 'starting';
      if (served !== null) return 'served';
      return runnerWanted ? 'failed' : 'off';
    },
    setRunner: async (on) => {
      runnerWanted = on;
      if (on) await bringRunnerUp();
      else await desktopRuntime.runner?.stop();
    },
    bringRunnerUp,
  };
}

export function registerHostIpc(opts: {
  userData: string;
  origin: string;
  otelFile: string | null;
  activeConn: ActiveConnection;
  attachedToResident: boolean;
  localCandidateHomes: () => string[];
  restartForSwitch: DesktopRestartActions['restartForSwitch'];
  switchDesktopHost: DesktopRestartActions['switchDesktopHost'];
}): void {
  const fromOfflinePage = (event: IpcMainInvokeEvent): boolean =>
    !desktopRuntime.quitting &&
    desktopRuntime.showingOfflinePage &&
    desktopRuntime.expectedOfflineUrl !== null &&
    desktopRuntime.mainWindow?.webContents === event.sender &&
    event.senderFrame === event.sender.mainFrame &&
    event.senderFrame?.url === desktopRuntime.expectedOfflineUrl;
  const fromHostMainPage = (event: IpcMainInvokeEvent): boolean =>
    !desktopRuntime.quitting &&
    desktopRuntime.mainWindow?.webContents === event.sender &&
    event.senderFrame === event.sender.mainFrame &&
    event.senderFrame?.origin === opts.origin;
  const hostStatus = () => {
    const current = readConnectionCatalog(opts.userData);
    return {
      activeId: current.activeId,
      connections: [
        { id: LOCAL_CONNECTION_ID, kind: 'local' as const, name: 'This computer', url: null },
        ...current.items.map((item) => ({
          id: item.id,
          kind: 'remote' as const,
          name: item.name,
          url: item.url,
        })),
      ],
      residentSupported: IS_MAC && opts.activeConn.kind === 'local',
      residentInstalled: isResidentInstalled(homedir()),
      attachedToResident: opts.attachedToResident,
    };
  };
  ipcMain.handle('desktop-host:status', (event) => {
    if (!fromHostMainPage(event) || !canInvokeHostIpc(opts.activeConn.kind, 'status')) return null;
    return hostStatus();
  });
  ipcMain.handle('desktop-host:add-remote', async (event, input: unknown) => {
    if (!fromHostMainPage(event) || !canInvokeHostIpc(opts.activeConn.kind, 'add-remote'))
      return null;
    if (
      typeof input !== 'object' ||
      input === null ||
      typeof (input as { name?: unknown }).name !== 'string' ||
      typeof (input as { url?: unknown }).url !== 'string'
    ) {
      throw new Error('Invalid remote connection input');
    }
    const normalizedUrl = normalizeRemoteUrl((input as { url: string }).url);
    await probeRemoteReachable(normalizedUrl);
    addRemoteConnection(opts.userData, {
      name: (input as { name: string }).name,
      url: normalizedUrl,
    });
    return hostStatus();
  });
  ipcMain.handle('desktop-host:remove-remote', (event, id: unknown) => {
    if (!fromHostMainPage(event) || !canInvokeHostIpc(opts.activeConn.kind, 'remove-remote'))
      return null;
    if (typeof id !== 'string' || id === '') throw new Error('Invalid connection id');
    removeRemoteConnection(opts.userData, id);
    if (id === opts.activeConn.id) {
      opts.switchDesktopHost(opts.userData, LOCAL_CONNECTION_ID);
    }
    return hostStatus();
  });
  ipcMain.handle('desktop-host:switch', (event, id: unknown) => {
    const offline = fromOfflinePage(event);
    if (!fromHostMainPage(event) && !offline) return null;
    if (typeof id !== 'string' || id === '') throw new Error('Invalid connection id');
    if (!canSwitchHost(opts.activeConn.kind, offline, id)) return null;
    opts.switchDesktopHost(opts.userData, id);
    return hostStatus();
  });
  const relaunchForHostTransition = (): void => {
    setTimeout(() => opts.restartForSwitch(), 50).unref();
  };
  ipcMain.handle('desktop-host:change-address', async (event, rawUrl: unknown) => {
    if (!fromOfflinePage(event) || opts.activeConn.kind !== 'remote') return null;
    let url: string;
    try {
      url = normalizeRemoteUrl(typeof rawUrl === 'string' ? rawUrl : '');
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof InsecureRemoteUrlError ? 'insecure' : 'invalid',
      };
    }
    try {
      await probeRemoteReachable(url);
    } catch {
      return { ok: false, reason: 'no-answer' };
    }
    changeRemoteConnectionUrl(opts.userData, opts.activeConn.id, url);
    desktopRuntime.showingOfflinePage = false;
    desktopRuntime.expectedOfflineUrl = null;
    relaunchForHostTransition();
    return { ok: true };
  });
  ipcMain.handle('desktop-host:retry', async (event) => {
    if (!fromHostMainPage(event) && !fromOfflinePage(event)) return false;
    if (opts.activeConn.kind === 'remote' && !desktopRuntime.localHostOwned) {
      const localOwner = await resolveLocalHostOwner({
        origin: opts.activeConn.url,
        candidateHomes: opts.localCandidateHomes(),
      });
      if (localOwner !== null) {
        desktopRuntime.showingOfflinePage = false;
        desktopRuntime.expectedOfflineUrl = null;
        relaunchForHostTransition();
        return true;
      }
    }
    if (desktopRuntime.offlineRecovery !== null) {
      return desktopRuntime.offlineRecovery.retryNow();
    }
    desktopRuntime.showingOfflinePage = false;
    desktopRuntime.expectedOfflineUrl = null;
    void desktopRuntime.mainWindow?.loadURL(opts.origin);
    return true;
  });
  let residentTransitionInFlight = false;
  ipcMain.handle('desktop-host:set-resident', async (event, enabled: unknown) => {
    if (!fromHostMainPage(event) || !canInvokeHostIpc(opts.activeConn.kind, 'set-resident'))
      return null;
    if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean');
    if (residentTransitionInFlight) return hostStatus();
    residentTransitionInFlight = true;
    try {
      if (enabled) {
        const running = desktopRuntime.server;
        const previousPort = running === null ? null : serverPortOf(running);
        const previousOwner = readServerOwner(cairnHome());
        const excludePid = previousOwner?.managedBy === 'launchd' ? previousOwner.pid : undefined;
        await handoffToResidentHost({
          hasEmbeddedServer: running !== null,
          stopEmbeddedServer: async () => {
            if (running === null) return;
            desktopRuntime.server = null;
            await stopServer(running);
            clearServerOwner(cairnHome(), process.pid);
          },
          restoreEmbeddedServer: async () => {
            const port = previousPort ?? (await serverPort());
            const restored = startServer(
              port,
              opts.otelFile,
              serverExited,
              desktopRuntime.desktopShellEnv,
            );
            desktopRuntime.server = restored;
            await waitUntilServing(restored);
            writeServerOwner(cairnHome(), {
              pid: process.pid,
              port,
              origin: restored.origin,
              managedBy: 'desktop',
              startedAt: Date.now(),
            });
            startHealthWatch(restored, desktopRuntime.activeGuard);
          },
          install: () =>
            installResidentHost({
              homeDir: homedir(),
              executablePath: process.execPath,
              serverEntry: join(bundledRoot('server'), 'dist', 'index.mjs'),
              cairnHome: cairnHome(),
              logDir: join(opts.userData, 'logs'),
            }),
          uninstall: () => uninstallResidentHost({ homeDir: homedir() }),
          waitForHealthy: () =>
            waitForResidentServer(cairnHome(), { excludePid, timeoutMs: 20_000 }),
          relaunch: relaunchForHostTransition,
        });
      } else {
        await handoffFromResidentHost({
          attachedToResident: opts.attachedToResident,
          uninstall: () => uninstallResidentHost({ homeDir: homedir() }),
          waitForExit: () => waitForResidentExit(cairnHome(), { timeoutMs: STOP_TIMEOUT_MS }),
          relaunch: relaunchForHostTransition,
        });
      }
      return hostStatus();
    } finally {
      residentTransitionInFlight = false;
    }
  });
}
