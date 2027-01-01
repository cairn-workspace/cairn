import { readFile } from "fs/promises";
import { homedir } from "os";
import { run as runProcess } from "process";
import { getLocale, t } from "../../i18n";
import { resolveLocalMachineId } from "../../lib/local-machine-id";
import {
  collectPendingRuntimeUpdates,
  type CrossMachineRuntimeUnionPlan,
  pendingUpdatesFingerprint,
} from "../../lib/runtime-updates";
import { accountDisplay, pruneAccountFromMap, pruneMachineAccountFromBootstrap } from "../../lib/accounts";
import { joinWords } from "../../lib/task-standing";
import { evaluateRunnerSwitchWarning, resolveActiveRunnerModel, runnerSwitchToast } from "../../lib/runner-precheck";
import { showToast } from "../../lib/toast";
import { accountVendorReportsQuota, idOfAccountIdIdentity, isAccountVendor } from "../../../../../packages/shared/src/models/runner-accounts";
import { batch, computed, openUrl, signal } from "nsh";
import { switchOarSessionAccount, confirmMachineEnrollment, fetchPendingMachineEnrollments, patchMachine, putTeamHarnessVersions, redeemLimitReset, refreshAccountLogins, rejectMachineEnrollment, cancelAccountLogin, checkRuntimeUpdates, deleteHostAccount, deleteMachine, fetchHostAccounts, triggerRuntimeUpdate, pollAccountLogin, renameHostAccount, reorderHostAccounts, setActiveMachineAccount, startAccountLogin, submitAccountLoginCode } from "../../api/cairn-client";
import type { AccountLoginStatus, MachineAccountEntry, CairnMachine, HostConfig } from "../../api/types";
import { hostConfig, bootstrapData, currentOarSession, switchingSessionAccount, currentTodo, errorText, serverAccounts, trayPopoverOpen, trayPopoverAnchor, togglingMachineDispatch, settingDefaultMachineId, selectedMachineId, selectedModelChoice, pendingMachineEnrollments, dismissedEnrollmentIds, enrollmentActionBusy, enrollmentError, onboardingOpen, type HostActionResult, withHost, withHostResult, sessionBridge } from "./state";
import { refreshHostBootState, refreshHostTrayState } from "./local-host";
import { notifyNewModelSourceAdded } from "./top-models";
import { requestQuotaEnsureFresh } from "./quota-ensure";
import { openSettings } from "./settings";
import { updateTaskThreadSession } from "./task-threads";

export const SERVER_HOST_ID = "server";
const ACCOUNT_LOGIN_POLL_MS = 1_000;

const joinToast = (...parts: readonly string[]) =>
  getLocale().startsWith("zh") ? joinWords(...parts) : parts.join(" ");

export function serverAccountHost(): CairnMachine | null {
  const accounts = serverAccounts();
  if (!accounts) return null;
  return { id: SERVER_HOST_ID, name: t("storeMachines.cairnServer"), kind: "server", online: true, capabilities: { accounts } };
}

export async function loadServerAccounts() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  const accounts = await fetchHostAccounts(host, teamId, SERVER_HOST_ID).catch(() => null);
  if (accounts) serverAccounts.set(accounts);
}

const refreshAccounts = async (hostId: string) => {
  if (hostId === SERVER_HOST_ID) {
    await Promise.all([loadServerAccounts(), sessionBridge.refreshBootstrapQuiet()]);
    return;
  }
  await sessionBridge.refreshBootstrapQuiet();
};

export async function refreshAllAccountLogins(): Promise<boolean> {
  return withHost(t("storeMachines.refreshAccountsFailed"), async (host, teamId) => {
    requestQuotaEnsureFresh("manual", "manual_refresh");
    await refreshAccountLogins(host, teamId);
    await Promise.all([loadServerAccounts(), sessionBridge.refreshBootstrapQuiet()]);
  });
}

