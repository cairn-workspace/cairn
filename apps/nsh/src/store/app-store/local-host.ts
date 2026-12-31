import { computed, signal } from "nsh";
import { requestQuotaEnsureFresh } from "./quota-ensure";
import {
  type BootState,
  canUseThisComputer,
  clearMacosUnlock,
  type DesktopPresenceState,
  type DiscoveredLanHost,
  type DiscoverLanQueryOptions,
  discoverLanHosts,
  fetchHostAwake,
  fetchHostBootState,
  fetchHostLifecycleState,
  fetchHostTrayState,
  fetchMacosUnlockStatus,
  type HostLifecycleState,
  type HostTrayState,
  type LocalAwakeMode,
  type LocalRunnerState,
  type MacosUnlockStatus,
  pushHostPresence,
  saveMacosUnlock,
  setBootStateListener,
  setHostAwake,
  setHostRunnerEnabled,
  stopThisComputer,
  subscribeHostEvents,
  updateHostPresenceWindow,
} from "../../api/this-computer";
import { flushHoldingUpdates, postClientPresence } from "../../api/projects-and-conversations";
import { t } from "../../i18n";
import { applyKeepAwakeSnapshot, configureKeepAwakeBridge } from "../../lib/keep-awake";
import { notifyClientTechnicalFailure } from "../../lib/client-error-report";
import { showToast } from "../../lib/toast";
import {
  activeView,
  backgroundNotifications,
  bootstrapData,
  connectionState,
  currentConversationId,
  errorText,
  flushingHoldingUpdates,
  holdingUpdates,
  hostConfig,
  notificationPermission,
  sessionBridge,
} from "./state";

export const hostBootState = signal<BootState | null>(null);
export const hostTrayState = signal<HostTrayState | null>(null);
import { HOST_RESTART_NOTICE_DELAY_MS, shouldAutoSwitchBackendSilently } from "../../lib/backend-update-notice";
export { HOST_RESTART_NOTICE_DELAY_MS };
export const hostRestartPendingOnIdle = signal(false);
export const hostRestartBlockedSince = signal<number | null>(null);
export const hostRestartNoticeVisible = signal(false);
export const hostRestartSwitchError = signal<string | null>(null);
export const hostInFlightCount = signal(0);
export const hostSwitchingNow = signal(false);
let restartNoticeTimer: ReturnType<typeof setTimeout> | null = null;

function clearRestartNoticeTimer() {
  if (restartNoticeTimer !== null) {
    clearTimeout(restartNoticeTimer);
    restartNoticeTimer = null;
  }
}

function armRestartNoticeTimer(delayMs: number) {
  clearRestartNoticeTimer();
  restartNoticeTimer = setTimeout(() => {
    restartNoticeTimer = null;
    if (hostRestartPendingOnIdle()) {
      hostRestartNoticeVisible.set(true);
    }
  }, Math.max(0, delayMs));
}
function handleBootStateUpdate(boot: BootState): void {
  hostBootState.set(boot);
  const current = hostConfig();
  const nextOrigin = boot.origin?.trim().replace(/\/+$/, "");
  if (
    boot.serverRunning &&
    nextOrigin &&
    current?.source === "this-computer" &&
    current.url.trim().replace(/\/+$/, "") !== nextOrigin
  ) {
    void sessionBridge.reattachLocalHost?.(current);
  }
}

setBootStateListener(handleBootStateUpdate);
export const togglingLocalRunner = signal(false);
export const localRunnerError = signal<string | null>(null);

export const unlockStatus = signal<MacosUnlockStatus | null>(null);
export const unlockBusy = signal(false);
export const unlockError = signal<string | null>(null);

export const discoveredLanHosts = signal<DiscoveredLanHost[]>([]);
export const discoveringLanHosts = signal(false);
export const lanDiscoveryError = signal<string | null>(null);

export const desktopPresence = signal<DesktopPresenceState>({
  mainWindowOpen: true,
  windowFocused: true,
  canNotify: true,
  sleeping: false,
  locked: false,
  systemIdleSec: 0,
});

let eventStreamAbort: AbortController | null = null;
let eventStreamRunning = false;
let presenceHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
let lastPresenceActivityAt = Date.now();
let presenceSeq = 0;
const remotePresenceClientId = `nsh-remote-${Math.random().toString(36).slice(2, 10)}`;

const PRESENCE_HEARTBEAT_MS = 30_000;

