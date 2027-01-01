import { deviceZone } from "../../lib/automation-cadence";
import { t } from "../../i18n";
import { showToast } from "../../lib/toast";
import { batch, openUrl, signal, Storage } from "nsh";
import { Window } from "nsh/desktop";
import { connectApp, createSchedule, createStdioMcpConnector, type CreateStdioMcpInput, deleteConnector, deleteSchedule, deleteSkill, fetchArchivedSkills, fetchGithubConnectionStatus, fetchSchedules, fetchSkillText, importSkill, restoreArchivedSkill, connectSlack, createSecret, decideImRequest, deleteImConnection, deleteSecret, fetchGlobalInstructions, issuePairingCode, pollGithubDevice, pollWechatLogin, reconnectIm, revokeDevice, saveGlobalInstructions, type SecretInput, startWechatLogin, updateConnector, updateSecretValue, runSchedule, saveComposioKey, setScheduleEnabled, setSkillEnabled, updateSchedule, deleteMemory, ensureProjectChannel, fetchComposioToolkits, fetchConversationUsage, fetchDailyUsage, fetchMemories, fetchSettingsSectionData, fetchDesignPages, patchMemory, reconnectApp } from "../../api/cairn-client";
import type { ConnectAppInput, HostConfig, SettingsSectionId } from "../../api/types";
import type { RawComposioToolkit } from "../../lib/mcp-directory";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { hostConfig, bootstrapData, activeView, rightTabs, artifacts, artifactStatus, memories, memoriesLoading, memoriesError, dailyUsage, dailyUsageLoading, dailyUsageError, conversationUsage, composioToolkits, settingsOpen, settingsRequest, settingsSection, pendingAddProvider, settingsMachineId, settingsSkillId, settingsAutomationId, settingsCache, currentConversationId, errorText, schedules, schedulesStatus, schedulesError, type HostActionResult, withHost, withHostResult, connectingAppId, composioKeyFor, githubCode, pairingCode, wechatLogin, archivedSkills, globalInstructions, sessionBridge } from "./state";

let artifactRequest = 0;
const WECHAT_POLL_INTERVAL_MS = 5_000;
const GITHUB_DEVICE_POLL_INTERVAL_MS = 2_000;

export function openMachineSettings(machineId: string) {
  settingsMachineId.set(machineId);
  openSettings("machines");
}

export function openSkillSettings(skillId: string) {
  settingsSkillId.set(skillId);
  openSettings("skills");
}

export function openAutomationSettings(scheduleId: string) {
  settingsAutomationId.set(scheduleId);
  openSettings("automations");
}

const KNOWN_SETTINGS_SECTIONS = new Set<SettingsSectionId>([
  "account",
  "usage",
  "general",
  "projects",
  "models",
  "machines",
  "voice",
  "automations",
  "skills",
  "git",
  "apps",
  "im",
  "remote",
  "web-search",
  "tracing",
  "advanced",
  "secrets",
]);

let settingsSectionTouched = false;

function normalizeSettingsSection(raw: string | null | undefined): SettingsSectionId {
  if (raw === "account") return "usage";
  if (raw && KNOWN_SETTINGS_SECTIONS.has(raw as SettingsSectionId)) return raw as SettingsSectionId;
  return "general";
}

function triggerSectionLoad(sec: SettingsSectionId) {
  if (sec === "usage" || sec === "account") {
    void loadDailyUsage();
  } else if (sec === "automations") {
    void loadSchedules();
  } else if (sec === "git") {
    void sessionBridge.refreshBootstrapQuiet();
  } else if (sec === "skills") {
    void loadArchivedSkills();
  } else if (sec === "apps" || sec === "secrets" || sec === "remote" || sec === "im") {
    void loadSettingsSection(sec);
  }
}

export function setSettingsSection(section: SettingsSectionId) {
  settingsSectionTouched = true;
  const normalized = normalizeSettingsSection(section);
  settingsSection.set(normalized);
  void Storage.setItem(STORAGE_KEYS.SETTINGS_SECTION, normalized).catch(() => {});
}