export async function switchMachineAccount(hostId: string, vendor: string, accountId: string, label?: string): Promise<boolean> {
  return withHost(t("storeMachines.switchFailed"), async (host, teamId) => {
    const { runningSessions } = await setActiveMachineAccount(host, teamId, hostId, vendor, accountId);
    const busy = (runningSessions ?? []).filter((s) => s.busy).length;
    if (busy > 0) showToast(t("storeMachines.switchAfterStep", { busy, label: label ?? t("storeMachines.newAccount") }));
    await refreshAccounts(hostId);
  });
}

export async function removeMachine(machineId: string, name: string): Promise<boolean> {
  return withHost(t("storeMachines.removeRunnerFailed"), async (host) => {
    await deleteMachine(host, machineId);
    bootstrapData.update((boot) =>
      boot ? { ...boot, machines: boot.machines.filter((m) => m.id !== machineId) } : boot,
    );
    showToast(joinToast(t("storeMachines.removedPrefix"), name));
    await sessionBridge.refreshBootstrapQuiet();
  });
}

export async function checkMachineRuntimeUpdates(machineId?: string, runtime?: string): Promise<boolean> {
  return withHost(t("storeMachines.checkUpdatesFailed"), async (host, teamId) => {
    await checkRuntimeUpdates(host, teamId, { machineId, runtime });
    showToast(t("storeMachines.checkingUpdates"));
    await sessionBridge.refreshBootstrapQuiet();
  });
}

export async function updateMachineRuntime(machineId: string, runtime: string): Promise<boolean> {
  return withHost(t("storeMachines.updateRuntimeFailed", { runtime }), async (host, teamId) => {
    await triggerRuntimeUpdate(host, teamId, runtime, machineId);
    showToast(t("storeMachines.updateRuntimeSent", { runtime }));
    await sessionBridge.refreshBootstrapQuiet();
  });
}

export async function updateAllMachineRuntimes(machineId: string, runtimes: readonly string[]): Promise<boolean> {
  if (runtimes.length === 0) return false;
  return withHost(t("storeMachines.updateAllFailed"), async (host, teamId) => {
    const results = await Promise.allSettled(
      runtimes.map((runtime) => triggerRuntimeUpdate(host, teamId, runtime, machineId)),
    );
    const ok = results.filter((r) => r.status === "fulfilled").length;
    const fail = results.length - ok;
    if (fail === 0) {
      showToast(t("storeMachines.updateAllSent", { count: ok }));
    } else if (ok === 0) {
      throw new Error(t("storeMachines.updateAllNone", { count: fail }));
    } else {
      showToast(t("storeMachines.updateAllPartial", { ok, fail }));
    }
    await sessionBridge.refreshBootstrapQuiet();
  });
}

export async function updatePendingRuntimeUpdates(
  items: readonly { machineId: string; updateTarget: string }[],
): Promise<boolean> {
  if (items.length === 0) return false;
  return withHost(t("storeMachines.updateAllFailed"), async (host, teamId) => {
    const results = await Promise.allSettled(
      items.map((item) => triggerRuntimeUpdate(host, teamId, item.updateTarget, item.machineId)),
    );
    const ok = results.filter((r) => r.status === "fulfilled").length;
    const fail = results.length - ok;
    if (fail === 0) {
      showToast(t("storeMachines.updateAllSent", { count: ok }));
    } else if (ok === 0) {
      throw new Error(t("storeMachines.updateAllNone", { count: fail }));
    } else {
      showToast(t("storeMachines.updateAllPartial", { ok, fail }));
    }
    await sessionBridge.refreshBootstrapQuiet();
  });
}