export function currentPresenceClientId(): string {
  return localHostBridgeActive() ? (desktopPresence().clientId ?? remotePresenceClientId) : remotePresenceClientId;
}

export function notePresenceActivity(): void {
  lastPresenceActivityAt = Date.now();
  desktopPresence.update((prev) => (prev.systemIdleSec === 0 ? prev : { ...prev, systemIdleSec: 0 }));
}

export const localHostBridgeActive = computed(() => {
  if (!canUseThisComputer()) return false;
  const host = hostConfig();
  return Boolean(host && (host.source === "this-computer" || host.runsTasksHere));
});

export const selfMachineId = computed(() => {
  const id = localHostBridgeActive() ? hostTrayState()?.machineId : undefined;
  return bootstrapData()?.machines?.some((m) => m.id === id) ? (id ?? null) : null;
});

export const localRunnerState = computed<LocalRunnerState | undefined>(() => {
  const tray = hostTrayState()?.runner;
  const boot = hostBootState();
  if (tray) {
    if (boot?.runnerStarting && tray !== "on" && tray !== "served" && tray !== "failed") return "starting";
    return tray;
  }
  if (boot?.runnerStarting) return "starting";
  if (boot?.runnerRunning) return "on";
  if (boot?.runnerDisabledByUser) return "off";
  if (boot?.lastBootError) return "failed";
  return undefined;
});

export const localRunnerStarting = computed(() => localRunnerState() === "starting");

export const localRunnerManaged = computed(
  () => localHostBridgeActive() && (hostTrayState() !== null || hostBootState() !== null),
);

export function runnerStateLabel(state: LocalRunnerState | undefined): string {
  switch (state) {
    case "on":
      return t("localHost.runner.on");
    case "starting":
      return t("localHost.runner.starting");
    case "served":
      return t("localHost.runner.served");
    case "failed":
      return t("localHost.runner.failed");
    case "off":
      return t("localHost.runner.off");
    default:
      return t("localHost.runner.disconnected");
  }
}

export function awakeModeLabel(mode: LocalAwakeMode): string {
  switch (mode) {
    case "always":
      return t("localHost.awake.always");
    case "when_runner_active":
      return t("localHost.awake.whenRunnerActive");
    case "off":
      return t("localHost.awake.off");
  }
}

configureKeepAwakeBridge({
  isActive: () => localHostBridgeActive(),
  setMode: async (mode) => {
    const next = await setHostAwake({ mode });
    return { mode: next.mode, active: next.active };
  },
});

export async function refreshHostBootState(): Promise<BootState | null> {
  if (!localHostBridgeActive()) return null;
  try {
    const next = await fetchHostBootState();
    hostBootState.set(next);
    return next;
  } catch {
    return null;
  }
}

export async function refreshHostTrayState(): Promise<HostTrayState | null> {
  if (!localHostBridgeActive()) return null;
  try {
    const next = await fetchHostTrayState();
    hostTrayState.set(next);
    return next;
  } catch {
    return null;
  }
}

export async function syncKeepAwakeStatus(): Promise<void> {
  if (!localHostBridgeActive()) return;
  try {
    const status = await fetchHostAwake();
    applyKeepAwakeSnapshot({ mode: status.mode, active: status.active });
  } catch {
  }
}

export async function toggleLocalRunner(enabled?: boolean): Promise<boolean> {
  if (togglingLocalRunner() || !localHostBridgeActive()) return false;
  const prev = hostTrayState();
  const currentlyActive = prev?.runner === "on" || prev?.runner === "starting";
  const target = enabled ?? !currentlyActive;
  const optimistic: LocalRunnerState = target ? "starting" : "off";
  togglingLocalRunner.set(true);
  localRunnerError.set(null);
  if (prev) hostTrayState.set({ ...prev, runner: optimistic });
  try {
    const res = await setHostRunnerEnabled(target);
    hostTrayState.set(res.tray);
    return res.enabled;
  } catch (err) {
    hostTrayState.set(prev);
    const msg = errorText(err);
    localRunnerError.set(msg);
    if (target) {
      void notifyClientTechnicalFailure({
        source: "local-host",
        errorSummary: `Local host runner failed to start: ${msg}`,
        technicalDetail: msg,
      });
    }
    showToast(t("localHost.toast.toggleRunnerFailed", { message: msg }), { tone: "error" });
    return false;
  } finally {
    togglingLocalRunner.set(false);
  }
}