export async function loadLastSettingsSection() {
  const raw = await Storage.getItem(STORAGE_KEYS.SETTINGS_SECTION).catch(() => null);
  if (settingsSectionTouched) return;
  const resolved = normalizeSettingsSection(raw);
  settingsSection.set(resolved);
  if (settingsOpen()) {
    triggerSectionLoad(resolved);
  }
}

export function openSettings(section?: SettingsSectionId, options?: { addProvider?: boolean }) {
  const normalized: SettingsSectionId | undefined = section === "account" ? "usage" : section;
  batch(() => {
    if (normalized) setSettingsSection(normalized);
    if (options?.addProvider) pendingAddProvider.set(true);
    settingsOpen.set(true);
    settingsRequest.set({ section: normalized });
  });
  const win = Window.get("settings");
  if (win) {
    win.restore();
    win.focus();
  }
  triggerSectionLoad(normalized ?? settingsSection());
}

export function openAddProviderSettings() {
  openSettings("models", { addProvider: true });
}

export async function loadMemories() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  memoriesLoading.set(true);
  memoriesError.set(null);
  try {
    const list = await fetchMemories(host, teamId);
    memories.set(list);
  } catch (err) {
    memoriesError.set(errorText(err));
  } finally {
    memoriesLoading.set(false);
  }
}

export async function saveMemoryEdit(
  memoryId: string,
  content: string,
  title?: string,
): Promise<HostActionResult> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return { ok: false, error: t("storeModels.saveFailed", { message: "" }) };
  try {
    await patchMemory(host, teamId, memoryId, { title, content });
    await loadMemories();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: t("storeModels.saveFailed", { message: errorText(err) }) };
  }
}

export async function removeMemoryResult(memoryId: string): Promise<HostActionResult> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return { ok: false, error: t("storeSettings.deleteFailed", { message: "" }) };
  try {
    await deleteMemory(host, teamId, memoryId);
    await loadMemories();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: t("storeSettings.deleteFailed", { message: errorText(err) }) };
  }
}

export async function removeMemory(memoryId: string): Promise<boolean> {
  const res = await removeMemoryResult(memoryId);
  if (!res.ok) showToast(res.error);
  return res.ok;
}

export async function loadDailyUsage() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  dailyUsageLoading.set(true);
  dailyUsageError.set(null);
  try {
    const [daily, convs] = await Promise.all([
      fetchDailyUsage(host, teamId, 371),
      fetchConversationUsage(host, teamId).catch(() => ({ conversations: [] })),
    ]);
    dailyUsage.set(daily);
    conversationUsage.set(convs);
  } catch (err) {
    dailyUsageError.set(errorText(err));
  } finally {
    dailyUsageLoading.set(false);
  }
}

export async function loadArtifactsForActiveView() {
  const host = hostConfig();
  const view = activeView();
  const request = ++artifactRequest;
  const id = view.kind === "worker" ? view.todoId : currentConversationId();
  const taskIds = rightTabs().flatMap((t) => (t.kind === "task-thread" && t.todoId ? [t.todoId] : []));
  if (!host || (!id && taskIds.length === 0)) {
    artifacts.set([]);
    artifactStatus.set("ready");
    return;
  }
  artifactStatus.set("loading");
  try {
    const ownPages = id ? await fetchDesignPages(host, view.kind === "worker" ? "todos" : "threads", id) : [];
    const extraLists =
      view.kind === "worker"
        ? []
        : await Promise.all(taskIds.map((todoId) => fetchDesignPages(host, "todos", todoId).catch(() => [])));
    if (request !== artifactRequest || hostConfig() !== host) return;
    const seen = new Set<string>();
    const merged = [...ownPages, ...extraLists.flat()].filter((art) => {
      if (seen.has(art.id)) return false;
      seen.add(art.id);
      return true;
    });
    artifacts.set(merged);
    artifactStatus.set("ready");
  } catch {
    if (request === artifactRequest) artifactStatus.set("failed");
  }
}

const SETTINGS_SECTION_TTL_MS = 60_000;
const settingsSectionFetchedAt = new Map<string, number>();
const settingsSectionInFlight = new Map<string, Promise<void>>();