export async function syncCrossMachineRuntimes(
  plan: CrossMachineRuntimeUnionPlan,
  opts?: { machineId?: string },
): Promise<boolean> {
  const targetGaps = opts?.machineId
    ? plan.gaps.filter((gap) => gap.machineId === opts.machineId)
    : plan.gaps;
  if (targetGaps.length === 0) return false;
  return withHost(t("storeMachines.syncUnionFailed"), async (host, teamId) => {
    if (opts?.machineId) {
      const results = await Promise.allSettled(
        targetGaps.map((gap) =>
          triggerRuntimeUpdate(host, teamId, gap.updateTarget, gap.machineId),
        ),
      );
      const ok = results.filter((r) => r.status === "fulfilled").length;
      const fail = results.length - ok;
      if (fail === 0) {
        showToast(t("storeMachines.syncUnionMachineSent", { count: ok }));
      } else if (ok === 0) {
        throw new Error(t("storeMachines.updateAllNone", { count: fail }));
      } else {
        showToast(t("storeMachines.syncUnionPartial", { ok, fail }));
      }
      await sessionBridge.refreshBootstrapQuiet();
      return;
    }

    const tasks: Array<Promise<unknown>> = [];
    if (Object.keys(plan.desiredHarnessVersions).length > 0) {
      tasks.push(putTeamHarnessVersions(host, teamId, plan.desiredHarnessVersions));
    }
    for (const extra of plan.extraTargets) {
      tasks.push(triggerRuntimeUpdate(host, teamId, extra.updateTarget, extra.machineId));
    }
    const results = await Promise.allSettled(tasks);
    const ok = results.filter((r) => r.status === "fulfilled").length;
    const fail = results.length - ok;
    if (fail === 0) {
      showToast(
        t("storeMachines.syncUnionSent", {
          count: targetGaps.length,
          machines: plan.affectedMachineIds.length,
        }),
      );
    } else if (ok === 0) {
      throw new Error(t("storeMachines.syncUnionFailed"));
    } else {
      showToast(t("storeMachines.syncUnionPartial", { ok, fail }));
    }
    await sessionBridge.refreshBootstrapQuiet();
  });
}

let lastNotifiedRuntimeUpdateFingerprint = "";

export function maybeNotifyRuntimeUpdates(
  boot: ReturnType<typeof bootstrapData>,
  onOpenDevices: (machineId?: string) => void,
): void {
  const pending = collectPendingRuntimeUpdates(boot);
  const fp = pendingUpdatesFingerprint(pending);
  if (!fp) {
    lastNotifiedRuntimeUpdateFingerprint = "";
    return;
  }
  if (fp === lastNotifiedRuntimeUpdateFingerprint) return;
  lastNotifiedRuntimeUpdateFingerprint = fp;
  if (pending.length === 1) {
    const item = pending[0]!;
    showToast(
      t("machinesSec.updatesAvailableOne", { name: item.label, version: item.availableVersion }),
      {
        tone: "info",
        action: {
          label: t("machinesSec.updateNow"),
          testID: "toast-runtime-update-btn",
          onPress: () => {
            onOpenDevices(item.machineId);
            void updatePendingRuntimeUpdates([item]);
          },
        },
      },
    );
    return;
  }
  const uniqueMachineIds = new Set(pending.map((item) => item.machineId));
  showToast(t("machinesSec.updatesAvailableTitle", { count: pending.length }), {
    tone: "info",
    action: {
      label: t("machinesSec.updateAll"),
      testID: "toast-runtime-update-all-btn",
      onPress: () => {
        onOpenDevices(uniqueMachineIds.size === 1 ? pending[0]!.machineId : undefined);
        void updatePendingRuntimeUpdates(pending);
      },
    },
  });
}

export async function dropMachineAccount(hostId: string, vendor: string, accountId: string, label: string) {
  await withHost(t("storeMachines.removeAccountFailed"), async (host, teamId) => {
    await deleteHostAccount(host, teamId, hostId, vendor, accountId);
    if (hostId === SERVER_HOST_ID) {
      serverAccounts.update((current) => pruneAccountFromMap(current, vendor, accountId));
    } else {
      bootstrapData.update((boot) => pruneMachineAccountFromBootstrap(boot, hostId, vendor, accountId));
    }
    showToast(joinToast(t("storeMachines.removedPrefix"), label));
    await refreshAccounts(hostId);
  });
}