export async function loadUnlockStatus(): Promise<MacosUnlockStatus | null> {
  if (!canUseThisComputer()) return null;
  try {
    const next = await fetchMacosUnlockStatus();
    unlockStatus.set(next);
    unlockError.set(null);
    return next;
  } catch (err) {
    unlockError.set(errorText(err));
    return null;
  }
}

export async function saveUnlockCredentials(input: { username?: string; password: string }): Promise<boolean> {
  if (unlockBusy() || !canUseThisComputer()) return false;
  unlockBusy.set(true);
  unlockError.set(null);
  try {
    const next = await saveMacosUnlock({
      ...(input.username?.trim() ? { username: input.username.trim() } : {}),
      password: input.password,
    });
    unlockStatus.set(next);
    showToast(t("localHost.toast.unlockSaved"), { tone: "ok" });
    return true;
  } catch (err) {
    const msg = errorText(err);
    unlockError.set(msg);
    showToast(t("localHost.toast.unlockSaveFailed", { message: msg }), { tone: "error" });
    return false;
  } finally {
    unlockBusy.set(false);
  }
}

export async function clearUnlockCredentials(): Promise<boolean> {
  if (unlockBusy() || !canUseThisComputer()) return false;
  unlockBusy.set(true);
  unlockError.set(null);
  try {
    const next = await clearMacosUnlock();
    unlockStatus.set(next);
    showToast(t("localHost.toast.unlockCleared"), { tone: "ok" });
    return true;
  } catch (err) {
    const msg = errorText(err);
    unlockError.set(msg);
    showToast(t("localHost.toast.unlockClearFailed", { message: msg }), { tone: "error" });
    return false;
  } finally {
    unlockBusy.set(false);
  }
}

