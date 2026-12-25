import { readFile } from "fs/promises";
import { homedir } from "os";
import { run as runProcess } from "process";
import { t } from "../../i18n";
import { resolveLocalMachineId } from "../../lib/local-machine-id";
import { phrase } from "../../lib/phrase";
import { resolveTaskAccountState, type TaskAccountState } from "../../lib/task-account";
import { showToast } from "../../lib/toast";
import { batch, computed, openUrl, signal } from "nsh";
import { switchOarSessionAccount, confirmMachineEnrollment, fetchPendingMachineEnrollments, patchMachine, rejectMachineEnrollment, cancelAccountLogin, checkRuntimeUpdates, deleteHostAccount, deleteMachine, fetchHostAccounts, triggerRuntimeUpdate, pollAccountLogin, renameHostAccount, reorderHostAccounts, setActiveMachineAccount, startAccountLogin, submitAccountLoginCode } from "../../api/cairn-client";
import type { AccountLoginStatus, CairnTodo, MachineAccountEntry, CairnMachine, HostConfig } from "../../api/types";
import { hostConfig, bootstrapData, foundMachineId, switchingSessionAccount, errorText, serverAccounts, trayPopoverOpen, trayPopoverAnchor, togglingMachineDispatch, pendingMachineEnrollments, dismissedEnrollmentIds, enrollmentActionBusy, enrollmentError, withHost, sessionBridge } from "./state";
import { taskThreadOf, updateTaskThreadSession } from "./task-threads";

export const SERVER_HOST_ID = "server";
const ACCOUNT_LOGIN_POLL_MS = 1_000;

export function serverAccountHost(): CairnMachine | null {
  const accounts = serverAccounts();
  if (!accounts) return null;
  return { id: SERVER_HOST_ID, name: "Cairn 服务器", kind: "server", online: true, capabilities: { accounts } };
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

export async function switchMachineAccount(hostId: string, vendor: string, accountId: string, label?: string): Promise<boolean> {
  return withHost("账号切换失败", async (host, teamId) => {
    const { runningSessions } = await setActiveMachineAccount(host, teamId, hostId, vendor, accountId);
    const busy = (runningSessions ?? []).filter((s) => s.busy).length;
    if (busy > 0) showToast(`正在运行的 ${busy} 个任务做完当前这一步后，会换到 ${label ?? "新账号"}`);
    await refreshAccounts(hostId);
  });
}

export async function removeMachine(machineId: string, name: string): Promise<boolean> {
  return withHost("移除电脑失败", async (host) => {
    await deleteMachine(host, machineId);
    bootstrapData.update((boot) =>
      boot ? { ...boot, machines: boot.machines.filter((m) => m.id !== machineId) } : boot,
    );
    showToast(phrase`已移除 ${name}`);
    await sessionBridge.refreshBootstrapQuiet();
  });
}

export async function checkMachineRuntimeUpdates(machineId?: string, runtime?: string): Promise<boolean> {
  return withHost("检查运行环境更新失败", async (host, teamId) => {
    await checkRuntimeUpdates(host, teamId, { machineId, runtime });
    showToast("已开始检查运行环境更新");
    await sessionBridge.refreshBootstrapQuiet();
  });
}

export async function updateMachineRuntime(machineId: string, runtime: string): Promise<boolean> {
  return withHost(`更新 ${runtime} 失败`, async (host, teamId) => {
    await triggerRuntimeUpdate(host, teamId, runtime, machineId);
    showToast(`已向电脑发送 ${runtime} 更新指令`);
    await sessionBridge.refreshBootstrapQuiet();
  });
}

export async function updateAllMachineRuntimes(machineId: string, runtimes: readonly string[]): Promise<boolean> {
  if (runtimes.length === 0) return false;
  return withHost("批量更新运行环境失败", async (host, teamId) => {
    const results = await Promise.allSettled(
      runtimes.map((runtime) => triggerRuntimeUpdate(host, teamId, runtime, machineId)),
    );
    const ok = results.filter((r) => r.status === "fulfilled").length;
    const fail = results.length - ok;
    if (fail === 0) {
      showToast(`已向电脑发送 ${ok} 个运行环境的更新指令`);
    } else if (ok === 0) {
      throw new Error(`${fail} 个运行环境更新指令发送失败`);
    } else {
      showToast(`已发送 ${ok} 个更新指令，${fail} 个失败`);
    }
    await sessionBridge.refreshBootstrapQuiet();
  });
}

export async function dropMachineAccount(hostId: string, vendor: string, accountId: string, label: string) {
  await withHost("移除账号失败", async (host, teamId) => {
    await deleteHostAccount(host, teamId, hostId, vendor, accountId);
    showToast(phrase`已移除 ${label}`);
    await refreshAccounts(hostId);
  });
}

export async function renameMachineAccount(
  hostId: string,
  vendor: string,
  accountId: string,
  label: string,
): Promise<boolean> {
  const clean = label.trim();
  if (!clean) return false;
  return withHost("重命名失败", async (host, teamId) => {
    await renameHostAccount(host, teamId, hostId, vendor, accountId, clean);
    showToast(phrase`已重命名为 ${clean}`);
    await refreshAccounts(hostId);
  });
}

export async function reorderMachineAccounts(
  hostId: string,
  vendor: string,
  accountIds: readonly string[],
): Promise<boolean> {
  return withHost("账号排序未保存", async (host, teamId) => {
    await reorderHostAccounts(host, teamId, hostId, vendor, accountIds);
    await refreshAccounts(hostId);
  });
}

export type LoginSheetWindow = "main" | "settings";

export function taskAccountOf(todo: CairnTodo): TaskAccountState {
  const { session, records } = taskThreadOf(todo.id);
  return resolveTaskAccountState({ session, todo, machines: bootstrapData()?.machines ?? [], serverHost: serverAccountHost(), records });
}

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
    updateTaskThreadSession(sessionId, res.session);
    const target = label?.trim() || accountId;
    showToast(res.restarted ? `已切换到 ${target}，正在原工作区继续任务` : `已切换到 ${target}`);
    void sessionBridge.refreshBootstrapQuiet();
    return true;
  } catch (err) {
    showToast(`切换账号失败：${errorText(err)}`);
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
  mode?: "import" | "replace";
  accountId?: string;
  label?: string;
  loginId?: string;
  heldBefore: readonly string[];
  checkingCode?: boolean;
  outcome?: { kind: "added" | "already-there" | "signed-in-again"; account: MachineAccountEntry | null };
  status: AccountLoginStatus;
}