export async function useLimitResetResult(
  hostId: string,
  vendor: string,
  accountId: string,
  resetId?: string,
): Promise<HostActionResult> {
  return withHostResult(t("limitReset.failed"), async (host, teamId) => {
    await redeemLimitReset(host, teamId, hostId, vendor, accountId, {
      idempotencyKey: crypto.randomUUID(),
      ...(resetId ? { resetId } : {}),
    });
    showToast(t("limitReset.done"));
    await refreshAccounts(hostId);
  });
}

export async function useLimitReset(hostId: string, vendor: string, accountId: string, resetId?: string): Promise<boolean> {
  return (await useLimitResetResult(hostId, vendor, accountId, resetId)).ok;
}

export async function renameMachineAccount(
  hostId: string,
  vendor: string,
  accountId: string,
  label: string,
): Promise<boolean> {
  const clean = label.trim();
  if (!clean) return false;
  return withHost(t("storeMachines.renameFailed"), async (host, teamId) => {
    await renameHostAccount(host, teamId, hostId, vendor, accountId, clean);
    showToast(joinToast(t("storeMachines.renamedToPrefix"), clean));
    await refreshAccounts(hostId);
  });
}

export async function reorderMachineAccounts(
  hostId: string,
  vendor: string,
  accountIds: readonly string[],
): Promise<boolean> {
  return withHost(t("storeMachines.reorderAccountsFailed"), async (host, teamId) => {
    await reorderHostAccounts(host, teamId, hostId, vendor, accountIds);
    await refreshAccounts(hostId);
  });
}

export type LoginSheetWindow = "main" | "settings";

export async function switchTaskSessionAccount(
  sessionId: string,
  accountId: string,
  label?: string,
): Promise<boolean> {
  const host = hostConfig();
  if (!host || switchingSessionAccount()) return false;
  switchingSessionAccount.set(accountId);
  try {
    const res = await switchOarSessionAccount(host, sessionId, accountId);
    if (currentTodo()?.oarSessionId === sessionId) currentOarSession.set(res.session);
    updateTaskThreadSession(sessionId, res.session);
    const currentBoot = bootstrapData();
    if (currentBoot) {
      bootstrapData.set({
        ...currentBoot,
        todos: currentBoot.todos.map((item) =>
          item.oarSessionId === sessionId && item.quotaWait ? { ...item, quotaWait: null } : item,
        ),
      });
    }
    const target = label?.trim() || accountId;
    showToast(res.restarted ? t("storeMachines.switchedResuming", { target }) : t("storeMachines.switched", { target }));
    void sessionBridge.refreshBootstrapQuiet();
    return true;
  } catch (err) {
    showToast(t("storeMachines.switchSessionFailed", { message: errorText(err) }));
    return false;
  } finally {
    switchingSessionAccount.set(null);
  }
}

export interface AccountLogin {
  hostId: string;
  hostName: string;
  vendor: string;
  window: LoginSheetWindow;
  mode?: "import" | "replace" | "web_quota";
  accountId?: string;
  label?: string;
  loginId?: string;
  heldBefore: readonly string[];
  checkingCode?: boolean;
  outcome?: { kind: "added" | "already-there" | "signed-in-again"; name: string | null };
  status: AccountLoginStatus;
}

type LoginTarget = Pick<AccountLogin, "hostId" | "hostName" | "vendor" | "window" | "mode" | "accountId" | "label">;

export const accountLogin = signal<AccountLogin | null>(null);
export const quotaPending = signal<ReadonlySet<string>>(new Set());
export const importingAccounts = signal(false);