export async function loadSettingsSection(
  section: "apps" | "secrets" | "remote" | "im",
  options?: { force?: boolean },
) {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  const cacheKey = `${host.url}:${teamId}:${section}`;
  const existing = settingsCache()[section];
  const hasData = existing?.data !== undefined;
  const fetchedAt = settingsSectionFetchedAt.get(cacheKey);
  if (
    !options?.force &&
    hasData &&
    !existing.error &&
    fetchedAt !== undefined &&
    Date.now() - fetchedAt < SETTINGS_SECTION_TTL_MS
  ) {
    return;
  }
  if (!options?.force) {
    const pending = settingsSectionInFlight.get(cacheKey);
    if (pending) return pending;
  }
  if (!hasData) {
    settingsCache.update((prev) => ({ ...prev, [section]: { loading: true, data: prev[section]?.data } }));
  } else if (existing.error) {
    settingsCache.update((prev) => ({ ...prev, [section]: { loading: false, data: prev[section]?.data } }));
  }
  if (section === "apps" && !composioToolkits()) {
    void fetchComposioToolkits(host).then((list) => {
      if (list && list.length > 0) {
        composioToolkits.set(list as readonly RawComposioToolkit[]);
      }
    });
  }
  let run: Promise<void> | undefined;
  run = (async () => {
    try {
      const data = await fetchSettingsSectionData(host, teamId, section);
      settingsSectionFetchedAt.set(cacheKey, Date.now());
      settingsCache.update((prev) => ({ ...prev, [section]: { loading: false, data } }));
    } catch (err) {
      settingsCache.update((prev) => ({
        ...prev,
        [section]: { loading: false, data: prev[section]?.data, error: errorText(err) },
      }));
    } finally {
      if (settingsSectionInFlight.get(cacheKey) === run) {
        settingsSectionInFlight.delete(cacheKey);
      }
    }
  })();
  settingsSectionInFlight.set(cacheKey, run);
  return run;
}

export async function loadSchedules() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  if (schedulesStatus() !== "ready") schedulesStatus.set("loading");
  try {
    schedules.set(await fetchSchedules(host, teamId));
    schedulesStatus.set("ready");
  } catch (err) {
    schedulesError.set(errorText(err));
    schedulesStatus.set("error");
  }
}

export interface AutomationDraft {
  id?: string;
  todoId?: string | null;
  projectId: string | null;
  machineId?: string | null;
  modelChoice?: { provider: string; modelId: string; thinkingLevel: string | null } | null;
  reportThreadId?: string | null;
  reportProjectId?: string | null;
  reportToCoordinator?: boolean;
  maxRunMs?: number | null;
  prompt: string;
  kind?: "cron" | "once" | "webhook";
  cron?: string;
  tz?: string;
  at?: number;
}

export async function saveAutomationResult(draft: AutomationDraft): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.saveAutomationFailed"), async (host, teamId) => {
    let reportThreadId: string | null = null;
    if (!draft.todoId) {
      if (draft.reportProjectId) {
        reportThreadId = await ensureProjectChannel(host, teamId, draft.reportProjectId).then((ch) => ch.threadId ?? ch.id ?? null);
      } else if (draft.reportToCoordinator) {
        reportThreadId = bootstrapData()?.coordinatorChief?.threadId ?? null;
      } else {
        reportThreadId = draft.reportThreadId ?? null;
      }
    }
    const base = {
      ...(draft.kind === "webhook" ? { kind: "webhook" as const } : draft.at === undefined ? { kind: "cron" as const, cron: draft.cron } : { kind: "once" as const, at: draft.at }),
      projectId: draft.projectId,
      machineId: draft.machineId ?? null,
      modelChoice: draft.modelChoice ?? null,
      reportThreadId,
      maxRunMs: draft.maxRunMs ?? null,
      tz: draft.tz ?? deviceZone(),
      prompt: draft.prompt.trim(),
    };
    if (draft.todoId) {
      return draft.id
        ? updateSchedule(host, draft.id, { ...base, todoId: draft.todoId })
        : createSchedule(host, { ...base, todoId: draft.todoId });
    }
    const thread = draft.projectId
      ? await ensureProjectChannel(host, teamId, draft.projectId).then((ch) => ch.threadId ?? ch.id)
      : bootstrapData()?.coordinatorChief?.threadId;
    if (!thread) throw new Error(t("storeSettings.threadNotFound"));
    return draft.id
      ? updateSchedule(host, draft.id, { ...base, chiefThreadId: thread })
      : createSchedule(host, { ...base, chiefThreadId: thread });
  });
  if (res.ok) await loadSchedules();
  return res;
}