type LoginTarget = Pick<AccountLogin, "hostId" | "hostName" | "vendor" | "window" | "mode" | "accountId" | "label">;

export const accountLogin = signal<AccountLogin | null>(null);
export const importingAccounts = signal(false);

export async function importDetectedAccounts(
  targets: readonly { hostId: string; hostName: string; vendor: string }[],
  window: LoginSheetWindow,
): Promise<{ imported: string[]; interactive: boolean }> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId || targets.length === 0 || importingAccounts()) {
    return { imported: [], interactive: false };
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
    if (!interactive) {
      if (imported.length > 0 && failed === 0) {
        showToast(t("addProvider.toastImported", { count: imported.length }));
      } else if (imported.length > 0 && failed > 0) {
        showToast(t("addProvider.toastImportedPartial", { ok: imported.length, failed }));
      } else if (failed > 0) {
        showToast(t("addProvider.toastImportFailed", { message: lastError || "unknown" }));
      }
    }
    return { imported, interactive };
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
    accountLogin.set({ ...current, status, checkingCode: current.checkingCode && status.state === "enter-code" });
    if (status.url && status.url !== opened) {
      opened = status.url;
      await openUrl(status.url).catch(() => {});
    }
    if (status.state === "failed") return;
    if (status.state === "cancelled") {
      accountLogin.set(null);
      return;
    }
    if (status.state === "completed") {
      const account = status.accountId ? await waitForAccount(host, teamId, hostId, vendor, status.accountId, loginId) : null;
      await refreshAccounts(hostId);
      accountLogin.update((prev) => {
        if (prev?.loginId !== loginId) return prev;
        const kind = prev.accountId
          ? "signed-in-again"
          : status.accountId && prev.heldBefore.includes(status.accountId)
            ? "already-there"
            : "added";
        return { ...prev, outcome: { kind, account } };
      });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, ACCOUNT_LOGIN_POLL_MS));
  }
}

async function waitForAccount(
  host: HostConfig,
  teamId: string,
  hostId: string,
  vendor: string,
  accountId: string,
  loginId: string,
): Promise<MachineAccountEntry | null> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && accountLogin()?.loginId === loginId) {
    const accounts = await fetchHostAccounts(host, teamId, hostId);
    const account = accounts?.[vendor]?.accounts.find((a) => a.id === accountId);
    if (account) return account;
    await new Promise((resolve) => setTimeout(resolve, ACCOUNT_LOGIN_POLL_MS));
  }
  return null;
}

export async function sendAccountLoginCode(code: string) {
  const login = accountLogin();
  if (!login?.loginId || login.checkingCode) return;
  accountLogin.set({ ...login, checkingCode: true });
  const sent = await withHost("提交代码失败", (host, teamId) =>
    submitAccountLoginCode(host, teamId, login.hostId, login.loginId!, code),
  );
  const current = accountLogin();
  if (!sent && current?.loginId === login.loginId) accountLogin.set({ ...current, checkingCode: false });
}

export async function stopAccountLogin() {
  const login = accountLogin();
  accountLogin.set(null);
  if (!login?.loginId || login.status.state === "failed" || login.status.state === "completed") return;
  await withHost("取消登录失败", (host, teamId) => cancelAccountLogin(host, teamId, login.hostId, login.loginId!));
}

export function openTrayPopover(
  bounds?: { origin: { x: number; y: number }; size: { width: number; height: number } } | null,
) {
  if (bounds !== undefined) trayPopoverAnchor.set(bounds);
  trayPopoverOpen.set(true);
  void loadServerAccounts();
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

async function readLocalHostname(): Promise<string | null> {
  try {
    const res = await runProcess("/bin/zsh", ["-c", "hostname"]);
    const trimmed = res.stdout.trim();
    return res.code === 0 && trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

export async function refreshSelfMachineId(teamId: string) {
  const host = hostConfig();
  if (!host) return;
  const machines = bootstrapData()?.machines ?? [];
  let homeDir: string | null = null;
  try {
    homeDir = homedir();
  } catch {}
  const readText = (path: string) => readFile(path, "utf8").catch(() => null);
  let resolved = await resolveLocalMachineId({
    machines,
    homeDir,
    readText,
  });
  if (!resolved && machines.length > 0) {
    const localHostname = await readLocalHostname();
    if (localHostname) {
      resolved = await resolveLocalMachineId({
        machines,
        homeDir,
        localHostname,
        readText,
      });
    }
  }
  if (bootstrapData()?.teamId === teamId) foundMachineId.set(resolved);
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
    showToast("切换接单状态失败");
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
    showToast("请求已过期，请在那台电脑上重新发起");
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
    showToast("已允许加入");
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
    showToast("已拒绝加入");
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
