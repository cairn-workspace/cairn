import { deviceZone } from "../../lib/automation-cadence";
import { showToast } from "../../lib/toast";
import { batch, openUrl, signal } from "nsh";
import { Window } from "nsh/desktop";
import { connectApp, createSchedule, deleteConnector, deleteSchedule, deleteSkill, fetchSchedules, fetchSkillText, importSkill, connectSlack, createSecret, decideImRequest, deleteImConnection, deleteSecret, fetchGlobalInstructions, issuePairingCode, pollGithubDevice, pollWechatLogin, reconnectIm, revokeDevice, saveGlobalInstructions, type SecretInput, startWechatLogin, updateSecretValue, runSchedule, saveComposioKey, setScheduleEnabled, setSkillEnabled, updateSchedule, deleteMemory, ensureProjectChannel, fetchComposioToolkits, fetchConversationUsage, fetchDailyUsage, fetchMemories, fetchSettingsSectionData, fetchArchivedSkills, fetchDesignPages, restoreSkill, patchMemory, reconnectApp, createStdioMcpConnector, type CreateStdioMcpInput } from "../../api/cairn-client";
import type { ArchivedSkill, ConnectAppInput, HostConfig, SettingsSectionId } from "../../api/types";
import type { RawComposioToolkit } from "../../lib/mcp-directory";
import { hostConfig, bootstrapData, rightTabs, artifacts, artifactStatus, memories, memoriesLoading, memoriesError, dailyUsage, dailyUsageLoading, dailyUsageError, conversationUsage, composioToolkits, settingsOpen, settingsSection, settingsMachineId, settingsCache, currentConversationId, errorText, schedules, schedulesStatus, schedulesError, withHost, connectingAppId, composioKeyFor, githubCode, pairingCode, wechatLogin, globalInstructions, sessionBridge, pendingAddProvider } from "./state";

let artifactRequest = 0;
const WECHAT_POLL_INTERVAL_MS = 5_000;
const GITHUB_DEVICE_POLL_INTERVAL_MS = 2_000;

export function openMachineSettings(machineId: string) {
  settingsMachineId.set(machineId);
  openSettings("machines");
}

export function openSettings(section?: SettingsSectionId, options?: { addProvider?: boolean }) {
  const normalized: SettingsSectionId | undefined = section === "account" ? "usage" : section;
  batch(() => {
    if (normalized) settingsSection.set(normalized);
    if (options?.addProvider) pendingAddProvider.set(true);
    settingsOpen.set(true);
  });
  const win = Window.get("settings");
  if (win) {
    win.restore();
    win.focus();
  }
  const sec = normalized ?? settingsSection();
  if (sec === "usage" || sec === "account") {
    void loadDailyUsage();
  } else if (sec === "automations") {
    void loadSchedules();
  } else if (sec === "git") {
    void sessionBridge.refreshBootstrapQuiet();
  } else if (sec === "apps" || sec === "secrets" || sec === "remote" || sec === "im") {
    void loadSettingsSection(sec);
  }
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
): Promise<boolean> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return false;
  try {
    await patchMemory(host, teamId, memoryId, { title, content });
    await loadMemories();
    return true;
  } catch (err) {
    showToast(`保存失败：${errorText(err)}`);
    return false;
  }
}

export async function removeMemory(memoryId: string): Promise<boolean> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return false;
  try {
    await deleteMemory(host, teamId, memoryId);
    await loadMemories();
    return true;
  } catch (err) {
    showToast(`删除失败：${errorText(err)}`);
    return false;
  }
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
  const request = ++artifactRequest;
  const id = currentConversationId();
  const taskIds = rightTabs().flatMap((t) => (t.kind === "task-thread" && t.todoId ? [t.todoId] : []));
  if (!host || (!id && taskIds.length === 0)) {
    artifacts.set([]);
    artifactStatus.set("ready");
    return;
  }
  artifactStatus.set("loading");
  try {
    const ownPages = id ? await fetchDesignPages(host, "threads", id) : [];
    const extraLists = await Promise.all(taskIds.map((todoId) => fetchDesignPages(host, "todos", todoId).catch(() => [])));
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
  prompt: string;
  cron?: string;
  tz?: string;
  at?: number;
}