export async function saveAutomation(draft: AutomationDraft): Promise<boolean> {
  const res = await saveAutomationResult(draft);
  if (!res.ok) showToast(res.error);
  return res.ok;
}

export async function toggleAutomationResult(id: string, enabled: boolean): Promise<HostActionResult> {
  const prior = schedules();
  schedules.set(prior.map((s) => (s.id === id ? { ...s, enabled } : s)));
  const res = await withHostResult(enabled ? t("storeSettings.enableFailed") : t("storeSettings.disableFailed"), (host) =>
    setScheduleEnabled(host, id, enabled),
  );
  if (!res.ok) schedules.set(prior);
  else await loadSchedules();
  return res;
}

export async function toggleAutomation(id: string, enabled: boolean) {
  const res = await toggleAutomationResult(id, enabled);
  if (!res.ok) showToast(res.error);
}

export async function removeAutomationResult(id: string): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.delete"), (host) => deleteSchedule(host, id));
  if (res.ok) await loadSchedules();
  return res;
}

export async function removeAutomation(id: string) {
  const res = await removeAutomationResult(id);
  if (!res.ok) showToast(res.error);
}

export async function runAutomationResult(id: string): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.runFailed"), (host) => runSchedule(host, id));
  if (res.ok) {
    showToast(t("storeSettings.runStarted"));
    await loadSchedules();
  }
  return res;
}

export async function runAutomation(id: string) {
  const res = await runAutomationResult(id);
  if (!res.ok) showToast(res.error);
}

export interface PendingOAuthApp {
  startedAt: number;
  url: string;
}

const OAUTH_PENDING_TIMEOUT_MS = 5 * 60_000;
export const pendingOAuthApps = signal<ReadonlyMap<string, PendingOAuthApp>>(new Map());
const pendingOAuthTimers = new Map<string, ReturnType<typeof setTimeout>>();

function setPendingAppOAuth(id: string, url: string) {
  const prevTimer = pendingOAuthTimers.get(id);
  if (prevTimer) clearTimeout(prevTimer);
  const next = new Map(pendingOAuthApps());
  next.set(id, { startedAt: Date.now(), url });
  pendingOAuthApps.set(next);
  const timer = setTimeout(() => {
    pendingOAuthTimers.delete(id);
    const current = pendingOAuthApps();
    if (!current.has(id)) return;
    const pruned = new Map(current);
    pruned.delete(id);
    pendingOAuthApps.set(pruned);
  }, OAUTH_PENDING_TIMEOUT_MS);
  pendingOAuthTimers.set(id, timer);
}

export function cancelPendingAppOAuth(id: string) {
  const timer = pendingOAuthTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    pendingOAuthTimers.delete(id);
  }
  const current = pendingOAuthApps();
  if (current.has(id)) {
    const next = new Map(current);
    next.delete(id);
    pendingOAuthApps.set(next);
  }
  if (connectingAppId() === id) connectingAppId.set("");
}

export function clearPendingAppOAuth(connectorId?: string | null) {
  if (connectorId && pendingOAuthApps().has(connectorId)) {
    cancelPendingAppOAuth(connectorId);
    return;
  }
  for (const timer of pendingOAuthTimers.values()) clearTimeout(timer);
  pendingOAuthTimers.clear();
  if (pendingOAuthApps().size > 0) pendingOAuthApps.set(new Map());
}

const GITHUB_PERMISSIONS_POLL_INTERVAL_MS = 3_000;
const GITHUB_PERMISSIONS_TIMEOUT_MS = 5 * 60_000;

export const pendingGithubPermissions = signal<PendingOAuthApp | null>(null);
let githubPermissionsTimer: ReturnType<typeof setTimeout> | null = null;
let githubPermissionsGen = 0;
let githubPermissionsChecking = false;