export async function importDetectedAccounts(
  targets: readonly { hostId: string; hostName: string; vendor: string }[],
  window: LoginSheetWindow,
): Promise<{ imported: string[]; interactive: boolean; failed: number; lastError: string }> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId || targets.length === 0 || importingAccounts()) {
    return { imported: [], interactive: false, failed: 0, lastError: "" };
  }
  importingAccounts.set(true);
  const imported: string[] = [];
  let failed = 0;
  let lastError = "";
  let interactive = false;
  try {
    for (const target of targets) {
      try {
        const { loginId } = await startAccountLogin(host, teamId, target.hostId, target.vendor, { mode: "import" });
        const deadline = Date.now() + 60_000;
        let settled = false;
        while (Date.now() < deadline) {
          const status = await pollAccountLogin(host, teamId, target.hostId, loginId);
          if (status.state === "completed") {
            imported.push(target.vendor);
            settled = true;
            break;
          }
          if (status.state === "failed") {
            failed += 1;
            lastError = status.error ?? "";
            settled = true;
            break;
          }
          if (status.state === "cancelled") {
            settled = true;
            break;
          }
          if (status.state === "open-url" || status.state === "enter-code" || status.state === "scan") {
            interactive = true;
            settled = true;
            accountLogin.set({
              hostId: target.hostId,
              hostName: target.hostName,
              vendor: target.vendor,
              window,
              mode: "import",
              loginId,
              heldBefore: accountsHeld(target.hostId, target.vendor).map((a) => a.id),
              status,
            });
            if (status.url) await openUrl(status.url).catch(() => {});
            void followAccountLogin(host, teamId, loginId);
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, ACCOUNT_LOGIN_POLL_MS));
        }
        if (!settled) failed += 1;
        if (interactive) break;
      } catch (err) {
        failed += 1;
        lastError = errorText(err);
      }
    }
    if (imported.length > 0) {
      await sessionBridge.refreshBootstrapQuiet();
    }
    if (imported.length > 0 && failed === 0) {
      const importedMessage = t("addProvider.toastImported", { count: imported.length });
      if (onboardingOpen()) {
        showToast(importedMessage, { tone: "ok" });
      } else {
        notifyNewModelSourceAdded(undefined, { message: importedMessage, tone: "ok" });
      }
    } else if (imported.length > 0 && failed > 0) {
      showToast(t("addProvider.toastImportedPartial", { ok: imported.length, failed }), { tone: "warn" });
    } else if (!interactive && failed > 0) {
      showToast(t("addProvider.toastImportFailed", { message: lastError || "unknown" }), { tone: "error" });
    }
    return { imported, interactive, failed, lastError };
  } finally {
    importingAccounts.set(false);
  }
}

function accountsHeld(hostId: string, vendor: string): MachineAccountEntry[] {
  const host = hostId === SERVER_HOST_ID ? serverAccountHost() : bootstrapData()?.machines.find((m) => m.id === hostId);
  return host?.capabilities?.accounts?.[vendor]?.accounts ?? [];
}

export async function beginAccountLogin(target: LoginTarget) {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  const { hostId, hostName, vendor, window, mode, accountId, label } = target;
  accountLogin.set({
    hostId,
    hostName,
    vendor,
    window,
    mode,
    accountId,
    label,
    heldBefore: accountsHeld(hostId, vendor).map((a) => a.id),
    status: { state: "starting" },
  });
  try {
    const { loginId } = await startAccountLogin(host, teamId, hostId, vendor, {
      mode,
      accountId,
      ...(label ? { label } : {}),
    });
    const current = accountLogin();
    if (!current || current.loginId || current.status.state !== "starting") {
      await cancelAccountLogin(host, teamId, hostId, loginId);
      return;
    }
    accountLogin.set({ ...current, loginId });
    await followAccountLogin(host, teamId, loginId);
  } catch (err) {
    accountLogin.update((prev) => (prev ? { ...prev, status: { state: "failed", error: errorText(err) } } : prev));
  }
}