export async function syncDesktopPresence(
  patch?: Partial<DesktopPresenceState> & { userActivity?: boolean },
): Promise<boolean> {
  const prev = desktopPresence();
  const { userActivity, ...statePatch } = patch ?? {};
  const next: DesktopPresenceState = {
    ...prev,
    canNotify: backgroundNotifications() && notificationPermission() !== "denied",
    ...statePatch,
  };
  if (userActivity || (!prev.windowFocused && next.windowFocused)) {
    lastPresenceActivityAt = Date.now();
  }
  if (!prev.windowFocused && next.windowFocused && next.mainWindowOpen) {
    requestQuotaEnsureFresh("foreground", "workbench_visible");
  }
  desktopPresence.set(next);
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId || connectionState() !== "connected") return false;
  if (localHostBridgeActive()) {
    try {
      const updated = await updateHostPresenceWindow({
        mainWindowOpen: next.mainWindowOpen,
        windowFocused: next.windowFocused,
        canNotify: next.canNotify,
        sleeping: next.sleeping,
        locked: next.locked,
        systemIdleSec: next.systemIdleSec,
      });
      if (updated.clientId && updated.clientId !== next.clientId) {
        desktopPresence.update((cur) => ({ ...cur, clientId: updated.clientId }));
      }
      const pushed = await pushHostPresence({
        teamId,
        activeThreadId: currentConversationId(),
        ...(host.source === "this-computer" ? {} : { origin: host.url, token: host.token }),
      });
      return pushed.ok;
    } catch {
      return false;
    }
  }
  try {
    presenceSeq = Math.max(presenceSeq + 1, Date.now());
    const computedIdleSec = Math.max(
      next.systemIdleSec,
      Math.floor(Math.max(0, Date.now() - lastPresenceActivityAt) / 1_000),
    );
    const res = await postClientPresence(host, teamId, {
      clientId: remotePresenceClientId,
      kind: "desktop",
      focused: next.mainWindowOpen && next.windowFocused && !next.locked && !next.sleeping,
      activeThreadId: currentConversationId(),
      screenLocked: next.locked || next.sleeping,
      systemIdleSec: computedIdleSec,
      canNotify: next.canNotify,
      seq: presenceSeq,
      lastActivityAt: lastPresenceActivityAt,
      ...(userActivity ? { userActivity: true } : {}),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function startPresenceHeartbeat(): void {
  if (presenceHeartbeatTimer !== null) return;
  presenceHeartbeatTimer = setInterval(() => {
    if (connectionState() !== "connected") return;
    const idleSec = Math.floor(Math.max(0, Date.now() - lastPresenceActivityAt) / 1_000);
    void syncDesktopPresence({ systemIdleSec: idleSec });
  }, PRESENCE_HEARTBEAT_MS);
}

export function stopPresenceHeartbeat(): void {
  if (presenceHeartbeatTimer !== null) {
    clearInterval(presenceHeartbeatTimer);
    presenceHeartbeatTimer = null;
  }
}

export async function flushThreadHoldingUpdates(): Promise<boolean> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const tid = currentConversationId();
  if (!host || !teamId || !tid || activeView().kind === "worker" || flushingHoldingUpdates()) return false;
  flushingHoldingUpdates.set(true);
  try {
    const res = await flushHoldingUpdates(host, teamId, tid);
    if (res.flushed) {
      holdingUpdates.set(null);
      bootstrapData.update((boot) =>
        boot
          ? {
              ...boot,
              chiefThreads: boot.chiefThreads.map((th) =>
                th.id === tid ? { ...th, holdingUpdates: null } : th,
              ),
            }
          : boot,
      );
    }
    return res.flushed;
  } catch (err) {
    showToast(t("holdingUpdates.flushFailed", { message: errorText(err) }), { tone: "error" });
    return false;
  } finally {
    flushingHoldingUpdates.set(false);
  }
}

export function reportSystemLocked(locked: boolean): Promise<boolean> {
  return syncDesktopPresence({ locked });
}

export function reportSystemSleeping(sleeping: boolean): Promise<boolean> {
  return syncDesktopPresence({ sleeping });
}

export function reportSystemIdle(systemIdleSec: number): Promise<boolean> {
  const clamped = Number.isFinite(systemIdleSec) && systemIdleSec >= 0 ? Math.floor(systemIdleSec) : 0;
  return syncDesktopPresence({ systemIdleSec: clamped });
}

export function stopHostEventStream() {
  eventStreamRunning = false;
  eventStreamAbort?.abort();
  eventStreamAbort = null;
}

function silentReattachAfterStop(): void {
  const task = sessionBridge.reattachLocalHost?.(hostConfig() ?? undefined, { force: true });
  if (!task) return;
  void task.then(
    (ok) => {
      if (!ok) {
        hostRestartSwitchError.set(t("connectionNotice.defaultReason"));
      }
    },
    (err) => {
      hostRestartSwitchError.set(errorText(err));
    },
  );
}

export function applyHostLifecycleUpdate(data: Partial<HostLifecycleState>, options?: { noticeDelayMs?: number }): void {
  const wasPending = hostRestartPendingOnIdle();
  if (typeof data.inFlightCount === "number" && Number.isFinite(data.inFlightCount)) {
    hostInFlightCount.set(Math.max(0, Math.floor(data.inFlightCount)));
  }
  if (data.hostState === "stopped" && wasPending) {
    clearRestartNoticeTimer();
    hostRestartPendingOnIdle.set(false);
    hostRestartBlockedSince.set(null);
    hostRestartNoticeVisible.set(false);
    hostInFlightCount.set(0);
    silentReattachAfterStop();
    return;
  }
  if (typeof data.restartPendingOnIdle === "boolean") {
    hostRestartPendingOnIdle.set(data.restartPendingOnIdle);
    if (data.restartPendingOnIdle) {
      if (shouldAutoSwitchBackendSilently({ restartPendingOnIdle: true, inFlightCount: hostInFlightCount(), switchingNow: hostSwitchingNow(), bridgeActive: localHostBridgeActive() })) {
        void switchLocalHostNow({ silent: true });
        return;
      }
      if (hostRestartBlockedSince() === null) {
        hostRestartBlockedSince.set(Date.now());
        hostRestartNoticeVisible.set(false);
        armRestartNoticeTimer(options?.noticeDelayMs ?? HOST_RESTART_NOTICE_DELAY_MS);
      }
    } else {
      clearRestartNoticeTimer();
      hostRestartBlockedSince.set(null);
      hostRestartNoticeVisible.set(false);
    }
    return;
  }
  if (shouldAutoSwitchBackendSilently({ restartPendingOnIdle: hostRestartPendingOnIdle(), inFlightCount: hostInFlightCount(), switchingNow: hostSwitchingNow(), bridgeActive: localHostBridgeActive() })) {
    void switchLocalHostNow({ silent: true });
  }
}

export async function refreshHostLifecycleState(): Promise<HostLifecycleState | null> {
  if (!localHostBridgeActive()) return null;
  try {
    const state = await fetchHostLifecycleState();
    applyHostLifecycleUpdate(state);
    return state;
  } catch {
    return null;
  }
}

export async function switchLocalHostNow(options?: { silent?: boolean }): Promise<boolean> {
  if (!localHostBridgeActive() || hostSwitchingNow()) return false;
  hostSwitchingNow.set(true);
  hostRestartSwitchError.set(null);
  try {
    stopHostEventStream();
    await stopThisComputer();
    const refreshed = await sessionBridge.reattachLocalHost?.(hostConfig() ?? undefined, { force: true });
    if (refreshed) {
      clearRestartNoticeTimer();
      hostRestartPendingOnIdle.set(false);
      hostRestartBlockedSince.set(null);
      hostRestartNoticeVisible.set(false);
      hostRestartSwitchError.set(null);
      hostInFlightCount.set(0);
      return true;
    }
    const reason = t("connectionNotice.defaultReason");
    hostRestartSwitchError.set(reason);
    if (!options?.silent) {
      showToast(t("backendUpdateNotice.switchFailed", { message: reason }), { tone: "error" });
    }
    return false;
  } catch (err) {
    const msg = errorText(err);
    hostRestartSwitchError.set(msg);
    if (!options?.silent) {
      showToast(t("backendUpdateNotice.switchFailed", { message: msg }), { tone: "error" });
    }
    return false;
  } finally {
    hostSwitchingNow.set(false);
  }
}

export function startHostEventStream() {
  if (!localHostBridgeActive() || eventStreamRunning) return;
  eventStreamRunning = true;
  const controller = new AbortController();
  eventStreamAbort = controller;
  void refreshHostBootState();
  void refreshHostTrayState();
  void refreshHostLifecycleState();
  void syncKeepAwakeStatus();
  void subscribeHostEvents((event, data) => {
    if (event === "boot" && data && typeof data === "object") {
      handleBootStateUpdate(data as BootState);
    } else if (event === "tray" && data && typeof data === "object") {
      hostTrayState.set(data as HostTrayState);
    } else if (event === "lifecycle" && data && typeof data === "object") {
      applyHostLifecycleUpdate(data as Partial<HostLifecycleState>);
    } else if (event === "awake" && data && typeof data === "object") {
      const payload = data as { mode?: LocalAwakeMode; active?: boolean };
      if (payload.mode === "off" || payload.mode === "when_runner_active" || payload.mode === "always") {
        applyKeepAwakeSnapshot({ mode: payload.mode, active: Boolean(payload.active) });
      }
    }
  }, controller.signal)
    .catch(() => {})
    .finally(() => {
      if (eventStreamAbort === controller) {
        eventStreamAbort = null;
        eventStreamRunning = false;
      }
      if (!controller.signal.aborted && hostRestartPendingOnIdle()) {
        clearRestartNoticeTimer();
        hostRestartPendingOnIdle.set(false);
        hostRestartBlockedSince.set(null);
        hostRestartNoticeVisible.set(false);
        hostInFlightCount.set(0);
        silentReattachAfterStop();
      }
    });
}

export async function scanLanHosts(options?: DiscoverLanQueryOptions): Promise<DiscoveredLanHost[]> {
  if (!canUseThisComputer() || discoveringLanHosts()) return discoveredLanHosts();
  discoveringLanHosts.set(true);
  lanDiscoveryError.set(null);
  try {
    const hosts = await discoverLanHosts(options);
    discoveredLanHosts.set(hosts);
    return hosts;
  } catch (err) {
    lanDiscoveryError.set(errorText(err));
    return discoveredLanHosts();
  } finally {
    discoveringLanHosts.set(false);
  }
}

export function resetLocalHostState() {
  stopHostEventStream();
  hostBootState.set(null);
  hostTrayState.set(null);
  clearRestartNoticeTimer();
  hostRestartPendingOnIdle.set(false);
  hostRestartBlockedSince.set(null);
  hostRestartNoticeVisible.set(false);
  hostRestartSwitchError.set(null);
  hostInFlightCount.set(0);
  hostSwitchingNow.set(false);
  localRunnerError.set(null);
  togglingLocalRunner.set(false);
  discoveredLanHosts.set([]);
  lanDiscoveryError.set(null);
  discoveringLanHosts.set(false);
}