function stopGithubPermissionsPolling() {
  if (githubPermissionsTimer !== null) {
    clearTimeout(githubPermissionsTimer);
    githubPermissionsTimer = null;
  }
}

export function cancelPendingGithubPermissions() {
  githubPermissionsGen += 1;
  stopGithubPermissionsPolling();
  githubPermissionsChecking = false;
  pendingGithubPermissions.set(null);
}

function scheduleNextGithubPermissionsPoll(gen: number) {
  stopGithubPermissionsPolling();
  githubPermissionsTimer = setTimeout(() => {
    githubPermissionsTimer = null;
    void pollGithubPermissionsOnce(gen);
  }, GITHUB_PERMISSIONS_POLL_INTERVAL_MS);
}

async function pollGithubPermissionsOnce(gen: number): Promise<void> {
  if (gen !== githubPermissionsGen) return;
  const active = pendingGithubPermissions();
  if (!active) return;
  if (Date.now() - active.startedAt >= GITHUB_PERMISSIONS_TIMEOUT_MS) {
    cancelPendingGithubPermissions();
    showToast(t("apps.githubPermissionsTimeout"), { tone: "warn" });
    return;
  }
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) {
    scheduleNextGithubPermissionsPoll(gen);
    return;
  }
  if (githubPermissionsChecking) {
    scheduleNextGithubPermissionsPoll(gen);
    return;
  }
  githubPermissionsChecking = true;
  try {
    const status = await fetchGithubConnectionStatus(host, teamId, { refresh: true });
    if (gen !== githubPermissionsGen) return;
    settingsCache.update((prev) => {
      const currentAppsEntry = prev.apps;
      const currentData = currentAppsEntry?.data;
      const nextData =
        currentData && typeof currentData === "object" && !Array.isArray(currentData)
          ? { ...(currentData as Record<string, unknown>), githubConnection: status }
          : { githubConnection: status };
      return {
        ...prev,
        apps: {
          ...(currentAppsEntry ?? { loading: false }),
          loading: false,
          data: nextData,
        },
      };
    });
    const missing = Array.isArray(status.missingPermissions) ? status.missingPermissions : [];
    if (status.connected && missing.length === 0) {
      cancelPendingGithubPermissions();
      showToast(t("apps.githubPermissionsUpdated"), { tone: "ok" });
      return;
    }
  } catch {
    // Keep polling until permissions are confirmed or timeout elapses.
  } finally {
    githubPermissionsChecking = false;
  }
  if (gen === githubPermissionsGen && pendingGithubPermissions() !== null) {
    scheduleNextGithubPermissionsPoll(gen);
  }
}

export function startGithubPermissionsUpdate(url: string) {
  const trimmed = url.trim();
  if (!trimmed) return;
  githubPermissionsGen += 1;
  const gen = githubPermissionsGen;
  stopGithubPermissionsPolling();
  pendingGithubPermissions.set({ startedAt: Date.now(), url: trimmed });
  void openUrl(trimmed);
  scheduleNextGithubPermissionsPoll(gen);
}

export function checkPendingGithubPermissionsNow() {
  if (pendingGithubPermissions() === null) return;
  void pollGithubPermissionsOnce(githubPermissionsGen);
}

let githubAuthController: AbortController | null = null;
let githubAuthGen = 0;

export function cancelGithubAuth() {
  githubAuthGen += 1;
  githubAuthController?.abort();
  githubAuthController = null;
  githubCode.set(null);
  if (connectingAppId() === "github") connectingAppId.set("");
}