async function followAccountLogin(host: HostConfig, teamId: string, loginId: string) {
  let opened = "";
  while (accountLogin()?.loginId === loginId) {
    const { hostId, vendor } = accountLogin()!;
    let status: Awaited<ReturnType<typeof pollAccountLogin>>;
    try {
      status = await pollAccountLogin(host, teamId, hostId, loginId);
    } catch (err) {
      accountLogin.update((prev) =>
        prev?.loginId === loginId ? { ...prev, checkingCode: false, status: { state: "failed", error: errorText(err) } } : prev,
      );
      return;
    }
    const current = accountLogin();
    if (current?.loginId !== loginId) return;
    if (status.state === "completed") {
      const { accountId } = status;
      const again = accountId ? accountsHeld(hostId, vendor).find((a) => a.id === accountId) : undefined;
      const kind = current.accountId
        ? "signed-in-again"
        : accountId && current.heldBefore.includes(accountId)
          ? "already-there"
          : "added";
      const told = status.identity && idOfAccountIdIdentity(status.identity) === null ? status.identity : null;
      const name = told ?? (again ? accountDisplay(again, vendor).primary : null);
      accountLogin.set({ ...current, status, checkingCode: false, outcome: { kind, name } });
      if (accountId) await followNewAccount(host, teamId, hostId, vendor, accountId, loginId);
      else await refreshAccounts(hostId);
      return;
    }
    accountLogin.set({ ...current, status, checkingCode: current.checkingCode && (status.state === "enter-code" || (current.mode === "web_quota" && status.state === "scan")) });
    if (status.url && status.url !== opened && current.mode !== "web_quota") {
      opened = status.url;
      await openUrl(status.url).catch(() => {});
    }
    if (status.state === "failed") return;
    if (status.state === "cancelled") {
      accountLogin.set(null);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, ACCOUNT_LOGIN_POLL_MS));
  }
}

async function followNewAccount(
  host: HostConfig,
  teamId: string,
  hostId: string,
  vendor: string,
  accountId: string,
  loginId: string,
) {
  const waits = !isAccountVendor(vendor) || accountVendorReportsQuota(vendor);
  if (waits) quotaPending.update((ids) => new Set([...ids, accountId]));
  const deadline = Date.now() + 60_000;
  try {
    for (;;) {
      const accounts = await fetchHostAccounts(host, teamId, hostId).catch(() => null);
      const account = accounts?.[vendor]?.accounts.find((a) => a.id === accountId);
      if (account) {
        await refreshAccounts(hostId);
        const name = accountDisplay(account, vendor).primary;
        const shown = accountLogin();
        if (shown?.loginId === loginId && shown.outcome && !shown.outcome.name) {
          accountLogin.set({ ...shown, outcome: { kind: shown.outcome.kind, name } });
        }
        if (!waits || account.usage || account.state !== "signed-in") return;
      }
      if (Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, ACCOUNT_LOGIN_POLL_MS));
    }
  } finally {
    quotaPending.update((ids) => new Set([...ids].filter((id) => id !== accountId)));
  }
}

export async function sendAccountLoginCode(code: string) {
  const login = accountLogin();
  if (!login?.loginId || login.checkingCode) return;
  accountLogin.set({ ...login, checkingCode: true });
  const sent = await withHost(t("storeMachines.submitCodeFailed"), (host, teamId) =>
    submitAccountLoginCode(host, teamId, login.hostId, login.loginId!, code),
  );
  const current = accountLogin();
  if (!sent && current?.loginId === login.loginId) accountLogin.set({ ...current, checkingCode: false });
}

export async function stopAccountLogin() {
  const login = accountLogin();
  accountLogin.set(null);
  if (!login?.loginId || login.status.state === "failed" || login.status.state === "completed") return;
  await withHost(t("storeMachines.cancelLoginFailed"), (host, teamId) => cancelAccountLogin(host, teamId, login.hostId, login.loginId!));
}