export async function saveAutomation(draft: AutomationDraft): Promise<boolean> {
  const saved = await withHost("保存自动化失败", async (host, teamId) => {
    const base = {
      ...(draft.at === undefined ? { kind: "cron" as const, cron: draft.cron } : { kind: "once" as const, at: draft.at }),
      projectId: draft.projectId,
      tz: draft.tz ?? deviceZone(),
      prompt: draft.prompt.trim(),
    };
    if (draft.id && draft.todoId) return updateSchedule(host, draft.id, { ...base, todoId: draft.todoId });
    const thread = draft.projectId
      ? await ensureProjectChannel(host, teamId, draft.projectId).then((ch) => ch.threadId ?? ch.id)
      : bootstrapData()?.coordinatorChief?.threadId;
    if (!thread) throw new Error("没有找到要运行的对话");
    return draft.id
      ? updateSchedule(host, draft.id, { ...base, chiefThreadId: thread })
      : createSchedule(host, { ...base, chiefThreadId: thread });
  });
  if (saved) await loadSchedules();
  return saved;
}

export async function toggleAutomation(id: string, enabled: boolean) {
  const prior = schedules();
  schedules.set(prior.map((s) => (s.id === id ? { ...s, enabled } : s)));
  if (!(await withHost(enabled ? "启用失败" : "停用失败", (host) => setScheduleEnabled(host, id, enabled)))) schedules.set(prior);
  else await loadSchedules();
}

export async function removeAutomation(id: string) {
  if (await withHost("删除失败", (host) => deleteSchedule(host, id))) await loadSchedules();
}

export async function runAutomation(id: string) {
  if (await withHost("运行失败", (host) => runSchedule(host, id))) {
    showToast("已开始运行");
    await loadSchedules();
  }
}

export async function addApp(app: ConnectAppInput) {
  if (connectingAppId()) return;
  connectingAppId.set(app.id);
  await withHost(`连接 ${app.name} 失败`, async (host, teamId) => {
    const result = await connectApp(host, teamId, app);
    if (result.status === "needs-composio-key") {
      composioKeyFor.set(app);
      return;
    }
    if (result.status === "authorize") {
      if (result.code && result.attemptId) {
        githubCode.set({ code: result.code, url: result.url });
        await openUrl(result.url);
        await waitForGithub(host, teamId, result.attemptId);
        return;
      }
      await openUrl(result.url);
      return;
    }
    await loadSettingsSection("apps", { force: true });
  });
  connectingAppId.set("");
}

async function waitForGithub(host: HostConfig, teamId: string, attemptId: string) {
  while (githubCode()) {
    await new Promise((resolve) => setTimeout(resolve, WECHAT_POLL_INTERVAL_MS));
    if (!githubCode()) return;
    const { status } = await pollGithubDevice(host, teamId, attemptId);
    if (status === "pending") continue;
    githubCode.set(null);
    if (status !== "complete") throw new Error("GitHub 没有完成授权");
    await Promise.all([loadSettingsSection("apps", { force: true }), sessionBridge.refreshBootstrapQuiet()]);
  }
}

export async function submitComposioKey(key: string): Promise<boolean> {
  const app = composioKeyFor();
  if (!app || !(await withHost("密钥没有通过验证", (host, teamId) => saveComposioKey(host, teamId, key.trim())))) return false;
  composioKeyFor.set(null);
  void addApp(app);
  return true;
}

export async function loginApp(connectorId: string) {
  await withHost("打开登录页失败", async (host, teamId) => openUrl(await reconnectApp(host, teamId, connectorId)));
}

export async function removeApp(connectorId: string) {
  if (await withHost("移除失败", (host, teamId) => deleteConnector(host, teamId, connectorId))) await loadSettingsSection("apps", { force: true });
}

export async function connectLocalMcp(input: CreateStdioMcpInput): Promise<boolean> {
  const ok = await withHost(`接入 ${input.label} 失败`, (host, teamId) =>
    createStdioMcpConnector(host, teamId, input),
  );
  if (ok) {
    showToast(`已接入 ${input.label}`);
    await loadSettingsSection("apps", { force: true });
  }
  return ok;
}

export async function toggleSkill(skillId: string, enabled: boolean) {
  if (await withHost("保存失败", (host, teamId) => setSkillEnabled(host, teamId, skillId, enabled))) await sessionBridge.refreshBootstrapQuiet();
}