export async function addAppResult(app: ConnectAppInput): Promise<HostActionResult> {
  if (connectingAppId()) return { ok: false, error: t("storeSettings.connectAppFailed", { name: app.name }) };
  connectingAppId.set(app.id);
  const isGithub = app.id === "github";
  const gen = isGithub ? ++githubAuthGen : 0;
  const controller = isGithub ? new AbortController() : null;
  if (controller) githubAuthController = controller;
  try {
    return await withHostResult(t("storeSettings.connectAppFailed", { name: app.name }), async (host, teamId) => {
      const result = await connectApp(host, teamId, app);
      if (isGithub && gen !== githubAuthGen) return;
      if (result.status === "needs-composio-key") {
        composioKeyFor.set(app);
        return;
      }
      if (result.status === "authorize") {
        if (result.code && result.attemptId) {
          githubCode.set({ code: result.code, url: result.url });
          await openUrl(result.url);
          await waitForGithub(host, teamId, result.attemptId, controller?.signal, gen);
          return;
        }
        setPendingAppOAuth(app.id, result.url);
        await openUrl(result.url);
        return;
      }
      cancelPendingAppOAuth(app.id);
      await loadSettingsSection("apps", { force: true });
    });
  } finally {
    if (!isGithub || gen === githubAuthGen) {
      if (isGithub && githubAuthController === controller) githubAuthController = null;
      if (connectingAppId() === app.id) connectingAppId.set("");
    }
  }
}

export async function addApp(app: ConnectAppInput) {
  const res = await addAppResult(app);
  if (!res.ok) showToast(res.error);
}

export function connectGithubAccount() {
  return addApp({
    source: "native",
    id: "github",
    name: "GitHub",
    url: "https://api.githubcopilot.com/mcp/",
    auth: "token",
  });
}

function abortableSleep(ms: number, abortSignal?: AbortSignal): Promise<boolean> {
  if (abortSignal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForGithub(
  host: HostConfig,
  teamId: string,
  attemptId: string,
  abortSignal?: AbortSignal,
  gen?: number,
) {
  while (githubCode() && !abortSignal?.aborted && (gen === undefined || gen === githubAuthGen)) {
    const alive = await abortableSleep(WECHAT_POLL_INTERVAL_MS, abortSignal);
    if (!alive || !githubCode() || (gen !== undefined && gen !== githubAuthGen)) return;
    const { status } = await pollGithubDevice(host, teamId, attemptId);
    if (abortSignal?.aborted || (gen !== undefined && gen !== githubAuthGen)) return;
    if (status === "pending") continue;
    githubCode.set(null);
    if (status !== "complete") throw new Error(t("storeSettings.githubAuthIncomplete"));
    await Promise.all([loadSettingsSection("apps", { force: true }), sessionBridge.refreshBootstrapQuiet()]);
  }
}

export async function submitComposioKeyResult(key: string): Promise<HostActionResult> {
  const app = composioKeyFor();
  if (!app) return { ok: false, error: t("storeSettings.keyInvalid") };
  const res = await withHostResult(t("storeSettings.keyInvalid"), (host, teamId) =>
    saveComposioKey(host, teamId, key.trim()),
  );
  if (!res.ok) return res;
  composioKeyFor.set(null);
  void addApp(app);
  return { ok: true };
}

export async function submitComposioKey(key: string): Promise<boolean> {
  const res = await submitComposioKeyResult(key);
  if (!res.ok) showToast(res.error);
  return res.ok;
}

export async function loginAppResult(connectorId: string): Promise<HostActionResult> {
  return withHostResult(t("storeSettings.openLoginFailed"), async (host, teamId) => {
    const authUrl = await reconnectApp(host, teamId, connectorId);
    setPendingAppOAuth(connectorId, authUrl);
    await openUrl(authUrl);
  });
}

export async function loginApp(connectorId: string) {
  const res = await loginAppResult(connectorId);
  if (!res.ok) showToast(res.error);
}

export async function updateConnectorLabel(connectorId: string, label: string): Promise<HostActionResult> {
  const clean = label.trim();
  if (!clean) return { ok: false, error: t("apps.detailSaveFailed") };
  const res = await withHostResult(t("apps.detailSaveFailed"), (host, teamId) =>
    updateConnector(host, teamId, connectorId, { label: clean }),
  );
  if (res.ok) await loadSettingsSection("apps", { force: true });
  return res;
}

export async function removeAppResult(connectorId: string): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.removeFailed"), (host, teamId) =>
    deleteConnector(host, teamId, connectorId),
  );
  if (res.ok) {
    cancelPendingAppOAuth(connectorId);
    await loadSettingsSection("apps", { force: true });
  }
  return res;
}