export function openTrayPopover(
  bounds?: { origin: { x: number; y: number }; size: { width: number; height: number } } | null,
) {
  if (bounds !== undefined) trayPopoverAnchor.set(bounds);
  trayPopoverOpen.set(true);
  requestQuotaEnsureFresh("open", "tray_open");
  void loadServerAccounts();
  void refreshHostBootState();
  void refreshHostTrayState();
}

export function closeTrayPopover() {
  trayPopoverOpen.set(false);
}

export function toggleTrayPopover(
  bounds?: { origin: { x: number; y: number }; size: { width: number; height: number } } | null,
) {
  if (trayPopoverOpen()) {
    closeTrayPopover();
    return;
  }
  openTrayPopover(bounds);
}

export function resolveDefaultMachineId(
  data: { defaultMachineId?: string | null; machines: ReadonlyArray<{ id: string; online?: boolean }> },
  current: string | null,
): string | null {
  if (data.defaultMachineId && data.machines.some((m) => m.id === data.defaultMachineId)) {
    return data.defaultMachineId;
  }
  if (current && data.machines.some((m) => m.id === current)) {
    return current;
  }
  const fallback = data.machines.find((m) => m.online) ?? data.machines[0];
  return fallback?.id ?? null;
}

export async function setDefaultMachine(machineId: string): Promise<boolean> {
  if (settingDefaultMachineId()) return false;
  const host = hostConfig();
  const data = bootstrapData();
  if (!host || !data) return false;
  const target = data.machines.find((m) => m.id === machineId);
  if (!target) return false;
  if (data.defaultMachineId === machineId && selectedMachineId() === machineId) return true;
  const prevSelected = selectedMachineId();
  const prevBootstrapDefault = data.defaultMachineId ?? null;
  const applyDefault = (nextId: string | null) => {
    selectedMachineId.set(nextId);
    const cur = bootstrapData();
    if (!cur) return;
    bootstrapData.set({ ...cur, defaultMachineId: nextId });
  };
  settingDefaultMachineId.set(machineId);
  applyDefault(machineId);
  try {
    await patchMachine(host, machineId, { isDefault: true });
    const curData = bootstrapData();
    const warning = evaluateRunnerSwitchWarning({
      machine: curData?.machines.find((m) => m.id === machineId) ?? target,
      activeModel: resolveActiveRunnerModel({ selectedModel: selectedModelChoice(), bootstrap: curData }),
      configuredProviders: curData?.providers?.providers,
    });
    if (warning) {
      const toast = runnerSwitchToast(warning, "default", openSettings);
      showToast(toast.message, toast.options);
    } else {
      showToast(t("storeMachines.setDefaultDone", { name: target.name || target.hostname || target.id }));
    }
    return true;
  } catch {
    applyDefault(prevBootstrapDefault ?? prevSelected);
    showToast(t("storeMachines.setDefaultFailed"));
    return false;
  } finally {
    settingDefaultMachineId.set(null);
  }
}

export async function toggleMachineAcceptDispatch(machineId: string) {
  if (togglingMachineDispatch()) return;
  const host = hostConfig();
  const data = bootstrapData();
  if (!host || !data) return;
  const target = data.machines.find((m) => m.id === machineId);
  if (!target) return;
  const prev = target.acceptsAutoDispatch !== false;
  const next = !prev;
  const patchList = (updated: Partial<typeof target>) => {
    const cur = bootstrapData();
    if (!cur) return;
    bootstrapData.set({
      ...cur,
      machines: cur.machines.map((m) => (m.id === machineId ? { ...m, ...updated } : m)),
    });
  };
  togglingMachineDispatch.set(true);
  patchList({ acceptsAutoDispatch: next });
  try {
    const saved = await patchMachine(host, machineId, { acceptsAutoDispatch: next });
    patchList({ ...saved, acceptsAutoDispatch: saved.acceptsAutoDispatch ?? next });
  } catch {
    patchList({ acceptsAutoDispatch: prev });
    showToast(t("storeMachines.toggleDispatchFailed"));
  } finally {
    togglingMachineDispatch.set(false);
  }
}