export async function removeSkill(skillId: string) {
  if (await withHost("移除失败", (host, teamId) => deleteSkill(host, teamId, skillId))) await sessionBridge.refreshBootstrapQuiet();
}

export const archivedSkills = signal<readonly ArchivedSkill[]>([]);

export async function loadArchivedSkills() {
  await withHost("已归档的技能加载失败", async (host, teamId) => archivedSkills.set(await fetchArchivedSkills(host, teamId)));
}

export async function bringBackSkill(skill: Pick<ArchivedSkill, "id" | "name">) {
  if (!(await withHost(`「${skill.name}」恢复失败`, (host, teamId) => restoreSkill(host, teamId, skill.id)))) return;
  showToast(`已恢复「${skill.name}」`, { tone: "ok" });
  await Promise.all([sessionBridge.refreshBootstrapQuiet(), loadArchivedSkills()]);
}

export async function addSkill(source: { url: string } | { localPath: string }): Promise<boolean> {
  const added = await withHost("导入失败", (host, teamId) => importSkill(host, teamId, source));
  if (added) await sessionBridge.refreshBootstrapQuiet();
  return added;
}

export async function readSkill(skillId: string): Promise<string | null> {
  let text: string | null = null;
  await withHost("读取失败", async (host, teamId) => {
    text = await fetchSkillText(host, teamId, skillId);
  });
  return text;
}

export async function addSecret(input: SecretInput): Promise<boolean> {
  const saved = await withHost("保存密钥失败", (host, teamId) => createSecret(host, teamId, input));
  if (saved) await loadSettingsSection("secrets", { force: true });
  return saved;
}

export function changeSecretValue(id: string, value: string): Promise<boolean> {
  return withHost("保存密钥失败", (host, teamId) => updateSecretValue(host, teamId, id, value));
}

export async function removeSecret(id: string) {
  if (await withHost("删除密钥失败", (host, teamId) => deleteSecret(host, teamId, id))) await loadSettingsSection("secrets", { force: true });
}

export async function createPairingCode() {
  await withHost("生成配对码失败", async (host) => pairingCode.set(await issuePairingCode(host)));
}

export async function removeDevice(ids: readonly string[]) {
  await withHost("移除设备失败", (host) => Promise.all(ids.map((id) => revokeDevice(host, id))));
  await loadSettingsSection("remote", { force: true });
}

export async function addSlack(input: { appToken: string; botToken: string }): Promise<boolean> {
  const saved = await withHost("连接 Slack 失败", (host, teamId) => connectSlack(host, teamId, input));
  if (saved) await loadSettingsSection("im", { force: true });
  return saved;
}

export async function openWechatLogin() {
  await withHost("读取微信二维码失败", async (host, teamId) => {
    const started = await startWechatLogin(host, teamId);
    if (!started.qr) throw new Error("微信没有返回二维码");
    wechatLogin.set({ loginId: started.loginId, qr: started.qr, expired: false });
    await waitForWechat(host, teamId, started.loginId);
  });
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

export async function removeIm(id: string) {
  if (await withHost("断开失败", (host, teamId) => deleteImConnection(host, teamId, id))) await loadSettingsSection("im", { force: true });
}

export async function retryIm(id: string) {
  if (await withHost("重新连接失败", (host, teamId) => reconnectIm(host, teamId, id))) await loadSettingsSection("im", { force: true });
}

export async function answerImRequest(id: string, decision: "approve" | "reject") {
  if (await withHost("处理请求失败", (host, teamId) => decideImRequest(host, teamId, id, decision))) await loadSettingsSection("im", { force: true });
}

export async function openGlobalInstructions() {
  await withHost("读取全局指令失败", async (host, teamId) => {
    const found = await fetchGlobalInstructions(host, teamId);
    globalInstructions.set({ text: found.content ?? "", conflicts: found.conflicts?.length ?? 0 });
  });
}

export function storeGlobalInstructions(text: string): Promise<boolean> {
  return withHost("保存全局指令失败", (host, teamId) => saveGlobalInstructions(host, teamId, text));
}

export function bumpArtifactRequest() {
  artifactRequest++;
}