export async function removeApp(connectorId: string) {
  const res = await removeAppResult(connectorId);
  if (!res.ok) showToast(res.error);
}

export async function connectLocalMcp(input: CreateStdioMcpInput): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.connectMcpFailed", { label: input.label }), (host, teamId) =>
    createStdioMcpConnector(host, teamId, input),
  );
  if (res.ok) {
    showToast(t("storeSettings.connectedMcp", { label: input.label }));
    await loadSettingsSection("apps", { force: true });
  }
  return res;
}

export async function toggleSkillResult(skillId: string, enabled: boolean): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.saveFailedShort"), (host, teamId) =>
    setSkillEnabled(host, teamId, skillId, enabled),
  );
  if (res.ok) await sessionBridge.refreshBootstrapQuiet();
  return res;
}

export async function toggleSkill(skillId: string, enabled: boolean) {
  const res = await toggleSkillResult(skillId, enabled);
  if (!res.ok) showToast(res.error);
}

export async function loadArchivedSkills() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  try {
    const list = await fetchArchivedSkills(host, teamId);
    archivedSkills.set(Array.isArray(list) ? list : []);
  } catch {
    archivedSkills.set([]);
  }
}

export async function removeSkillResult(skillId: string, name: string): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.removeFailed"), (host, teamId) =>
    deleteSkill(host, teamId, skillId),
  );
  if (res.ok) {
    showToast(t("storeProjSet.archived", { name }), {
      tone: "ok",
      action: {
        label: t("storeProjSet.undo"),
        testID: "skill-archive-undo",
        onPress: () =>
          void restoreSkill(skillId).then((r) => {
            if (!r.ok) showToast(r.error);
          }),
      },
    });
    await Promise.all([sessionBridge.refreshBootstrapQuiet(), loadArchivedSkills()]);
  }
  return res;
}

export async function removeSkill(skillId: string, name: string) {
  const res = await removeSkillResult(skillId, name);
  if (!res.ok) showToast(res.error);
}

export async function restoreSkill(skillId: string): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.restoreSkillFailed"), (host, teamId) =>
    restoreArchivedSkill(host, teamId, skillId),
  );
  if (res.ok) {
    showToast(t("storeSettings.skillRestored"), { tone: "ok" });
    await Promise.all([sessionBridge.refreshBootstrapQuiet(), loadArchivedSkills()]);
  }
  return res;
}

export async function addSkill(source: { url: string } | { localPath: string }): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.importFailed"), (host, teamId) => importSkill(host, teamId, source));
  if (res.ok) await sessionBridge.refreshBootstrapQuiet();
  return res;
}

export async function readSkill(skillId: string): Promise<string | null> {
  let text: string | null = null;
  await withHost(t("storeSettings.readFailed"), async (host, teamId) => {
    text = await fetchSkillText(host, teamId, skillId);
  });
  return text;
}

export async function addSecretResult(input: SecretInput): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.saveSecretFailed"), (host, teamId) =>
    createSecret(host, teamId, input),
  );
  if (res.ok) await loadSettingsSection("secrets", { force: true });
  return res;
}

export async function addSecret(input: SecretInput): Promise<boolean> {
  const res = await addSecretResult(input);
  if (!res.ok) showToast(res.error);
  return res.ok;
}

export function changeSecretValueResult(id: string, value: string): Promise<HostActionResult> {
  return withHostResult(t("storeSettings.saveSecretFailed"), (host, teamId) =>
    updateSecretValue(host, teamId, id, value),
  );
}

export async function changeSecretValue(id: string, value: string): Promise<boolean> {
  const res = await changeSecretValueResult(id, value);
  if (!res.ok) showToast(res.error);
  return res.ok;
}

export async function removeSecretResult(id: string): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.deleteSecretFailed"), (host, teamId) =>
    deleteSecret(host, teamId, id),
  );
  if (res.ok) await loadSettingsSection("secrets", { force: true });
  return res;
}

export async function removeSecret(id: string) {
  const res = await removeSecretResult(id);
  if (!res.ok) showToast(res.error);
}