const prioritizedEnrollmentId = signal<string | null>(null);

export const activePendingEnrollment = computed(() => {
  const list = pendingMachineEnrollments();
  const dismissed = dismissedEnrollmentIds();
  const prioritized = prioritizedEnrollmentId();
  if (prioritized && !dismissed[prioritized]) {
    const match = list.find((entry) => entry.enrollId === prioritized);
    if (match) return match;
  }
  return list.find((entry) => !dismissed[entry.enrollId]) ?? null;
});

export async function openMachineEnrollmentFromDeepLink(enrollId: string): Promise<void> {
  batch(() => {
    dismissedEnrollmentIds.update((prev) => {
      if (!prev[enrollId]) return prev;
      const next = { ...prev };
      delete next[enrollId];
      return next;
    });
    prioritizedEnrollmentId.set(enrollId);
  });
  await refreshPendingMachineEnrollments();
  if (!pendingMachineEnrollments().some((entry) => entry.enrollId === enrollId)) {
    prioritizedEnrollmentId.set(null);
    showToast(t("storeMachines.enrollmentExpired"));
  }
}

export async function refreshPendingMachineEnrollments(
  hostArg?: HostConfig | null,
  teamIdArg?: string | null,
): Promise<void> {
  const host = hostArg ?? hostConfig();
  const teamId = teamIdArg ?? bootstrapData()?.teamId;
  if (!host || !teamId) return;
  try {
    const list = await fetchPendingMachineEnrollments(host, teamId);
    const activeIds = new Set(list.map((entry) => entry.enrollId));
    batch(() => {
      pendingMachineEnrollments.set(list);
      dismissedEnrollmentIds.update((prev) => {
        const next: Record<string, true> = {};
        for (const id of Object.keys(prev)) {
          if (activeIds.has(id)) next[id] = true;
        }
        return next;
      });
    });
  } catch {
  }
}

export async function approveMachineEnrollment(enrollId: string): Promise<boolean> {
  const host = hostConfig();
  if (!host || enrollmentActionBusy()) return false;
  enrollmentActionBusy.set(true);
  enrollmentError.set(null);
  try {
    await confirmMachineEnrollment(host, { enrollId });
    pendingMachineEnrollments.update((list) => list.filter((entry) => entry.enrollId !== enrollId));
    if (prioritizedEnrollmentId() === enrollId) prioritizedEnrollmentId.set(null);
    showToast(t("storeMachines.enrollmentApproved"));
    void sessionBridge.refreshBootstrapQuiet();
    return true;
  } catch (err) {
    const msg = errorText(err);
    enrollmentError.set(msg);
    showToast(msg);
    return false;
  } finally {
    enrollmentActionBusy.set(false);
  }
}

export async function denyMachineEnrollment(enrollId: string): Promise<boolean> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId || enrollmentActionBusy()) return false;
  enrollmentActionBusy.set(true);
  enrollmentError.set(null);
  try {
    await rejectMachineEnrollment(host, teamId, enrollId);
    pendingMachineEnrollments.update((list) => list.filter((entry) => entry.enrollId !== enrollId));
    if (prioritizedEnrollmentId() === enrollId) prioritizedEnrollmentId.set(null);
    showToast(t("storeMachines.enrollmentDenied"));
    return true;
  } catch (err) {
    const msg = errorText(err);
    enrollmentError.set(msg);
    showToast(msg);
    return false;
  } finally {
    enrollmentActionBusy.set(false);
  }
}

export function dismissMachineEnrollment(enrollId: string) {
  enrollmentError.set(null);
  if (prioritizedEnrollmentId() === enrollId) prioritizedEnrollmentId.set(null);
  dismissedEnrollmentIds.update((prev) => ({ ...prev, [enrollId]: true }));
}
