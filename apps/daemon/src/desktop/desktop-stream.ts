import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import type { ComputerScreenRequest, MachineDesktop } from '@cairn/shared';
import type { ComputerScreenConnection } from '../browser/agent-browser-stream.js';
import { CuaDriverMcpClient } from './cua-driver-mcp.js';
import { downloadAndInstallCuaRelease } from './desktop-stream-cua-installer.js';
import {
  missingMacPermissionsDetail,
  probeDesktop,
  probeMacPermissionsAsync,
  probeMacScreenSharingPort,
  readMacAppGrantTarget,
  reapStalePermissionProbes,
  resolveCuaDriverBinary,
  resolveMacNextStep,
} from './desktop-stream-probe.js';
import { connectDesktopScreen, createWarmDesktopStreamPool } from './desktop-stream-transport.js';
import {
  awaitWithAbort,
  CUA_DRIVER_INSTALL_COMMAND,
  createAbortError,
  cuaReleaseFor,
  DEFAULT_MAC_GRANT_TARGET,
  type DesktopController,
  type DesktopControllerOptions,
  type DesktopStreamDeps,
  type DesktopToolDriverResolution,
  displayOf,
  FALLBACK_MAC_LOCKSCREEN_STATE,
  hasLinuxDisplay,
  invokeAsync,
  isPromiseLike,
  MAC_AUTO_START_COOLDOWN_MS,
  MAC_LOCK_ACTIVE_POLL_MS,
  MAC_PERMISSION_PROBE_TIMEOUT_MS,
  MAC_PERMISSIONS_DENIED_TTL_MS,
  MAC_PERMISSIONS_GRANTED_TTL_MS,
  MAC_PERMISSIONS_POLL_MS,
  MACOS_ACCESSIBILITY_SETTINGS_URL,
  MACOS_SCREEN_RECORDING_SETTINGS_URL,
  type MacDesktopPermissions,
  type MacScreenSharingStatus,
  runningUnderVitest,
  shouldAutoInstallLinuxCuaDriver,
  throwIfAborted,
  UNPROBED_MAC_PERMISSIONS,
} from './desktop-stream-types.js';
import {
  createLinuxDesktopController,
  type LinuxDesktopController,
} from './linux-desktop-install.js';
import { type MacLockscreenState, probeMacLockscreen } from './mac-lockscreen.js';
import { hasMacUnlockCredentials } from './mac-vnc-credentials.js';

export { writeSystemClipboard } from './desktop-stream-input.js';
export {
  compareSemver,
  isOutdatedCuaDriverVersion,
  missingMacPermissionsDetail,
  parseCuaPermissionsStatus,
  probeDesktop,
  probeMacScreenSharingPort,
  readMacAppGrantTarget,
  resolveCuaDriverBinary,
  resolveMacNextStep,
} from './desktop-stream-probe.js';
export {
  connectDesktopScreen,
  createWarmDesktopStreamPool,
} from './desktop-stream-transport.js';
export {
  CUA_DRIVER_INSTALL_COMMAND,
  CUA_DRIVER_MIN_SELF_CHECK_VERSION,
  CUA_DRIVER_RELEASES,
  CUA_DRIVER_VERSION,
  type CuaReleaseAsset,
  cuaInstallStagingParent,
  cuaReleaseFor,
  DEFAULT_WARM_VNC_IDLE_TTL_MS,
  type DesktopController,
  type DesktopControllerOptions,
  type DesktopStreamDeps,
  type DesktopToolDriverResolution,
  MACOS_ACCESSIBILITY_SETTINGS_URL,
  MACOS_SCREEN_RECORDING_SETTINGS_URL,
  type MacDesktopPermissions,
  type MacScreenSharingStatus,
  shouldAutoInstallLinuxCuaDriver,
  type WarmDesktopStreamPool,
} from './desktop-stream-types.js';

const execFileAsync = promisify(execFile);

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

    try {
      await downloadAndInstallCuaRelease({
        platform,
        arch,
        cairnHome: options.cairnHome,
        release,
        fetchImpl,
        execCmd,
        closeMcpClient: () => mcpClient.close(),
        resolveBinary,
      });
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