export async function createPairingCodeResult(): Promise<HostActionResult> {
  return withHostResult(t("storeSettings.pairingCodeFailed"), async (host) => {
    pairingCode.set(await issuePairingCode(host));
  });
}

export async function createPairingCode() {
  const res = await createPairingCodeResult();
  if (!res.ok) showToast(res.error);
}

export async function removeDeviceResult(ids: readonly string[]): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.removeDeviceFailed"), (host) =>
    Promise.all(ids.map((id) => revokeDevice(host, id))),
  );
  if (res.ok) await loadSettingsSection("remote", { force: true });
  return res;
}

export async function removeDevice(ids: readonly string[]) {
  const res = await removeDeviceResult(ids);
  if (!res.ok) showToast(res.error);
}

export async function addSlackResult(input: { appToken: string; botToken: string }): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.connectSlackFailed"), (host, teamId) =>
    connectSlack(host, teamId, input),
  );
  if (res.ok) await loadSettingsSection("im", { force: true });
  return res;
}

export async function addSlack(input: { appToken: string; botToken: string }): Promise<boolean> {
  const res = await addSlackResult(input);
  if (!res.ok) showToast(res.error);
  return res.ok;
}

export async function openWechatLoginResult(): Promise<HostActionResult> {
  return withHostResult(t("storeSettings.wechatQrFailed"), async (host, teamId) => {
    const started = await startWechatLogin(host, teamId);
    if (!started.qr) throw new Error(t("storeSettings.wechatNoQr"));
    wechatLogin.set({ loginId: started.loginId, qr: started.qr, expired: false });
    void waitForWechat(host, teamId, started.loginId);
  });
}

export async function openWechatLogin() {
  const res = await openWechatLoginResult();
  if (!res.ok) showToast(res.error);
}

async function waitForWechat(host: HostConfig, teamId: string, loginId: string) {
  while (wechatLogin()?.loginId === loginId) {
    await new Promise((resolve) => setTimeout(resolve, GITHUB_DEVICE_POLL_INTERVAL_MS));
    if (wechatLogin()?.loginId !== loginId) return;
    const { status } = await pollWechatLogin(host, teamId, loginId);
    if (status === "pending" || wechatLogin()?.loginId !== loginId) continue;
    if (status === "expired") {
      wechatLogin.update((prev) => (prev ? { ...prev, expired: true } : prev));
      return;
    }
    wechatLogin.set(null);
    await loadSettingsSection("im", { force: true });
  }
}

export async function removeIm(id: string): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.disconnectFailed"), (host, teamId) => deleteImConnection(host, teamId, id));
  if (res.ok) await loadSettingsSection("im", { force: true });
  return res;
}

export async function retryIm(id: string): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.reconnectFailed"), (host, teamId) => reconnectIm(host, teamId, id));
  if (res.ok) await loadSettingsSection("im", { force: true });
  return res;
}

export async function answerImRequest(id: string, decision: "approve" | "reject"): Promise<HostActionResult> {
  const res = await withHostResult(t("storeSettings.handleRequestFailed"), (host, teamId) => decideImRequest(host, teamId, id, decision));
  if (res.ok) await loadSettingsSection("im", { force: true });
  return res;
}

export async function openGlobalInstructionsResult(): Promise<HostActionResult> {
  return withHostResult(t("storeSettings.readGlobalFailed"), async (host, teamId) => {
    const found = await fetchGlobalInstructions(host, teamId);
    globalInstructions.set({ text: found.content ?? "", conflicts: found.conflicts?.length ?? 0 });
  });
}

export async function openGlobalInstructions() {
  const res = await openGlobalInstructionsResult();
  if (!res.ok) showToast(res.error);
}

export function storeGlobalInstructionsResult(text: string): Promise<HostActionResult> {
  return withHostResult(t("storeSettings.saveGlobalFailed"), (host, teamId) =>
    saveGlobalInstructions(host, teamId, text),
  );
}

export async function storeGlobalInstructions(text: string): Promise<boolean> {
  const res = await storeGlobalInstructionsResult(text);
  if (!res.ok) showToast(res.error);
  return res.ok;
}

export function bumpArtifactRequest() {
  artifactRequest++;
}
