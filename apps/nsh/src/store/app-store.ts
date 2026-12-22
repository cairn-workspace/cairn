import type { QuestionAnswer } from "../lib/pending-question";
import { activityLabel, latestStep, resolveTraceLocale } from "../lib/trace-text";
import { showToast, toastMessage } from "../lib/toast";
export { showToast, toastMessage };
import { childrenOf, type ChildSession } from "../lib/work-trace";
import { applySidebarProjectOrder, SIDEBAR_PROJECT_ORDER_KEY } from "../../../../packages/shared/src/sidebar-project-order";
import { providerName } from "../lib/format";
import {
  type DeepLinkAuthKind,
  type DeepLinkRoute,
  formatAuthDoneMessage,
  parseDeepLink,
  parseOAuthCallbackEvent,
} from "../lib/deep-link";
import { formatHandoffError, normalizeHandoffTargets } from "../lib/machine-handoff";
import { toggleFavoriteModelList } from "../lib/model-settings";
import { notificationBanner, type NotificationRecordLike, notificationTarget } from "../lib/notification-banner";
import { readCachedBootstrap, readCachedMessages, writeCachedBootstrap, writeCachedMessages } from "../lib/offline-cache";
import { cairnFetch } from "../api/cairn-client";
import { COLOR_SCHEMES, type ColorSchemeId, colorSchemeTheme } from "../lib/color-schemes";
import { batch, computed, LayoutAnimation, locale, Notifications, openUrl, Picker, setColorScheme, setTheme, signal, Storage } from "nsh";
import { mkdir, writeFile } from "fs/promises";
import { homedir } from "os";
import { spawn } from "process";
import { collectOutputs, type OutputType, replyTexts } from "../lib/outputs";
import { type Attachment, isPageFile, isTextFile, opensInViewer, textPreviewHtml } from "../lib/message-attachments";
import { isAvailable, Menu, Window, type MenuItem } from "nsh/desktop";
import { checkForUpdate, downloadUpdate, installAndRestart, installOnQuit, shellInfo } from "nsh/updater";
import { createAppUpdateController, IDLE_APP_UPDATE, type AppUpdateState } from "../lib/app-update";
import {
  acquireComputerControl,
  connectApp,
  createSchedule,
  deleteConnector,
  deleteSchedule,
  deleteSkill,
  fetchSchedules,
  fetchSkillText,
  importSkill,
  connectSlack,
  createSecret,
  decideImRequest,
  deleteImConnection,
  deleteSecret,
  fetchGlobalInstructions,
  issuePairingCode,
  pollGithubDevice,
  pollWechatLogin,
  reconnectIm,
  revokeDevice,
  saveGlobalInstructions,
  type SecretInput,
  startWechatLogin,
  updateSecretValue,
  runSchedule,
  saveComposioKey,
  setScheduleEnabled,
  setSkillEnabled,
  updateSchedule,
  answerChiefQuestion,
  cancelChiefQuestion,
  archiveTodo,
  checkMacPermissions,
  connectTeamStream,
  createCairnProvider,
  createProject,
  deleteMemory,
  deleteTodo,
  ensureProjectChannel,
  fetchBootstrap,
  fetchComposioToolkits,
  fetchComputers,
  fetchConversationUsage,
  fetchDailyUsage,
  fetchMemories,
  fetchMessages,
  fetchOarHandoffTargets,
  fetchOarRecords,
  fetchOarSession,
  handoffOarSession,
  fetchSelfMachineId,
  switchOarSessionAccount,
  fetchSettingsSectionData,
  fetchDesignPages,
  fetchAttachmentBytes,
  fetchAttachmentText,
  followStreamConversations,
  loadLocalHostConfig,
  openComputerScreen,
  openMacPermissionPane,
  confirmMachineEnrollment,
  fetchPendingMachineEnrollments,
  pairWithCode,
  patchMachine,
  rejectMachineEnrollment,
  signInWithPassword,
  signOutDevice,
  patchMemory,
  fetchProjectBranches,
  patchProject,
  putTopModels,
  pickLocalFolder,
  probeOllama,
  reconnectApp,
  releaseComputerControl,
  retryChiefThread,
  newClientMessageId,
  retryFailedTurns,
  sendConversationMessage,
  sendOarInput,
  sendTodoMessage,
  cancelAccountLogin,
  checkRuntimeUpdates,
  deleteHostAccount,
  deleteMachine,
  fetchHostAccounts,
  fetchProjectBranchNames,
  triggerRuntimeUpdate,
  pollAccountLogin,
  renameHostAccount,
  reorderHostAccounts,
  saveProviderOrder,
  setActiveMachineAccount,
  startAccountLogin,
  submitAccountLoginCode,
  setOarModel,
  setThreadModel,
  fetchOarModel,
  fetchThreadStatus,
  shipOarSession,
  stopAndDoneTodo,
  stopChiefThread,
  stopOarSession,
  testProvider,
  testSubscriptionModel,
  uploadAttachment,
  type CreateProviderInput,
  type MacPermissionStatus,
  type OllamaProbeResult,
} from "../api/cairn-client";
import type {
  AccountLoginStatus,
  PendingMachineEnrollment,
  MachineAccountEntry,
  MachineVendorAccounts,
  CairnSchedule,
  ConnectAppInput,
  ActiveView,
  CairnArtifact,
  CairnBootstrap,
  CairnContextUsage,
  CairnConversationModel,
  CairnMachine,
  CairnMemory,
  CairnMessage,
  CairnOarSession,
  CairnProject,
  CairnProjectBranchesResponse,
  CairnTodo,
  ComputerRecord,
  ComputerScreenResponse,
  ConversationUsageResponse,
  CreateProjectInput,
  PatchProjectInput,
  DailyUsageResponse,
  HostConfig,
  ModelCatalogItem,
  OarHandoffTarget,
  OarStreamRecord,
  OutputPreviewItem,
  PendingAttachment,
  ProviderModelGroup,
  RightPanelTab,
  RightTabId,
  ProjectBranchesResponse,
  SettingsSectionId,
} from "../api/types";
import { extractMessageText } from "../lib/format";
import type { DirectoryFilterCategory, RawComposioToolkit } from "../lib/mcp-directory";
import {
  changesSessionStatus,
  joinNewestPage,
  mergeRecords,
  openRecordStream,
} from "../lib/record-stream";

export const hostConfig = signal<HostConfig | null>(null);
export const connectionState = signal<"idle" | "loading" | "connected" | "error">("idle");
export const connectionError = signal<string | null>(null);
export const needsPairing = signal(false);
export const pairingBusy = signal(false);

export const bootstrapData = signal<CairnBootstrap | null>(null);
export const activeView = signal<ActiveView>({ kind: "coordinator" });

export const messages = signal<CairnMessage[]>([]);
export const messagesLoading = signal(false);
export const messagesError = signal<string | null>(null);
export const sendingMessage = signal(false);
export const activeRun = signal<unknown>(null);

export const traceLocale = () => resolveTraceLocale(bootstrapData()?.user?.locale, locale());

export const helperSessions = signal<ChildSession[]>([]);
export const nativeAgents = signal<string[][]>([]);
export const helperView = signal<{
  session: ChildSession;
  records: OarStreamRecord[];
  loading: boolean;
  reconnecting?: boolean;
  error?: string;
} | null>(null);
export const liveActivity = signal("");
export const oarReconnecting = signal(false);
export const pendingInputs = signal<{ sessionId: string; id: string; text: string }[]>([]);

interface FollowedSession {
  sessionId: string;
  hostUrl: string;
  close: () => void;
}
let recordRequest = 0;
let workerSessionId: string | null = null;
let workerStream: FollowedSession | null = null;
let helperStream: { close: () => void } | null = null;
let helperRequest: symbol | null = null;
let childrenTimer: ReturnType<typeof setTimeout> | null = null;

function closeWorkerStream() {
  workerStream?.close();
  workerStream = null;
  oarReconnecting.set(false);
  currentOarSession.set(null);
}

export function closeHelper() {
  helperStream?.close();
  helperStream = null;
  helperView.set(null);
}

function scheduleChildrenRefresh(host: HostConfig) {
  if (childrenTimer) return;
  childrenTimer = setTimeout(() => {
    childrenTimer = null;
    const parent = currentTodo()?.oarSessionId;
    if (parent && activeView().kind === "worker") void loadChildren(host, parent, recordRequest, true);
  }, 1500);
}

export async function inspectHelper(session: ChildSession) {
  const host = hostConfig();
  if (
    !host ||
    session.kind !== "helper" ||
    !session.parentSessionId ||
    session.parentSessionId !== currentTodo()?.oarSessionId
  )
    return;
  closeHelper();
  const request = Symbol(session.id);
  helperRequest = request;
  helperView.set({ session, records: [], loading: true });
  const update = (patch: Partial<NonNullable<ReturnType<typeof helperView>>>) => {
    const view = helperView();
    if (view && helperRequest === request) helperView.set({ ...view, ...patch });
  };
  try {
    const data = await fetchOarRecords(host, session.id, 200);
    if (!helperView() || helperRequest !== request) return;
    update({ loading: false, records: data.records });
    const stream = openRecordStream(host, session.id, newestSeq(data), {
      onRecords: (records) => {
        update({ records: mergeRecords(helperView()?.records ?? [], records) });
        if (changesSessionStatus(records)) scheduleChildrenRefresh(host);
      },
      onReconnecting: (reconnecting) => {
        update({ reconnecting });
        if (!reconnecting) scheduleChildrenRefresh(host);
      },
      onExpired: () => {
        const view = helperView();
        if (view && helperRequest === request) void inspectHelper(view.session);
      },
    });
    helperStream = stream;
  } catch {
    update({ loading: false, error: "读取助手会话失败" });
  }
}

function newestSeq(page: { records: OarStreamRecord[]; latestGlobalSeq: number }) {
  return Math.max(page.latestGlobalSeq, page.records.at(-1)?.globalSeq ?? 0);
}

function dropEchoedInputs(records: OarStreamRecord[]) {
  const echoed = new Set(records.map((r) => r.payload?.clientMessageId));
  if (pendingInputs().some((p) => echoed.has(p.id)))
    pendingInputs.update((prev) => prev.filter((p) => !echoed.has(p.id)));
}

function receiveWorkerRecords(host: HostConfig, records: OarStreamRecord[]) {
  const agents = new Map(nativeAgents().map((path) => [path.join("\n"), path]));
  for (const r of records) {
    const path = r.payload?.agentPath;
    if (Array.isArray(path) && path.length > 0) agents.set(path.join("\n"), path.map(String));
  }
  batch(() => {
    oarRecords.update((prev) => mergeRecords(prev, records));
    if (agents.size !== nativeAgents().length) nativeAgents.set([...agents.values()]);
    dropEchoedInputs(records);
  });
  if (changesSessionStatus(records)) {
    scheduleChildrenRefresh(host);
    const activeSid = currentTodo()?.oarSessionId;
    if (activeSid) {
      void fetchOarSession(host, activeSid)
        .then((session) => {
          if (session && currentTodo()?.oarSessionId === activeSid) currentOarSession.set(session);
        })
        .catch(() => {});
    }
  }
}

async function loadWorkerRecords(host: HostConfig, id: string) {
  const request = ++recordRequest;
  if (workerStream && (workerStream.sessionId !== id || workerStream.hostUrl !== host.url))
    closeWorkerStream();
  if (workerSessionId !== id) {
    oarRecords.set([]);
    currentOarSession.set(null);
  }
  workerSessionId = id;
  void loadChildren(host, id, request);
  oarLoading.set(oarRecords().length === 0);
  oarError.set(null);
  try {
    const [res, sessionMeta] = await Promise.all([
      fetchOarRecords(host, id, 200),
      fetchOarSession(host, id).catch(() => null),
    ]);
    if (request !== recordRequest || currentTodo()?.oarSessionId !== id) return;
    if (sessionMeta) currentOarSession.set(sessionMeta);
    batch(() => {
      nativeAgents.set(res.nativeAgents);
      oarRecords.set(joinNewestPage(oarRecords(), res.records));
      dropEchoedInputs(res.records);
    });
    if (workerStream) return;
    const stream = openRecordStream(host, id, newestSeq(res), {
      onRecords: (records) => receiveWorkerRecords(host, records),
      onReconnecting: (reconnecting) => oarReconnecting.set(reconnecting),
      onExpired: () => {
        workerStream = null;
        oarRecords.set([]);
        void loadWorkerRecords(host, id);
      },
    });
    workerStream = { sessionId: id, hostUrl: host.url, close: stream.close };
  } catch (err) {
    if (request === recordRequest) oarError.set(err instanceof Error ? err.message : String(err));
  } finally {
    if (request === recordRequest) oarLoading.set(false);
  }
}

export const taskSteps = signal<Record<string, string>>({});
const taskStreams = new Map<string, () => void>();
const TASK_STEP_RECORDS = 60;

export function followTaskSteps(sessionIds: string[]) {
  const host = hostConfig();
  const wanted = new Set(host ? sessionIds : []);
  for (const [id, close] of taskStreams) {
    if (wanted.has(id)) continue;
    close();
    taskStreams.delete(id);
  }
  if (!host) return;
  for (const id of wanted) if (!taskStreams.has(id)) void followTaskStep(host, id);
}

async function followTaskStep(host: HostConfig, id: string) {
  let records: OarStreamRecord[] = [];
  let closed = false;
  let stream: { close: () => void } | null = null;
  const close = () => {
    closed = true;
    stream?.close();
  };
  const receive = (fresh: OarStreamRecord[]) => {
    records = mergeRecords(records, fresh).slice(-TASK_STEP_RECORDS);
    const step = latestStep(records, traceLocale());
    if (step && taskSteps()[id] !== step) taskSteps.update((all) => ({ ...all, [id]: step }));
  };
  taskStreams.set(id, close);
  try {
    const page = await fetchOarRecords(host, id, TASK_STEP_RECORDS);
    if (closed) return;
    receive(page.records);
    stream = openRecordStream(host, id, newestSeq(page), {
      onRecords: receive,
      onReconnecting: () => {},
      onExpired: () => void followTaskStep(host, id),
    });
  } catch {
    if (taskStreams.get(id) === close) taskStreams.delete(id);
  }
}

const coordinatorSessions = signal<OarStreamRecord[][]>([]);
export const coordinatorRecords = computed(() => coordinatorSessions().flat());

let coordinatorStream: (FollowedSession & { threadId: string }) | null = null;
let coordinatorRequest = 0;
const COORDINATOR_HISTORY_READS = 6;

function closeCoordinatorStream() {
  coordinatorRequest++;
  coordinatorStream?.close();
  coordinatorStream = null;
  coordinatorSessions.set([]);
}

function followCoordinatorSession(host: HostConfig, threadId: string, sessionId: string, afterSeq: number) {
  coordinatorStream?.close();
  const stream = openRecordStream(host, sessionId, afterSeq, {
    onRecords: (records) =>
      coordinatorSessions.update((all) => [...all.slice(0, -1), mergeRecords(all.at(-1) ?? [], records)]),
    onReconnecting: () => {},
    onExpired: () => {
      closeCoordinatorStream();
      void loadCoordinatorRecords(host, threadId);
    },
  });
  coordinatorStream = { threadId, sessionId, hostUrl: host.url, close: stream.close };
}

async function loadCoordinatorRecords(host: HostConfig, threadId: string) {
  const request = ++coordinatorRequest;
  const stale = () => request !== coordinatorRequest || currentConversationId() !== threadId;
  try {
    const { sessions } = await cairnFetch<{ sessions?: ChildSession[] }>(host, "/api/oar/sessions?kind=coordinator&limit=1000");
    if (stale() || !Array.isArray(sessions)) return;
    const own = sessions.filter((s) => s.parentChiefThreadId === threadId);
    const newest = own[0];
    if (!newest || newest.id === coordinatorStream?.sessionId) return;
    const oldestMessage = Math.min(...messages().map((m) => new Date(m.createdAt ?? Date.now()).getTime()));
    const loaded: OarStreamRecord[][] = [];
    let latest = 0;
    let reads = 0;
    for (const session of own) {
      let page = await fetchOarRecords(host, session.id);
      if (stale()) return;
      if (session === newest) latest = newestSeq(page);
      let records = page.records;
      reads++;
      while (reads < COORDINATOR_HISTORY_READS && records[0] && records[0].globalSeq > 1 && records[0].at > oldestMessage) {
        page = await fetchOarRecords(host, session.id, undefined, records[0].globalSeq);
        if (stale()) return;
        if (page.records.length === 0) break;
        records = mergeRecords(page.records, records);
        reads++;
      }
      loaded.unshift(records);
      if (reads >= COORDINATOR_HISTORY_READS || (records[0] && records[0].at <= oldestMessage)) break;
    }
    coordinatorSessions.set(loaded);
    followCoordinatorSession(host, threadId, newest.id, latest);
  } catch {
    if (!stale()) showToast("读取主对话的步骤失败");
  }
}

async function loadChildren(host: HostConfig, parent: string, request: number, quiet = false) {
  try {
    const { sessions } = await cairnFetch<{ sessions: ChildSession[] }>(
      host,
      "/api/oar/sessions?kind=helper&limit=1000",
    );
    if (recordRequest !== request || currentTodo()?.oarSessionId !== parent || !Array.isArray(sessions))
      return;
    const children = childrenOf(parent, sessions);
    helperSessions.set(children);
    const view = helperView();
    const session = children.find((s) => s.id === view?.session.id);
    if (view && session && session.status !== view.session.status) helperView.set({ ...view, session });
  } catch {
    if (!quiet && recordRequest === request && currentTodo()?.oarSessionId === parent)
      showToast("读取助手列表失败");
  }
}

export const currentOarSession = signal<CairnOarSession | null>(null);
export const switchingSessionAccount = signal<string | null>(null);
export const oarRecords = signal<OarStreamRecord[]>([]);
export const oarLoading = signal(false);
export const oarError = signal<string | null>(null);
export const earlierLoading = signal(false);
export const handoffTargets = signal<OarHandoffTarget[]>([]);
export const handoffTargetsLoading = signal(false);
export const handoffTargetsError = signal<string | null>(null);
export const handoffBusyMachineId = signal<string | null>(null);
export const handoffError = signal<string | null>(null);
let handoffSessionId: string | null = null;
let handoffRequest = 0;

export function resetHandoffState() {
  handoffRequest += 1;
  handoffSessionId = null;
  batch(() => {
    handoffTargets.set([]);
    handoffTargetsLoading.set(false);
    handoffTargetsError.set(null);
    handoffBusyMachineId.set(null);
    handoffError.set(null);
  });
}

export async function loadHandoffTargets(sessionId: string, offlineMachineId?: string | null) {
  const host = hostConfig();
  if (!host || !sessionId) return;
  const request = ++handoffRequest;
  const switchedSession = handoffSessionId !== sessionId;
  handoffSessionId = sessionId;
  batch(() => {
    if (switchedSession) {
      handoffTargets.set([]);
      handoffError.set(null);
      handoffBusyMachineId.set(null);
    }
    handoffTargetsLoading.set(true);
    handoffTargetsError.set(null);
  });
  try {
    const raw = await fetchOarHandoffTargets(host, sessionId);
    if (request !== handoffRequest || handoffSessionId !== sessionId) return;
    handoffTargets.set(normalizeHandoffTargets(raw, offlineMachineId));
  } catch (err) {
    if (request !== handoffRequest || handoffSessionId !== sessionId) return;
    handoffTargetsError.set(
      `读取可用执行机失败：${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (request === handoffRequest) handoffTargetsLoading.set(false);
  }
}

export async function runMachineHandoff(
  sessionId: string,
  target: OarHandoffTarget,
): Promise<boolean> {
  const host = hostConfig();
  if (!host || !sessionId || handoffBusyMachineId() !== null) return false;
  handoffBusyMachineId.set(target.machineId);
  handoffError.set(null);
  try {
    await handoffOarSession(host, sessionId, { machineId: target.machineId });
    handoffBusyMachineId.set(null);
    showToast(`已换到 ${target.name} 继续`);
    await refreshBootstrapQuiet();
    if (currentTodo()?.oarSessionId === sessionId) {
      await loadWorkerRecords(host, sessionId);
    }
    return true;
  } catch (err) {
    const message = formatHandoffError(target.name, err);
    handoffBusyMachineId.set(null);
    handoffError.set(message);
    showToast(message);
    void loadHandoffTargets(sessionId, currentTodo()?.execution?.machineId);
    return false;
  }
}
export const hasEarlierRecords = () => (oarRecords()[0]?.globalSeq ?? 1) > 1;

export async function loadEarlierRecords() {
  const host = hostConfig();
  const id = workerSessionId;
  const first = oarRecords()[0]?.globalSeq ?? 1;
  if (!host || !id || first <= 1 || earlierLoading()) return;
  earlierLoading.set(true);
  try {
    const page = await fetchOarRecords(host, id, 200, first);
    if (workerSessionId === id && oarRecords()[0]?.globalSeq === first)
      oarRecords.update((prev) => mergeRecords(page.records, prev));
  } catch {
    showToast("读取更早的记录失败，请重试");
  } finally {
    earlierLoading.set(false);
  }
}

export const liveStreamText = signal("");
export const liveStreamThinking = signal(false);
export const streamConnected = signal(false);

export const sidebarOpen = signal(true);
export const sidebarWidth = signal(252);
export const foldedProjects = signal<Record<string, boolean>>({});
export const foldedGroups = signal<Record<string, boolean>>({});
export const sidebarGroupBy = signal<"project" | "status" | "group">("project");
export const searchOpen = signal<boolean | "tabs">(false);
export const createProjectOpen = signal(false);

export const rightOpen = signal(false);
export const rightExpanded = signal(false);
export const rightWidth = signal(380);
export const rightTabs = signal<RightPanelTab[]>([{ id: "tab-tasks", kind: "tasks", title: "任务" }]);
export const activeRightTabId = signal<string>("tab-tasks");

export function activeRightTabObj(): RightPanelTab | null {
  const list = rightTabs();
  const id = activeRightTabId();
  return list.find((t) => t.id === id) ?? list[0] ?? null;
}


export const pendingAttachments = signal<PendingAttachment[]>([]);
export const computerScreenSessions = signal<
  Record<
    string,
    {
      info: ComputerScreenResponse;
      wsUrl: string;
      title: string;
      leaseId: string | null;
      interactive: boolean;
    }
  >
>({});

export const quotedSnippet = signal<{ msgId: string; text: string } | null>(null);
export const selectionQuote = signal<{
  text: string;
  pageBounds?: { origin: { x: number; y: number }; size: { width: number; height: number } };
} | null>(null);

export const artifacts = signal<CairnArtifact[]>([]);
export const artifactStatus = signal<"loading" | "failed" | "ready">("ready");
let artifactRequest = 0;

export const memories = signal<CairnMemory[]>([]);
export const memoriesLoading = signal(false);
export const memoriesError = signal<string | null>(null);

export const computers = signal<ComputerRecord[]>([]);
export const computersFailed = signal(false);
export const computersLoading = signal(false);
export const activeComputerScreenUrl = signal<string | null>(null);

export const dailyUsage = signal<DailyUsageResponse | null>(null);
export const dailyUsageLoading = signal(false);
export const dailyUsageError = signal<string | null>(null);
export const conversationUsage = signal<ConversationUsageResponse | null>(null);
export const composioToolkits = signal<readonly RawComposioToolkit[] | null>(null);

export const selectedMachineId = signal<string | null>(null);
export const selectedModelLabel = signal<string>("自动路由");
interface ModelChoiceView {
  provider: string;
  modelId: string;
  label: string;
  thinkingLevel?: string | null;
}
export const selectedModelChoice = signal<ModelChoiceView | null>(null);
export const selectedThinkingLevel = signal<string | null>(null);
export const computerSubTab = signal<"screen" | "browser" | "terminal">("screen");

export const settingsOpen = signal(false);
export const settingsSection = signal<SettingsSectionId>("account");
export const settingsProjectId = signal<string>("");
export const settingsCache = signal<Record<string, { loading: boolean; data?: unknown; error?: string }>>(
  {},
);

export const onboardingOpen = signal(false);
export const onboardingStep = signal(0);

export const macPerms = signal<MacPermissionStatus>({
  checked: false,
  accessibility: false,
  screenRecording: false,
  cuaInstalled: false,
});
export const macPermsChecking = signal(false);

export const ollamaState = signal<OllamaProbeResult & { checking: boolean }>({
  checking: false,
  reachable: false,
  url: "http://127.0.0.1:11434",
  models: [],
});

export const connectedMcpIds = signal<Record<string, boolean>>({});
export const providerSaving = signal(false);

export const appearanceMode = signal<"system" | "light" | "dark">("system");

const APPEARANCE_KEY = "cairn.appearance";
const COLOR_SCHEME_KEY = "cairn.color-scheme";
export const colorSchemeId = signal<ColorSchemeId>("graphite");

export function applyAppearance(mode: "system" | "light" | "dark") {
  appearanceMode.set(mode);
  setColorScheme(mode);
  void Storage.setItem(APPEARANCE_KEY, mode).catch(() => {});
}

export function applyColorScheme(id: ColorSchemeId) {
  colorSchemeId.set(id);
  setTheme(colorSchemeTheme(id));
  void Storage.setItem(COLOR_SCHEME_KEY, id).catch(() => {});
}

export async function loadLook() {
  const [mode, scheme] = await Promise.all([
    Storage.getItem(APPEARANCE_KEY).catch(() => null),
    Storage.getItem(COLOR_SCHEME_KEY).catch(() => null),
  ]);
  if (mode === "light" || mode === "dark") {
    appearanceMode.set(mode);
    setColorScheme(mode);
  }
  const known = COLOR_SCHEMES.find((s) => s.id === scheme);
  if (known && known.id !== "graphite") {
    colorSchemeId.set(known.id);
    setTheme(colorSchemeTheme(known.id));
  }
}

export function animateLayout() {
  try {
    LayoutAnimation.configureNext({
      duration: 300,
      update: { type: "spring", springDamping: 0.96 },
      create: { type: "easeOut", property: "opacity", duration: 180 },
      delete: { type: "easeIn", property: "opacity", duration: 140 },
    });
  } catch {
    LayoutAnimation.easeInEaseOut();
  }
}

export function openNativeMenu(
  items: readonly (MenuItem | null | undefined | false)[],
  at?: { x: number; y: number },
) {
  if (!isAvailable) return;
  void Menu.popup(items, at);
}

export async function refreshMacPerms() {
  macPermsChecking.set(true);
  try {
    const status = await checkMacPermissions();
    macPerms.set(status);
  } finally {
    macPermsChecking.set(false);
  }
}

export async function detectOllama(url?: string) {
  const target = (url ?? ollamaState().url).trim() || "http://127.0.0.1:11434";
  ollamaState.update((prev) => ({ ...prev, checking: true, url: target, error: undefined }));
  const res = await probeOllama(target);
  ollamaState.set({ ...res, checking: false });
  return res;
}

export async function saveProviderFromOnboarding(input: CreateProviderInput): Promise<boolean> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) {
    showToast("请先连接 Cairn 服务端后再保存服务商");
    return false;
  }
  providerSaving.set(true);
  try {
    await createCairnProvider(host, teamId, input);
    void connectAndBootstrap();
    return true;
  } catch (err) {
    showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    return false;
  } finally {
    providerSaving.set(false);
  }
}

export async function testTeamProvider(providerId: string, label: string, model?: string) {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  try {
    const res = await testProvider(host, teamId, providerId, model);
    if (res?.ok === false || res?.status === "failed") {
      showToast(`${label} 测试失败：${res?.reason ?? res?.error ?? "未知错误"}`);
      return;
    }
    const latency = typeof res?.latencyMs === "number" ? `（${Math.round(res.latencyMs)} ms）` : "";
    showToast(`${label} 连接测试通过${latency}`);
  } catch (err) {
    showToast(`测试失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function testModelConnection(input: {
  providerKey: string;
  providerId?: string;
  subscriptionVendor?: string | null;
  modelId: string;
  label: string;
}): Promise<{ ok: boolean; text: string }> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return { ok: false, text: "未连接服务端" };
  try {
    const res = input.providerId
      ? await testProvider(host, teamId, input.providerId, input.modelId)
      : input.subscriptionVendor
        ? await testSubscriptionModel(host, teamId, input.subscriptionVendor, input.modelId)
        : null;
    if (!res) return { ok: false, text: "暂不支持测试" };
    if (res.ok === false || res.status === "failed") {
      const text = res.reason ?? res.error ?? "测试失败";
      showToast(`${input.label} 测试失败：${text}`);
      return { ok: false, text };
    }
    const ms = typeof res.latencyMs === "number" ? `${Math.round(res.latencyMs)} ms` : "可用";
    showToast(`${input.label} 测试通过（${ms}）`);
    return { ok: true, text: ms };
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    showToast(`${input.label} 测试失败：${text}`);
    return { ok: false, text };
  }
}

export const providerOrderOverride = signal<string[] | null>(null);

export async function reorderProviders(nextOrder: readonly string[]) {
  const prev = providerOrderOverride() ?? bootstrapData()?.providerOrder ?? bootstrapData()?.providers?.providerOrder ?? null;
  providerOrderOverride.set([...nextOrder]);
  const ok = await withHost("服务商排序未保存", async (host, teamId) => {
    await saveProviderOrder(host, teamId, nextOrder);
    bootstrapData.update((boot) =>
      boot
        ? {
            ...boot,
            providerOrder: [...nextOrder],
            providers: boot.providers ? { ...boot.providers, providerOrder: [...nextOrder] } : boot.providers,
          }
        : boot,
    );
  });
  if (!ok) providerOrderOverride.set(prev ? [...prev] : null);
}

const ONBOARD_KEY = "cairn.nsh.onboarding.done";
export async function loadOnboardingFlag() {
  try {
    const done = await Storage.getItem(ONBOARD_KEY);
    if (done === "1") onboardingOpen.set(false);
  } catch {
  }
}

export function openOnboarding() {
  batch(() => {
    settingsOpen.set(false);
    onboardingStep.set(0);
    onboardingOpen.set(true);
  });
  void refreshMacPerms();
  void detectOllama();
}

export function closeOnboarding(markDone = true) {
  onboardingOpen.set(false);
  if (markDone) {
    void Storage.setItem(ONBOARD_KEY, "1").catch(() => {});
  }
}

export function activeProjects(): CairnProject[] {
  const all = bootstrapData()?.projects ?? [];
  return all.filter((p) => !p.archivedAt);
}

export function activeTodos(): CairnTodo[] {
  const all = bootstrapData()?.todos ?? [];
  return all.filter((t) => !t.archivedAt);
}

export function todoSection(t: CairnTodo): string {
  const raw = (t.section ?? "").trim();
  if (raw) return raw;
  const p = (t.phase ?? "").toLowerCase();
  if (p.includes("wait") || p.includes("ask") || p.includes("need")) return "needs_input";
  if (p.includes("fail") || p.includes("error")) return "failed";
  if (p.includes("run") || p.includes("work") || p.includes("plan") || p.includes("build")) return "working";
  if (p.includes("done") || p.includes("complete") || p.includes("merged") || p.includes("landed")) return "resolved";
  return "up_next";
}

const SIDEBAR_TASK_SECTIONS = new Set(["needs_input", "working"]);

export function tasksBySection(): {
  id: string;
  label: string;
  tone: "waiting" | "error" | "running" | "done";
  items: CairnTodo[];
}[] {
  const defs: { id: string; label: string; tone: "waiting" | "error" | "running" | "done" }[] = [
    { id: "failed", label: "失败", tone: "error" },
    { id: "needs_input", label: "待你回答", tone: "waiting" },
    { id: "working", label: "进行中", tone: "running" },
    { id: "up_next", label: "待开始", tone: "done" },
    { id: "resolved", label: "已解决", tone: "done" },
  ];
  const buckets = new Map<string, CairnTodo[]>();
  for (const t of activeTodos()) {
    const sec = todoSection(t);
    const list = buckets.get(sec) ?? [];
    list.push(t);
    buckets.set(sec, list);
  }
  return defs.map((d) => ({ ...d, items: buckets.get(d.id) ?? [] })).filter((g) => g.items.length > 0);
}

export const DEFAULT_PROJECT_GROUP = "项目";
export const projectOrder = signal<readonly string[]>([]);

export async function loadProjectOrder() {
  try {
    const raw = await Storage.getItem(SIDEBAR_PROJECT_ORDER_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) projectOrder.set(parsed.filter((id): id is string => typeof id === "string" && id !== ""));
  } catch {
    projectOrder.set([]);
  }
}

function projectGroupName(project: CairnProject): string {
  const raw = (project.group ?? "").trim();
  return raw.length > 0 ? raw : DEFAULT_PROJECT_GROUP;
}

export function moveSidebarProject(projectId: string, target: { group: string; beforeId: string | null }) {
  const moving = activeProjects().find((p) => p.id === projectId);
  if (!moving || target.beforeId === projectId) return;
  const flat = groupedProjects().flatMap((g) => g.projects.map((p) => p.id)).filter((id) => id !== projectId);
  let at = target.beforeId === null ? -1 : flat.indexOf(target.beforeId);
  if (at < 0) {
    const group = groupedProjects().find((g) => g.name === target.group);
    const last = group?.projects.filter((p) => p.id !== projectId).at(-1);
    at = last ? flat.indexOf(last.id) + 1 : flat.length;
  }
  flat.splice(at, 0, projectId);
  const fromGroup = projectGroupName(moving);
  const nextGroup = target.group === DEFAULT_PROJECT_GROUP ? null : target.group;
  animateLayout();
  batch(() => {
    projectOrder.set(flat);
    if (fromGroup !== target.group) setProjectGroupLocally(projectId, nextGroup);
  });
  void Storage.setItem(SIDEBAR_PROJECT_ORDER_KEY, JSON.stringify(flat)).catch(() => {});
  const host = hostConfig();
  if (fromGroup === target.group || !host) return;
  patchProject(host, projectId, { group: nextGroup }).catch(() => {
    setProjectGroupLocally(projectId, fromGroup === DEFAULT_PROJECT_GROUP ? null : fromGroup);
    showToast("无法移动项目，请重试");
  });
}

function setProjectGroupLocally(projectId: string, group: string | null) {
  bootstrapData.update((data) =>
    data ? { ...data, projects: data.projects.map((p) => (p.id === projectId ? { ...p, group } : p)) } : data,
  );
}

export async function loadProjectBranches(projectId: string): Promise<ProjectBranchesResponse> {
  const host = hostConfig();
  if (!host) throw new Error("未连接到服务端");
  try {
    return await fetchProjectBranches(host, projectId);
  } catch (err) {
    throw new Error(errorText(err));
  }
}

export async function updateProjectBaseBranch(
  projectId: string,
  baseBranch: string | null,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const host = hostConfig();
  if (!host) return { ok: false, error: "未连接到服务端" };
  try {
    await patchProject(host, projectId, { baseBranch });
    bootstrapData.update((data) =>
      data
        ? {
            ...data,
            projects: data.projects.map((p) =>
              p.id === projectId ? { ...p, baseBranch } : p,
            ),
          }
        : data,
    );
    showToast(baseBranch ? `已将目标分支更新为 ${baseBranch}` : "已恢复使用默认分支");
    return { ok: true };
  } catch (err) {
    const message = errorText(err);
    showToast(`保存目标分支失败：${message}`);
    return { ok: false, error: message };
  }
}

export function openProjectSettings(projectId: string) {
  settingsProjectId.set(projectId);
  openSettings("projects");
}

export const projectBranches = signal<Record<string, CairnProjectBranchesResponse>>({});
const loadingProjectBranches = new Set<string>();

export async function loadProjectBranchNames(projectId: string) {
  const host = hostConfig();
  if (!host || loadingProjectBranches.has(projectId)) return;
  loadingProjectBranches.add(projectId);
  try {
    const res = await fetchProjectBranchNames(host, projectId);
    projectBranches.update((prev) => ({ ...prev, [projectId]: res }));
  } catch {
  } finally {
    loadingProjectBranches.delete(projectId);
  }
}

export async function updateProjectGitSettings(
  projectId: string,
  patch: PatchProjectInput,
): Promise<boolean> {
  const host = hostConfig();
  if (!host) return false;
  const previous = bootstrapData()?.projects.find((p) => p.id === projectId);
  bootstrapData.update((data) =>
    data
      ? {
          ...data,
          projects: data.projects.map((p) => (p.id === projectId ? { ...p, ...patch } : p)),
        }
      : data,
  );
  try {
    const updated = await patchProject(host, projectId, patch);
    if (updated && typeof updated === "object") {
      bootstrapData.update((data) =>
        data
          ? {
              ...data,
              projects: data.projects.map((p) =>
                p.id === projectId ? { ...p, ...(updated as Partial<CairnProject>) } : p,
              ),
            }
          : data,
      );
    }
    showToast("Git 设置已保存");
    return true;
  } catch {
    if (previous) {
      bootstrapData.update((data) =>
        data
          ? {
              ...data,
              projects: data.projects.map((p) => (p.id === projectId ? previous : p)),
            }
          : data,
      );
    }
    showToast("保存 Git 设置失败，请重试");
    return false;
  }
}

export function groupedProjects(): { name: string; projects: CairnProject[] }[] {
  const buckets = new Map<string, CairnProject[]>();
  for (const project of applySidebarProjectOrder(activeProjects(), projectOrder())) {
    const key = projectGroupName(project);
    const list = buckets.get(key) ?? [];
    list.push(project);
    buckets.set(key, list);
  }
  if (buckets.size === 0) return [{ name: DEFAULT_PROJECT_GROUP, projects: [] }];
  const entries = Array.from(buckets.entries()).map(([name, projects]) => ({ name, projects }));
  entries.sort((a, b) => {
    if (a.name === DEFAULT_PROJECT_GROUP) return -1;
    if (b.name === DEFAULT_PROJECT_GROUP) return 1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

export function todosForProject(projectId: string): CairnTodo[] {
  return activeTodos().filter((t) => t.projectId === projectId && SIDEBAR_TASK_SECTIONS.has(todoSection(t)));
}

export function catalogLabel(provider: string, id: string) {
  const src = bootstrapData()?.modelSources?.sources?.find(
    (s) => (s.provider || s.runtime) === provider && s.models?.some((m) => m.id === id && m.name),
  );
  return src?.models?.find((m) => m.id === id)?.name || id;
}

export async function toggleFavoriteModel(
  provider: string,
  modelId: string,
  thinkingLevel: string | null = null,
): Promise<boolean> {
  const host = hostConfig();
  const data = bootstrapData();
  const teamId = data?.teamId;
  if (!host || !teamId) {
    showToast("请先连接主机");
    return false;
  }
  const previous = data.topModels ?? null;
  const previousUpdatedAt = previous?.updatedAt ?? null;
  const nextModels = toggleFavoriteModelList(previous?.models, { provider, modelId, thinkingLevel });
  bootstrapData.update((cur) =>
    cur
      ? {
          ...cur,
          topModels: {
            models: nextModels,
            updatedAt: previousUpdatedAt,
          },
        }
      : cur,
  );
  try {
    const saved = await putTopModels(host, teamId, nextModels, previousUpdatedAt);
    if (host === hostConfig() && teamId === bootstrapData()?.teamId) {
      bootstrapData.update((cur) => (cur ? { ...cur, topModels: saved } : cur));
    }
    return true;
  } catch (err) {
    if (host === hostConfig() && teamId === bootstrapData()?.teamId) {
      bootstrapData.update((cur) => (cur ? { ...cur, topModels: previous } : cur));
    }
    const moved = String(err).includes("409");
    if (moved) await refreshBootstrapQuiet();
    showToast(moved ? "别处刚改过常用模型，已同步最新状态，请再点一次" : "常用模型没有保存，请检查连接后再试");
    return false;
  }
}

export async function resetProjectModelOverride(projectId: string): Promise<boolean> {
  const host = hostConfig();
  if (!host) {
    showToast("请先连接主机");
    return false;
  }
  try {
    await patchProject(host, projectId, { modelOverrides: { coordinator: null } });
    if (host === hostConfig()) {
      bootstrapData.update((cur) =>
        cur
          ? {
              ...cur,
              projects: (cur.projects ?? []).map((p) =>
                p.id === projectId
                  ? {
                      ...p,
                      modelOverrides: {
                        ...p.modelOverrides,
                        coordinator: null,
                      },
                    }
                  : p,
              ),
            }
          : cur,
      );
    }
    showToast("已重置为默认模型");
    return true;
  } catch {
    showToast("重置项目模型失败，请检查连接后再试");
    return false;
  }
}

export async function saveCoordinator(
  provider: string,
  modelId: string,
  thinkingLevel: string | null,
  expectedUpdatedAt?: number,
) {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) throw new Error("请先连接主机");
  const saved = await cairnFetch<NonNullable<CairnBootstrap["routingSettings"]>["rules"][number]>(
    host,
    `/api/teams/${encodeURIComponent(teamId)}/routing-rules/coordinator`,
    { method: "PATCH", body: { provider, modelId, thinkingLevel, expectedUpdatedAt } },
  );
  if (host !== hostConfig() || teamId !== bootstrapData()?.teamId) return;
  bootstrapData.update((data) =>
    data
      ? {
          ...data,
          routingSettings: {
            ...data.routingSettings,
            rules: [saved, ...(data.routingSettings?.rules ?? []).filter((r) => r.use !== "coordinator")],
            ruleIssues: (data.routingSettings?.ruleIssues ?? []).filter((issue) => issue.use !== "coordinator"),
          },
        }
      : data,
  );
}

function connectionSource(
  conn: { id: string; vendor?: string | null },
  providers: readonly { id?: string; providerId?: string }[],
): string {
  const separator = conn.id.indexOf(":");
  if (separator > 0) return conn.id.slice(0, separator);
  const provider = providers.find((p) => p.id === conn.id);
  return (provider?.providerId ?? conn.vendor ?? conn.id).trim();
}

export function modelCatalog(): ProviderModelGroup[] {
  const boot = bootstrapData();
  const groups: ProviderModelGroup[] = [];
  const groupMap = new Map<string, ProviderModelGroup>();
  const seenPerGroup = new Map<string, Set<string>>();

  const ensureGroup = (key: string, label: string, vendor: string, runnable?: boolean) => {
    let g = groupMap.get(key);
    if (!g) {
      g = { key, label, vendor, models: [], runnable };
      groupMap.set(key, g);
      seenPerGroup.set(key, new Set());
      groups.push(g);
    } else if (runnable === true) {
      g.runnable = true;
    }
    return g;
  };

  const pushModel = (groupKey: string, item: ModelCatalogItem, fromSource = false) => {
    const seen = seenPerGroup.get(groupKey);
    const g = groupMap.get(groupKey);
    if (!seen || !g) return;
    const dedupeKey = `${item.provider}:${item.modelId}`;
    if (!item.modelId) return;
    if (seen.has(dedupeKey)) {
      const idx = g.models.findIndex((m) => m.provider === item.provider && m.modelId === item.modelId);
      if (idx >= 0) {
        const cur = g.models[idx];
        const mergedThinking =
          cur.thinkingLevels && cur.thinkingLevels.length > 0
            ? cur.thinkingLevels
            : item.thinkingLevels;
        const mergedDefault = cur.thinkingDefault ?? item.thinkingDefault;
        if (cur.runnable === false && item.runnable === true && fromSource) {
          g.models[idx] = { ...item, thinkingLevels: mergedThinking, thinkingDefault: mergedDefault };
        } else if (mergedThinking !== cur.thinkingLevels || mergedDefault !== cur.thinkingDefault) {
          g.models[idx] = { ...cur, thinkingLevels: mergedThinking, thinkingDefault: mergedDefault };
        }
      }
      return;
    }
    seen.add(dedupeKey);
    g.models.push(item);
  };

  const tops = boot?.topModels?.models ?? [];
  if (tops.length > 0) {
    ensureGroup("favorites", "常用", "sparkles", true);
    for (const m of tops) {
      const modelId = m.modelId ?? m.id ?? m.name ?? "";
      const provider = m.provider ?? m.providerId ?? m.vendor ?? "auto";
      if (!modelId) continue;
      pushModel("favorites", {
        id: `fav:${provider}:${modelId}`,
        modelId,
        provider,
        label: m.label ?? m.name ?? catalogLabel(provider, modelId),
        runnable: true,
        source: "常用模型",
      });
    }
  }

  for (const src of boot?.modelSources?.sources ?? []) {
    const key = src.provider || src.runtime || "other";
    const label = src.providerLabel || providerName(key);
    const vendor = src.provider || src.runtime || label;
    ensureGroup(key, label, vendor, src.runnable);
    for (const m of src.models ?? []) {
      pushModel(
        key,
        {
          id: `${key}:${m.id}`,
          modelId: m.id,
          provider: src.provider || src.runtime || key,
          label: m.name || m.id,
          thinkingLevels: m.thinkingUnsettable ? [] : m.thinkingLevels,
          thinkingDefault: m.thinkingDefault,
          runnable: m.liveness === "dead" || m.updateRequired ? false : src.runnable,
          source: src.hostname,
        },
        true,
      );
    }
  }

  for (const prov of boot?.providers?.providers ?? []) {
    const key = prov.providerId || prov.id || prov.label || prov.name || "custom";
    const label = prov.label || prov.name || prov.providerId || "自定义服务商";
    ensureGroup(key, label, key, prov.enabled !== false);
    for (const m of prov.models ?? []) {
      pushModel(key, {
        id: `${key}:${m.id}`,
        modelId: m.id,
        provider: key,
        label: m.name || m.id,
        runnable: prov.enabled !== false,
        source: prov.baseUrl,
      });
    }
  }

  for (const conn of boot?.modelRouting?.connections ?? []) {
    const key = connectionSource(conn, boot?.providers?.providers ?? []);
    const labelMap: Record<string, string> = {
      antigravity: "Antigravity",
      anthropic: "Anthropic",
      claude: "Claude",
      openai: "OpenAI",
      codex: "Codex",
      google: "Google",
      deepseek: "DeepSeek",
      devin: "Devin",
    };
    const label = labelMap[key.toLowerCase()] ?? key;
    ensureGroup(key, label, key, conn.available);
    for (const mid of conn.models ?? []) {
      pushModel(key, {
        id: `${key}:${mid}`,
        modelId: mid,
        provider: key,
        label: mid,
        runnable: conn.available,
        source: conn.kind === "subscription" ? "订阅连接" : conn.kind,
      });
    }
  }

  if (groups.length === 0) {
    ensureGroup("auto", "自动路由", "sparkles", true);
    pushModel("auto", {
      id: "auto:default",
      modelId: "auto",
      provider: "auto",
      label: "自动路由",
      runnable: true,
    });
  }

  const savedOrder =
    providerOrderOverride() ??
    boot?.providerOrder ??
    boot?.providers?.providerOrder ??
    [];
  if (savedOrder.length > 0) {
    const rank = new Map(savedOrder.map((k, idx) => [k, idx]));
    groups.sort((a, b) => {
      if (a.key === "favorites") return -1;
      if (b.key === "favorites") return 1;
      const ra = rank.get(a.key) ?? Number.MAX_SAFE_INTEGER;
      const rb = rank.get(b.key) ?? Number.MAX_SAFE_INTEGER;
      return ra - rb;
    });
  }

  return groups;
}

function modelChoiceOf(data: CairnBootstrap, thread: CairnConversationModel | null | undefined): ModelChoiceView | null {
  const ref = thread?.choice ?? thread?.next ?? null;
  const top = data.topModels?.models?.[0];
  const provider = ref?.provider ?? top?.provider ?? "";
  const modelId = ref?.modelId ?? top?.modelId ?? top?.id ?? "";
  if (!provider || !modelId) return null;
  const known = modelCatalog()
    .flatMap((g) => g.models)
    .find((m) => m.provider === provider && m.modelId === modelId);
  const label = known?.label ?? (ref ? null : (top?.label ?? top?.name)) ?? catalogLabel(provider, modelId);
  const thinkingLevel = (ref ? thread?.choice?.thinkingLevel : top?.thinkingLevel) ?? null;
  return { provider, modelId, label, thinkingLevel };
}

export const coordinatorModelChoice = computed(() => {
  const data = bootstrapData();
  return data ? modelChoiceOf(data, data.coordinatorChief?.chief?.conversationModel) : null;
});

const viewFacts = signal<Record<string, { model: ModelChoiceView | null; context: CairnContextUsage | null }>>({});

export const conversationContext = computed(() => {
  const boot = bootstrapData();
  if (activeView().kind !== "coordinator") return viewFacts()[viewKeyOf(activeView())]?.context ?? null;
  return boot?.coordinatorChief?.chief?.context ?? boot?.chief?.context ?? null;
});

function showModelChoice(choice: ModelChoiceView | null) {
  batch(() => {
    selectedModelChoice.set(choice);
    selectedModelLabel.set(choice?.label ?? "");
    selectedThinkingLevel.set(choice?.thinkingLevel ?? null);
  });
}

async function loadConversationModel(host: HostConfig, v: ActiveView) {
  const data = bootstrapData();
  if (!data) return;
  if (v.kind === "coordinator") {
    showModelChoice(coordinatorModelChoice());
    return;
  }
  const key = viewKeyOf(v);
  const fallback = data.coordinatorChief?.chief?.conversationModel?.projectDefault ?? null;
  showModelChoice(viewFacts()[key]?.model ?? (fallback ? modelChoiceOf(data, { next: fallback }) : null));
  const session = v.kind === "worker" ? currentTodo()?.oarSessionId : null;
  const threadId = v.kind === "project" ? currentConversationId() : null;
  const pick = selectedModelChoice();
  try {
    const status = session
      ? { conversationModel: await fetchOarModel(host, session), context: null }
      : threadId
        ? await fetchThreadStatus(host, data.teamId, threadId)
        : null;
    if (!status) return;
    const model = modelChoiceOf(data, status.conversationModel);
    viewFacts.update((all) => ({ ...all, [key]: { model, context: status.context ?? null } }));
    if (sameView(activeView(), v) && selectedModelChoice() === pick) showModelChoice(model);
  } catch {
  }
}

export function currentModelMeta(): ModelCatalogItem | null {
  const sel = selectedModelChoice();
  if (!sel) return null;
  for (const g of modelCatalog()) {
    if (g.key === "favorites") continue;
    const hit = g.models.find((m) => m.provider === sel.provider && m.modelId === sel.modelId);
    if (hit) return hit;
  }
  return null;
}

export interface RecentModel {
  provider: string;
  modelId: string;
  label: string;
}

const RECENT_MODELS_KEY = "cairn.recent-models";
const RECENT_MODELS_MAX = 3;
export const recentModels = signal<RecentModel[]>([]);

export async function loadRecentModels() {
  try {
    const parsed: unknown = JSON.parse((await Storage.getItem(RECENT_MODELS_KEY)) ?? "[]");
    if (Array.isArray(parsed)) {
      recentModels.set(
        parsed.filter(
          (m): m is RecentModel =>
            typeof m?.provider === "string" && typeof m?.modelId === "string" && typeof m?.label === "string",
        ),
      );
    }
  } catch {
    recentModels.set([]);
  }
}

function rememberRecentModel(model: RecentModel) {
  const next = [
    model,
    ...recentModels().filter((m) => !(m.provider === model.provider && m.modelId === model.modelId)),
  ].slice(0, RECENT_MODELS_MAX);
  recentModels.set(next);
  void Storage.setItem(RECENT_MODELS_KEY, JSON.stringify(next)).catch(() => {});
}

export function pickableModelGroups(): ProviderModelGroup[] {
  return modelCatalog()
    .filter((g) => g.key !== "favorites" && g.runnable === true)
    .map((g) => ({ ...g, models: g.models.filter((m) => m.runnable !== false) }))
    .filter((g) => g.models.length > 0);
}

export interface ModelSwitchMark {
  id: string;
  viewKey: string;
  afterMessageId: string | null;
  label: string;
  provider: string;
  modelId: string;
}

export const modelSwitchMarks = signal<ModelSwitchMark[]>([]);

export function viewKeyOf(v: ActiveView): string {
  return v.kind === "worker" ? `w:${v.todoId}` : v.kind === "project" ? `p:${v.projectId}` : "coord";
}

function markModelSwitch(provider: string, modelId: string, label: string) {
  const list = messages();
  modelSwitchMarks.update((marks) => [
    ...marks,
    {
      id: `switch-${Date.now()}`,
      viewKey: viewKeyOf(activeView()),
      afterMessageId: list.at(-1)?.id ?? null,
      label,
      provider,
      modelId,
    },
  ]);
}

function rememberChoice(v: ActiveView, model: ModelChoiceView) {
  if (sameView(activeView(), v)) showModelChoice(model);
  if (v.kind === "coordinator") {
    const data = bootstrapData();
    if (!data?.coordinatorChief?.chief) return;
    const { provider, modelId, thinkingLevel } = model;
    const chief = data.coordinatorChief.chief;
    bootstrapData.set({
      ...data,
      coordinatorChief: {
        ...data.coordinatorChief,
        chief: {
          ...chief,
          conversationModel: { ...chief.conversationModel, choice: { provider, modelId, thinkingLevel }, next: { provider, modelId } },
        },
      },
    });
    return;
  }
  const key = viewKeyOf(v);
  viewFacts.update((all) => ({ ...all, [key]: { model, context: all[key]?.context ?? null } }));
}

export async function chooseConversationModel(
  provider: string,
  modelId: string,
  label: string,
  thinkingLevel?: string | null,
) {
  const level = thinkingLevel ?? null;
  const previous = selectedModelChoice();
  const modelChanged = !previous || previous.provider !== provider || previous.modelId !== modelId;
  if (modelChanged && provider !== "auto") rememberRecentModel({ provider, modelId, label });
  const chosen = { provider, modelId, label, thinkingLevel: level };
  showModelChoice(chosen);

  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const v = activeView();
  if (!host || !teamId || provider === "auto") {
    return;
  }
  try {
    if (v.kind === "worker") {
      const sid = currentTodo()?.oarSessionId;
      if (sid) {
        await setOarModel(host, sid, { provider, modelId, thinkingLevel: level });
        rememberChoice(v, chosen);
        if (modelChanged) markModelSwitch(provider, modelId, label);
        return;
      }
    }
    const threadId = currentConversationId();
    if (threadId && v.kind !== "worker") {
      await setThreadModel(host, teamId, threadId, { provider, modelId, thinkingLevel: level });
      rememberChoice(v, chosen);
      if (modelChanged) markModelSwitch(provider, modelId, label);
      return;
    }
  } catch (err) {
    if (sameView(activeView(), v)) showModelChoice(previous);
    showToast(`模型切换失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function chooseThinkingLevel(level: string | null) {
  const sel = selectedModelChoice();
  selectedThinkingLevel.set(level);
  if (!sel) return;
  await chooseConversationModel(sel.provider, sel.modelId, sel.label, level);
}

export function foldAllProjects(folded: boolean) {
  animateLayout();
  const next: Record<string, boolean> = {};
  for (const p of activeProjects()) next[p.id] = folded;
  foldedProjects.set(next);
}

export function toggleSidebar() {
  sidebarOpen.update((v) => !v);
}

export function currentTodo(): CairnTodo | null {
  const v = activeView();
  if (v.kind !== "worker") return null;
  return activeTodos().find((t) => t.id === v.todoId) ?? null;
}

export function currentProject(): CairnProject | null {
  const v = activeView();
  const pid = v.kind === "project" ? v.projectId : v.kind === "worker" ? v.projectId : null;
  if (!pid) return null;
  return activeProjects().find((p) => p.id === pid) ?? null;
}

export function currentMachine(): CairnMachine | null {
  const list = bootstrapData()?.machines ?? [];
  if (list.length === 0) return null;
  const id = selectedMachineId();
  return list.find((m) => m.id === id) ?? list.find((m) => m.online) ?? list[0] ?? null;
}

export function currentConversationId(): string | null {
  const boot = bootstrapData();
  if (!boot) return null;
  const v = activeView();
  if (v.kind === "coordinator") {
    return boot.coordinatorChief?.threadId ?? boot.chiefThreads?.[0]?.id ?? null;
  }
  if (v.kind === "project") {
    return boot.chiefThreads.find((t) => t.projectId === v.projectId)?.id ?? null;
  }
  const todo = activeTodos().find((t) => t.id === v.todoId);
  return todo?.latestBuildId ?? null;
}

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const body = /^HTTP \d+: (.*)$/s.exec(raw)?.[1];
  if (!body) return raw;
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    const text = parsed.error ?? parsed.message;
    return typeof text === "string" ? text : raw;
  } catch {
    return raw;
  }
}

export async function createNewProject(
  input: CreateProjectInput | string,
  icon?: string,
): Promise<boolean> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const req: CreateProjectInput = typeof input === "string" ? { name: input, icon } : input;
  const clean = req.name.trim();
  if (!host || !teamId || !clean) return false;
  try {
    const created = await createProject(host, teamId, { ...req, name: clean });
    if (created?.id && (req.icon || req.color || req.group || req.description)) {
      await patchProject(host, created.id, {
        ...(req.icon ? { icon: req.icon } : {}),
        ...(req.color ? { color: req.color } : {}),
        ...(req.group?.trim() ? { group: req.group.trim() } : {}),
        ...(req.description?.trim() ? { description: req.description.trim() } : {}),
      }).catch((err) => showToast(`项目已创建，但图标没有保存：${errorText(err)}`));
    }
    await refreshBootstrapQuiet();
    return true;
  } catch (err) {
    showToast(`创建项目失败：${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export async function browseProjectFolder(): Promise<string | null> {
  const host = hostConfig();
  if (!host) return null;
  try {
    return await pickLocalFolder(host);
  } catch (err) {
    showToast(`打开文件夹选择器失败：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export const SERVER_HOST_ID = "server";
const serverAccounts = signal<Record<string, MachineVendorAccounts> | null>(null);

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
    await Promise.all([loadServerAccounts(), refreshBootstrapQuiet()]);
    return;
  }
  await refreshBootstrapQuiet();
};

export async function switchMachineAccount(hostId: string, vendor: string, accountId: string, label?: string): Promise<boolean> {
  return withHost("账号切换失败", async (host, teamId) => {
    const { runningSessions } = await setActiveMachineAccount(host, teamId, hostId, vendor, accountId);
    const busy = (runningSessions ?? []).filter((s) => s.busy).length;
    if (busy > 0) showToast(`正在运行的 ${busy} 个任务做完当前这一步后，会换到 ${label ?? "新账号"}`);
    await refreshAccounts(hostId);
  });
}

export const shortcutsOpen = signal(false);

export async function removeMachine(machineId: string, name: string): Promise<boolean> {
  return withHost("移除执行机失败", async (host) => {
    await deleteMachine(host, machineId);
    bootstrapData.update((boot) =>
      boot ? { ...boot, machines: boot.machines.filter((m) => m.id !== machineId) } : boot,
    );
    showToast(`已移除 ${name}`);
    await refreshBootstrapQuiet();
  });
}

export async function checkMachineRuntimeUpdates(machineId?: string, runtime?: string): Promise<boolean> {
  return withHost("检查运行环境更新失败", async (host, teamId) => {
    await checkRuntimeUpdates(host, teamId, { machineId, runtime });
    showToast("已开始检查运行环境更新");
    await refreshBootstrapQuiet();
  });
}

export async function updateMachineRuntime(machineId: string, runtime: string): Promise<boolean> {
  return withHost(`更新 ${runtime} 失败`, async (host, teamId) => {
    await triggerRuntimeUpdate(host, teamId, runtime, machineId);
    showToast(`已向执行机发送 ${runtime} 更新指令`);
    await refreshBootstrapQuiet();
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
      showToast(`已向执行机发送 ${ok} 个运行环境的更新指令`);
    } else if (ok === 0) {
      throw new Error(`${fail} 个运行环境更新指令发送失败`);
    } else {
      showToast(`已发送 ${ok} 个更新指令，${fail} 个失败`);
    }
    await refreshBootstrapQuiet();
  });
}

export async function dropMachineAccount(hostId: string, vendor: string, accountId: string, label: string) {
  await withHost("移除账号失败", async (host, teamId) => {
    await deleteHostAccount(host, teamId, hostId, vendor, accountId);
    showToast(`已移除 ${label}`);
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
    showToast(`已重命名为 ${clean}`);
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
    const target = label?.trim() || accountId;
    showToast(res.restarted ? `已切换到 ${target}，正在原工作区继续任务` : `已切换到 ${target}`);
    void refreshBootstrapQuiet();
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
    await new Promise((resolve) => setTimeout(resolve, 1000));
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
    await new Promise((resolve) => setTimeout(resolve, 1000));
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

export async function runTodoAction(
  todoId: string,
  action: "archive" | "stop-and-done" | "delete" | "ship",
) {
  const host = hostConfig();
  if (!host) return;
  try {
    if (action === "archive") {
      await archiveTodo(host, todoId);
    } else if (action === "stop-and-done") {
      await stopAndDoneTodo(host, todoId);
    } else if (action === "delete") {
      await deleteTodo(host, todoId);
      const v = activeView();
      if (v.kind === "worker" && v.todoId === todoId) {
        selectView({ kind: "coordinator" });
      }
    } else if (action === "ship") {
      const todo = activeTodos().find((t) => t.id === todoId);
      if (!todo?.oarSessionId) {
        showToast("当前任务没有可交付的 OAR 会话");
        return;
      }
      await shipOarSession(host, todo.oarSessionId);
    }
    await refreshBootstrapQuiet();
  } catch (err) {
    showToast(`操作失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function stopActiveRun() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  const v = activeView();
  try {
    if (v.kind === "worker") {
      const sid = currentTodo()?.oarSessionId;
      if (sid) {
        await stopOarSession(host, sid);
        await loadCurrentMessages();
        return;
      }
    }
    const tid = currentConversationId();
    if (tid && v.kind !== "worker") {
      await stopChiefThread(host, teamId, tid);
      activeRun.set(null);
      liveStreamText.set("");
      liveStreamThinking.set(false);
      liveActivity.set("");
    }
  } catch (err) {
    showToast(`停止失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function retryActiveChief() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const tid = currentConversationId();
  if (!host || !teamId || !tid || activeView().kind === "worker") return;
  try {
    await retryChiefThread(host, teamId, tid);
  } catch (err) {
    showToast(`重试失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function settleQuestion(failure: string, send: (host: HostConfig, teamId: string, threadId: string) => Promise<unknown>) {
  const threadId = currentConversationId();
  if (!threadId) return;
  await withHost(failure, (host, teamId) => send(host, teamId, threadId));
  await loadCurrentMessages();
}

export function answerQuestion(requestId: string, answers: readonly QuestionAnswer[]) {
  return settleQuestion("提交失败", (host, teamId, threadId) => answerChiefQuestion(host, teamId, threadId, requestId, answers));
}

export function dismissQuestion(requestId: string) {
  return settleQuestion("没能跳过这个问题", (host, teamId, threadId) => cancelChiefQuestion(host, teamId, threadId, requestId));
}

export const RIGHT_TAB_LABELS: Record<RightTabId, string> = {
  tasks: "任务",
  outputs: "成果",
  computers: "电脑",
  terminal: "终端",
  memory: "记忆",
};

let rightTabSeq = 1;
function nextRightTabId(prefix: string): string {
  rightTabSeq += 1;
  return `tab-${prefix}-${rightTabSeq}`;
}

function hydrateRightTabData(tab: RightTabId) {
  if (tab === "memory" && memories().length === 0) {
    void loadMemories();
  }
  if (tab === "outputs") {
    void loadArtifactsForActiveView();
  }
  if (tab === "computers") {
    void loadComputers();
  }
}

export function activateRightTab(tabId: string) {
  const hit = rightTabs().find((t) => t.id === tabId);
  if (!hit) return;
  if (rightOpen()) animateLayout();
  batch(() => {
    rightOpen.set(true);
    activeRightTabId.set(tabId);
  });
  if (hit.kind !== "output-preview" && hit.kind !== "computer-live" && hit.kind !== "new-tab") {
    hydrateRightTabData(hit.kind);
  }
}

export function addRightTab(tab: RightTabId, machine?: { id: string; name: string }) {
  if (rightOpen()) animateLayout();
  const tabs = rightTabs();
  const chooser = tabs.find((t) => t.id === activeRightTabId() && t.kind === "new-tab");
  const existing = tabs.find((t) => t.kind === tab && t.machineId === machine?.id);
  if (existing && (tab !== "terminal" || machine)) {
    if (chooser) rightTabs.set(tabs.filter((t) => t.id !== chooser.id));
    activateRightTab(existing.id);
    return;
  }
  const locals = tabs.filter((t) => t.kind === "terminal" && !t.machineId).length;
  const title = machine ? machine.name : tab === "terminal" && locals > 0 ? `终端 ${locals + 1}` : RIGHT_TAB_LABELS[tab];
  const next: RightPanelTab = { id: nextRightTabId(tab), kind: tab, title, machineId: machine?.id };
  batch(() => {
    rightTabs.set(chooser ? tabs.map((t) => (t.id === chooser.id ? next : t)) : [...tabs, next]);
    activeRightTabId.set(next.id);
    rightOpen.set(true);
  });
  hydrateRightTabData(tab);
}

export function openNewTab() {
  const existing = rightTabs().find((t) => t.kind === "new-tab");
  if (existing) activateRightTab(existing.id);
  else insertRightTab({ id: nextRightTabId("new"), kind: "new-tab", title: "新标签页" });
}

export function moveRightTab(id: string, beforeId: string | null) {
  const tabs = rightTabs();
  const moving = tabs.find((t) => t.id === id);
  if (!moving || id === beforeId) return;
  const rest = tabs.filter((t) => t.id !== id);
  const at = beforeId ? rest.findIndex((t) => t.id === beforeId) : rest.length;
  if (at < 0) return;
  animateLayout();
  rightTabs.set([...rest.slice(0, at), moving, ...rest.slice(at)]);
}

export function setRightTab(tab: RightTabId) {
  addRightTab(tab);
}


function insertRightTab(tab: RightPanelTab, index = rightTabs().length) {
  if (rightOpen()) animateLayout();
  batch(() => {
    rightTabs.update((tabs) => [...tabs.slice(0, index), tab, ...tabs.slice(index)]);
    activeRightTabId.set(tab.id);
    rightOpen.set(true);
  });
}

export function switchRightTab(direction: -1 | 1) {
  const tabs = rightTabs();
  const active = tabs.findIndex((t) => t.id === activeRightTabId());
  if (tabs.length) activateRightTab(tabs[(active + direction + tabs.length) % tabs.length].id);
}

export function selectRightTabNumber(number: number) {
  const tabs = rightTabs();
  const tab = tabs[number === 9 ? tabs.length - 1 : number - 1];
  if (tab) activateRightTab(tab.id);
}

type ClosedTab = { index: number; kind: Exclude<RightPanelTab["kind"], "new-tab">; title: string; machineId?: string; artifact?: CairnArtifact };
const recentlyClosed: ClosedTab[] = [];

export function restoreRightTab() {
  const last = recentlyClosed.pop();
  if (!last) return;
  if (last.kind === "output-preview" && last.artifact) {
    void openArtifact(last.artifact, last.index);
    return;
  }
  const kind = last.kind === "computer-live" ? "computers" : last.kind === "output-preview" ? "outputs" : last.kind;
  const title = kind === last.kind ? last.title : RIGHT_TAB_LABELS[kind as RightTabId];
  insertRightTab({ id: nextRightTabId(kind), kind, title, machineId: last.machineId }, last.index);
  hydrateRightTabData(kind);
}

export function closeRightTab(tabId: string) {
  const list = rightTabs();
  const idx = list.findIndex((t) => t.id === tabId);
  if (idx < 0) return;
  const closing = list[idx];
  if (closing.kind !== "new-tab") {
    recentlyClosed.push({ index: idx, kind: closing.kind, title: closing.title, machineId: closing.machineId, artifact: closing.outputItem?.artifact });
  }
  if (recentlyClosed.length > 25) recentlyClosed.shift();
  const nextList = list.filter((t) => t.id !== tabId);
  if (nextList.length > 0) animateLayout();
  batch(() => {
    if (closing.kind === "computer-live" && closing.computerId) {
      const cid = closing.computerId;
      const cur = computerScreenSessions()[cid];
      if (cur?.leaseId) {
        const host = hostConfig();
        const teamId = bootstrapData()?.teamId;
        if (host && teamId) void releaseComputerControl(host, teamId, cid, cur.leaseId).catch(() => {});
      }
      computerScreenSessions.update((prev) => {
        const copy = { ...prev };
        delete copy[cid];
        return copy;
      });
    }
    if (nextList.length === 0) {
      rightTabs.set([]);
      activeRightTabId.set("");
      rightOpen.set(false);
      rightExpanded.set(false);
    } else {
      rightTabs.set(nextList);
      if (activeRightTabId() === tabId) {
        const neighbor = nextList[Math.min(idx, nextList.length - 1)];
        activeRightTabId.set(neighbor.id);
      }
    }
  });
}

export function toggleRightPanel() {
  if (!rightOpen() && !rightTabs().length) return addRightTab("tasks");
  batch(() => {
    const next = !rightOpen();
    rightOpen.set(next);
    if (!next) {
      activeComputerScreenUrl.set(null);
      rightExpanded.set(false);
    }
  });
}

export function toggleRightExpanded() {
  animateLayout();
  rightExpanded.update((x) => !x);
}

const pageTexts = new Map<string, Promise<string>>();

export function pageHtml(host: HostConfig, attachmentId: string): Promise<string> {
  const key = `${host.url}\n${attachmentId}`;
  const known = pageTexts.get(key);
  if (known) return known;
  const text = fetchAttachmentText(host, attachmentId);
  pageTexts.set(key, text);
  text.catch(() => pageTexts.delete(key));
  return text;
}

export const outputType = signal<OutputType | "all">("all");
export const outputs = computed(() => collectOutputs(artifacts(), replyTexts(messages(), oarRecords())));

export async function openArtifact(artifact: CairnArtifact, index?: number) {
  const host = hostConfig();
  const view = activeView();
  if (!host) return;
  try {
    const html = await pageHtml(host, artifact.attachmentId);
    if (hostConfig() !== host || activeView() !== view) return;
    openOutputPreview({
      artifact,
      id: artifact.id,
      title: artifact.fileName,
      subtitle: artifact.seq > 0 ? `${artifact.fileName} · 版本 ${artifact.seq}` : artifact.fileName,
      html,
    }, index);
  } catch {
    showToast("无法加载预览，请重试");
  }
}

type StoredFile = { attachmentId: string; label: string; ext: string };

const localFiles = new Map<string, Promise<string>>();

async function downloadAttachment(host: HostConfig, file: StoredFile): Promise<string> {
  const folder = `${homedir()}/Library/Caches/dev.cairn.nsh/files/${file.attachmentId.replace(/[^\w-]/g, "_")}`;
  const stem = file.label.replace(/\.[^.]*$/, "").replace(/[^\p{L}\p{N} ._-]/gu, "_").replace(/^\.+/, "").slice(0, 80) || "file";
  const path = `${folder}/${stem}.${file.ext}`;
  await mkdir(folder, { recursive: true });
  await writeFile(path, await fetchAttachmentBytes(host, file.attachmentId));
  return path;
}

export function localCopyOf(host: HostConfig, file: StoredFile): Promise<string> {
  const known = localFiles.get(file.attachmentId);
  if (known) return known;
  const copy = downloadAttachment(host, file);
  localFiles.set(file.attachmentId, copy);
  copy.catch(() => localFiles.delete(file.attachmentId));
  return copy;
}

export async function openInDefaultApp(item: Attachment) {
  const host = hostConfig();
  if (!host) return;
  const ext = item.kind === "file" ? item.ext : (item.mime.split("/")[1] ?? "png").replace("jpeg", "jpg").replace("svg+xml", "svg");
  try {
    spawn("/bin/zsh", ["-c", 'exec /usr/bin/open -- "$1"', "open", await localCopyOf(host, { attachmentId: item.attachmentId, label: item.label, ext })]);
  } catch {
    showToast("无法打开文件，请重试");
  }
}

export async function openReplyFile(file: { attachmentId: string; label: string; ext: string }) {
  const artifact = { id: file.attachmentId, attachmentId: file.attachmentId, fileName: file.label, seq: 0 };
  if (isPageFile(file.ext)) {
    await openArtifact(artifact);
    return;
  }
  const host = hostConfig();
  if (!host) return;
  try {
    if (isTextFile(file.ext)) {
      const html = textPreviewHtml(await fetchAttachmentText(host, file.attachmentId));
      openOutputPreview({ artifact, id: artifact.id, title: file.label, subtitle: file.label, html });
      return;
    }
    spawn("/usr/bin/qlmanage", ["-p", await localCopyOf(host, file)]);
  } catch {
    showToast("无法打开文件，请重试");
  }
}

export const mediaViewer = signal<{ items: readonly Attachment[]; index: number } | null>(null);

export async function openAttachment(item: Attachment, among: readonly Attachment[] = [item]) {
  if (item.kind === "file" && !opensInViewer(item)) return openReplyFile(item);
  const items = among.filter(opensInViewer);
  mediaViewer.set({ items, index: Math.max(0, items.findIndex((i) => i.attachmentId === item.attachmentId)) });
}

function openOutputPreview(item: OutputPreviewItem, index?: number) {
  const existing = rightTabs().find((t) => t.kind === "output-preview" && t.outputItem?.id === item.id);
  if (existing) {
    batch(() => {
      activeRightTabId.set(existing.id);
      rightOpen.set(true);
    });
    return;
  }
  insertRightTab({ id: nextRightTabId("out"), kind: "output-preview", title: item.title, outputItem: item }, index);
}

export function openDiagram(source: string, html: string) {
  const id = `diagram:${source}`;
  openOutputPreview({ artifact: { id, attachmentId: "", fileName: "图表", seq: 0 }, id, title: "图表", subtitle: "图表", html });
}

export function toggleProjectFold(projectId: string) {
  animateLayout();
  foldedProjects.update((prev) => ({ ...prev, [projectId]: !prev[projectId] }));
}

export function toggleGroupFold(groupName: string) {
  animateLayout();
  foldedGroups.update((prev) => ({ ...prev, [groupName]: !prev[groupName] }));
}

let activeStream: { close: () => void; teamId: string; url: string } | null = null;
let streamConnectionId: string | null = null;
let streamRevision = 0;
let teamRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let notifListenerBound = false;
let pendingDeepLink: { route: DeepLinkRoute; onFocus?: () => void } | null = null;

function setWorkspaceData(data: ReturnType<typeof bootstrapData>) {
  const prior = bootstrapData();
  if (!data || (prior && (prior.teamId !== data.teamId || prior.user?.id !== data.user?.id))) {
    recentlyClosed.length = 0;
  }
  bootstrapData.set(data);
  if (!data) selfMachineId.set(null);
  else if (data.teamId && prior?.teamId !== data.teamId) void refreshSelfMachineId(data.teamId);
  const session = activeView().kind === "worker" ? currentTodo()?.oarSessionId : null;
  if (session && session !== workerSessionId) {
    closeHelper();
    void loadCurrentMessages();
  }
  if (data && pendingDeepLink) {
    const queued = pendingDeepLink;
    pendingDeepLink = null;
    void applyDeepLinkRoute(queued.route, queued.onFocus);
  }
}

export const selfMachineId = signal<string | null>(null);
export const trayPopoverOpen = signal(false);
export const trayPopoverAnchor = signal<{
  origin: { x: number; y: number };
  size: { width: number; height: number };
} | null>(null);
export const togglingMachineDispatch = signal(false);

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

async function refreshSelfMachineId(teamId: string) {
  const host = hostConfig();
  if (!host) return;
  try {
    const id = await fetchSelfMachineId(host, teamId);
    if (bootstrapData()?.teamId === teamId) selfMachineId.set(id);
  } catch {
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
    showToast("切换接单状态失败");
  } finally {
    togglingMachineDispatch.set(false);
  }
}

export async function refreshBootstrapQuiet() {
  const host = hostConfig();
  if (!host) return;
  try {
    const data = await fetchBootstrap(host);
    setWorkspaceData(data);
  } catch {
  }
}

function syncFollowedConversation() {
  const host = hostConfig();
  const convId = currentConversationId();
  if (!host || !streamConnectionId) return;
  streamRevision += 1;
  void followStreamConversations(host, streamConnectionId, convId ? [convId] : [], streamRevision);
}

function scheduleBootstrapRefresh() {
  if (teamRefreshTimer) clearTimeout(teamRefreshTimer);
  teamRefreshTimer = setTimeout(() => {
    void refreshBootstrapQuiet();
  }, 1500);
}

const NOTIFICATIONS_KEY = "cairn.notifications.v1";
export const backgroundNotifications = signal(true);
export const notificationPermission = signal<"default" | "granted" | "denied" | "unavailable">("default");

export async function loadNotificationPrefs() {
  const stored = await Storage.getItem(NOTIFICATIONS_KEY).catch(() => null);
  backgroundNotifications.set(stored !== "off");
  await refreshNotificationPermission();
}

export async function refreshNotificationPermission() {
  if (!isAvailable) return;
  notificationPermission.set(await Notifications.permission().catch(() => "unavailable" as const));
}

export async function setBackgroundNotifications(on: boolean) {
  backgroundNotifications.set(on);
  void Storage.setItem(NOTIFICATIONS_KEY, on ? "on" : "off").catch(() => {});
  if (on && notificationPermission() === "default") {
    notificationPermission.set(await Notifications.requestPermission().catch(() => "unavailable" as const));
  }
}

export async function openNotificationSettings() {
  await openMacPermissionPane("notifications");
}

function isWatching(target: { kind: "thread" | "todo"; id: string }): boolean {
  if (!Window.get("main")?.state()?.focused) return false;
  const view = activeView();
  return target.kind === "todo" ? view.kind === "worker" && view.todoId === target.id : currentConversationId() === target.id;
}

function openNotification(id: string) {
  Window.get("main")?.focus();
  const target = notificationTarget(id);
  if (!target) return;
  if (target.kind === "todo") {
    if (activeTodos().some((t) => t.id === target.id)) selectView({ kind: "worker", todoId: target.id });
    return;
  }
  const projectId = bootstrapData()?.chiefThreads.find((t) => t.id === target.id)?.projectId;
  selectView(projectId ? { kind: "project", projectId } : { kind: "coordinator" });
}

function focusForDeepLink(onFocus?: () => void) {
  if (onFocus) {
    onFocus();
    return;
  }
  Window.get("main")?.focus();
}

async function refreshAuthTarget(authKind: DeepLinkAuthKind) {
  if (authKind === "github-connection") {
    githubCode.set(null);
    await Promise.all([refreshBootstrapQuiet(), loadSettingsSection("apps")]);
    return;
  }
  if (authKind === "mcp-connector") {
    await Promise.all([refreshBootstrapQuiet(), loadSettingsSection("apps")]);
    return;
  }
  await Promise.all([refreshBootstrapQuiet(), loadServerAccounts()]);
}

async function applyDeepLinkRoute(route: DeepLinkRoute, onFocus?: () => void): Promise<void> {
  focusForDeepLink(onFocus);
  if (route.kind === "todo") {
    let todo = activeTodos().find((t) => t.id === route.todoId);
    if (!todo) {
      await refreshBootstrapQuiet();
      todo = activeTodos().find((t) => t.id === route.todoId);
    }
    if (todo) {
      selectView({ kind: "worker", todoId: todo.id, projectId: todo.projectId ?? null });
      return;
    }
    showToast("Task not found");
    return;
  }
  if (route.kind === "chief") {
    let thread = route.chiefId
      ? bootstrapData()?.chiefThreads.find((t) => t.id === route.chiefId)
      : undefined;
    if (route.chiefId && !thread) {
      await refreshBootstrapQuiet();
      thread = bootstrapData()?.chiefThreads.find((t) => t.id === route.chiefId);
    }
    const projectId = thread?.projectId ?? null;
    selectView(projectId ? { kind: "project", projectId } : { kind: "coordinator" });
    return;
  }
  if (route.kind === "machine-authorize") {
    batch(() => {
      dismissedEnrollmentIds.update((prev) => {
        if (!prev[route.enrollId]) return prev;
        const next = { ...prev };
        delete next[route.enrollId];
        return next;
      });
      prioritizedEnrollmentId.set(route.enrollId);
    });
    await refreshPendingMachineEnrollments();
    if (!pendingMachineEnrollments().some((entry) => entry.enrollId === route.enrollId)) {
      prioritizedEnrollmentId.set(null);
      showToast("Enrollment request not found or expired");
    }
    return;
  }
  await applyAuthOutcomeRoute(route);
}

async function applyAuthOutcomeRoute(
  route: Extract<DeepLinkRoute, { kind: "auth-done" | "auth-error" }>,
): Promise<void> {
  if (route.kind === "auth-done") {
    await refreshAuthTarget(route.authKind);
    showToast(formatAuthDoneMessage(route.authKind));
    return;
  }
  await refreshBootstrapQuiet();
  showToast(route.message);
}

export async function handleDeepLink(rawUrl: string, onFocus?: () => void): Promise<boolean> {
  const parsed = parseDeepLink(rawUrl);
  if (!parsed.ok) return false;
  if (!bootstrapData()) {
    pendingDeepLink = { route: parsed.route, onFocus };
    focusForDeepLink(onFocus);
    return true;
  }
  await applyDeepLinkRoute(parsed.route, onFocus);
  return true;
}

function showNotification(record: NotificationRecordLike | undefined) {
  const banner = notificationBanner(record);
  if (!isAvailable || !banner || !backgroundNotifications()) return;
  if (isWatching(notificationTarget(banner.id)!)) return;
  void Notifications.show(banner).catch(() => refreshNotificationPermission());
}

function bindNativeNotifications() {
  if (!isAvailable || notifListenerBound) return;
  notifListenerBound = true;
  Notifications.on("press", (press) => openNotification(press.id));
  if (backgroundNotifications() && notificationPermission() === "default") void setBackgroundNotifications(true);
}

export function stopLiveStream() {
  if (teamRefreshTimer) {
    clearTimeout(teamRefreshTimer);
    teamRefreshTimer = null;
  }
  if (activeStream) {
    activeStream.close();
    activeStream = null;
  }
  streamConnectionId = null;
  streamConnected.set(false);
}

function ensureLiveStream(host: HostConfig, teamId: string) {
  if (!isAvailable) return;
  bindNativeNotifications();
  if (activeStream && activeStream.teamId === teamId && activeStream.url === host.url) {
    syncFollowedConversation();
    return;
  }
  stopLiveStream();
  const handle = connectTeamStream(host, teamId, {
    onStatus: (connected) => streamConnected.set(connected),
    onHello: (connId) => {
      streamConnectionId = connId;
      syncFollowedConversation();
      if (activeView().kind === "worker" && oarError()) void loadCurrentMessages();
    },
    onConversationEvent: (conversationId, ev) => {
      if (conversationId !== currentConversationId()) return;
      const type = ev.type;
      if (type === "activity") {
        const activity = ev.activity as { resetLive?: boolean } | undefined;
        if (activity?.resetLive) {
          liveStreamText.set("");
          liveStreamThinking.set(false);
        }
        if (!liveActivity()) void loadCoordinatorRecords(host, conversationId);
        liveActivity.set(activityLabel(activity, traceLocale()));
      } else if (type === "text_delta" && typeof ev.text === "string") {
        liveActivity.set("");
        liveStreamThinking.set(false);
        liveStreamText.update((prev) => prev + ev.text);
      } else if (type === "thinking_delta" && typeof ev.text === "string") {
        liveStreamThinking.set(true);
      } else if (type === "message" && ev.message && typeof ev.message === "object") {
        const incoming = ev.message as CairnMessage;
        const incomingText = extractMessageText(incoming.content);
        messages.update((prev) => {
          const withoutDup = prev.filter((m) => {
            if (m.id === incoming.id) return false;
            if (
              incoming.role === "user" &&
              m.id.startsWith("local-") &&
              extractMessageText(m.content) === incomingText
            ) {
              return false;
            }
            return true;
          });
          return [...withoutDup, incoming];
        });
        if (incoming.role === "assistant" && incomingText.trim().length > 0) {
          liveActivity.set("");
          liveStreamThinking.set(false);
          liveStreamText.set("");
        }
      } else if (type === "step") {
        const step = ev.step as { status?: string } | undefined;
        if (step?.status === "done" || step?.status === "failed" || step?.status === "stopped") {
          activeRun.set(null);
          liveStreamText.set("");
          liveStreamThinking.set(false);
          liveActivity.set("");
          void loadCurrentMessages();
          scheduleBootstrapRefresh();
        }
      }
    },
    onNotification: (ev) => {
      showNotification(ev.notification as NotificationRecordLike | undefined);
      scheduleBootstrapRefresh();
    },
    onTeamEvent: (event) => {
      if (event.type === "session.updated") scheduleChildrenRefresh(host);
      if (event.type === "machine_enrollments") void refreshPendingMachineEnrollments(host, teamId);
      const oauthOutcome = parseOAuthCallbackEvent(event);
      if (oauthOutcome) {
        void applyAuthOutcomeRoute(oauthOutcome);
        return;
      }
      scheduleBootstrapRefresh();
    },
  });
  activeStream = { ...handle, teamId, url: host.url };
}

function sameView(a: ActiveView, b: ActiveView): boolean {
  if (a.kind === "coordinator" || b.kind === "coordinator") return a.kind === b.kind;
  if (a.kind === "project" || b.kind === "project") {
    return a.kind === b.kind && a.projectId === b.projectId;
  }
  return a.todoId === b.todoId;
}

const viewBackStack = signal<ActiveView[]>([]);
const viewForwardStack = signal<ActiveView[]>([]);
export const canGoBack = () => viewBackStack().length > 0;
export const canGoForward = () => viewForwardStack().length > 0;

export function goBack() {
  const back = viewBackStack();
  const target = back.at(-1);
  if (!target) return;
  batch(() => {
    viewBackStack.set(back.slice(0, -1));
    viewForwardStack.update((f) => [...f, activeView()]);
  });
  showView(target);
}

export function goForward() {
  const forward = viewForwardStack();
  const target = forward.at(-1);
  if (!target) return;
  batch(() => {
    viewForwardStack.set(forward.slice(0, -1));
    viewBackStack.update((b) => [...b, activeView()]);
  });
  showView(target);
}

export function selectView(view: ActiveView) {
  if (sameView(activeView(), view)) return;
  batch(() => {
    viewBackStack.update((b) => [...b.slice(-49), activeView()]);
    viewForwardStack.set([]);
  });
  showView(view);
}

const ZOOM_KEY = "cairn.zoom";
export const ZOOM_STEPS = [0.8, 0.9, 1, 1.1, 1.2, 1.35, 1.5] as const;
export const appZoom = signal(1);

function applyZoom(scale: number) {
  appZoom.set(scale);
  void Storage.setItem(ZOOM_KEY, String(scale)).catch(() => {});
}

export function stepZoom(direction: 1 | -1) {
  const steps = ZOOM_STEPS as readonly number[];
  const at = steps.indexOf(appZoom());
  const next = steps[Math.min(steps.length - 1, Math.max(0, (at < 0 ? 2 : at) + direction))];
  if (next !== undefined && next !== appZoom()) applyZoom(next);
}

export function resetZoom() {
  if (appZoom() !== 1) applyZoom(1);
}

export async function loadZoom() {
  try {
    const stored = Number(await Storage.getItem(ZOOM_KEY));
    if ((ZOOM_STEPS as readonly number[]).includes(stored) && stored !== 1) {
      appZoom.set(stored);
    }
  } catch {
    appZoom.set(1);
  }
}

function showView(view: ActiveView) {
  batch(() => {
    activeView.set(view);
    recordRequest++;
    outputType.set("all");
    workerSessionId = null;
    closeWorkerStream();
    closeCoordinatorStream();
    closeHelper();
    helperSessions.set([]);
    nativeAgents.set([]);
    artifactRequest++;
    artifacts.set([]);
    artifactStatus.set("ready");
    messagesError.set(null);
    oarError.set(null);
    oarRecords.set([]);
    liveStreamText.set("");
    liveStreamThinking.set(false);
    liveActivity.set("");
    activeRun.set(null);
    selectionQuote.set(null);
  });
  syncFollowedConversation();
  void loadCurrentMessages();
  if (rightTabs().some((t) => t.kind === "outputs" || t.kind === "output-preview")) {
    void loadArtifactsForActiveView();
  }
}

export function openSettings(section?: SettingsSectionId) {
  const normalized: SettingsSectionId | undefined = section === "account" ? "usage" : section;
  batch(() => {
    if (normalized) settingsSection.set(normalized);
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
    void refreshBootstrapQuiet();
  } else if (sec === "apps" || sec === "secrets" || sec === "remote" || sec === "im") {
    void loadSettingsSection(sec);
  }
}

const SAVED_HOST_KEY = "cairn.host.v1";

async function loadSavedHost(): Promise<HostConfig | null> {
  try {
    const raw = await Storage.getItem(SAVED_HOST_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<HostConfig>;
    if (!parsed.url || !parsed.token) return null;
    return {
      id: parsed.id ?? parsed.url,
      name: parsed.name ?? parsed.url,
      url: parsed.url.replace(/\/+$/, ""),
      token: parsed.token,
      source: parsed.source ?? "paired",
      deviceId: parsed.deviceId,
      environmentId: parsed.environmentId,
    };
  } catch {
    return null;
  }
}

export async function pairAndConnect(
  serverUrl: string,
  code: string,
  deviceName?: string,
): Promise<boolean> {
  pairingBusy.set(true);
  connectionError.set(null);
  try {
    const cfg = await pairWithCode(serverUrl, code, deviceName);
    await Storage.setItem(SAVED_HOST_KEY, JSON.stringify(cfg)).catch(() => {});
    needsPairing.set(false);
    await connectAndBootstrap({ url: cfg.url, token: cfg.token, cfg });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    connectionError.set(msg);
    showToast(msg);
    return false;
  } finally {
    pairingBusy.set(false);
  }
}

export const pendingMachineEnrollments = signal<PendingMachineEnrollment[]>([]);
const dismissedEnrollmentIds = signal<Record<string, true>>({});
const prioritizedEnrollmentId = signal<string | null>(null);
export const enrollmentActionBusy = signal(false);
export const enrollmentError = signal<string | null>(null);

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
    showToast("Executor machine authorized");
    void refreshBootstrapQuiet();
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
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
    showToast("Executor machine request denied");
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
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

export async function signInAndConnect(
  serverUrl: string,
  password: string,
  deviceName?: string,
): Promise<boolean> {
  pairingBusy.set(true);
  connectionError.set(null);
  try {
    const cfg = await signInWithPassword(serverUrl, password, deviceName);
    await Storage.setItem(SAVED_HOST_KEY, JSON.stringify(cfg)).catch(() => {});
    needsPairing.set(false);
    await connectAndBootstrap({ url: cfg.url, token: cfg.token, cfg });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    connectionError.set(msg);
    showToast(msg);
    return false;
  } finally {
    pairingBusy.set(false);
  }
}

export async function signOutHost() {
  const activeHost = hostConfig();
  stopLiveStream();
  if (activeHost?.token) {
    await signOutDevice(activeHost).catch(() => {});
  }
  await Storage.removeItem(SAVED_HOST_KEY).catch(() => {});
  closeWorkerStream();
  closeCoordinatorStream();
  closeHelper();
  batch(() => {
    hostConfig.set(null);
    serverAccounts.set(null);
    settingsCache.set({});
    setWorkspaceData(null);
    messages.set([]);
    oarRecords.set([]);
    pendingAttachments.set([]);
    pendingMachineEnrollments.set([]);
    dismissedEnrollmentIds.set({});
    enrollmentError.set(null);
    computerScreenSessions.set({});
    connectionState.set("idle");
    connectionError.set(null);
    needsPairing.set(true);
    settingsOpen.set(false);
  });
}

export function getAppVersionInfo() {
  try {
    return shellInfo();
  } catch {
    return { version: "0.1.0", build: 1, nshVersion: "0.10.0", packages: false };
  }
}

const appUpdateState = signal<AppUpdateState>(IDLE_APP_UPDATE);
const appUpdate = createAppUpdateController(
  {
    check: () => checkForUpdate(),
    download: (onProgress, signal) => downloadUpdate(onProgress, { signal }),
    installAndRestart: () => installAndRestart(),
    installOnQuit: () => installOnQuit(),
  },
  (next) => appUpdateState.set(next),
);

export const appUpdatePhase = () => appUpdateState().phase;
export const appUpdateVersion = () => appUpdateState().version;
export const appUpdateNotes = () => appUpdateState().notes;
export const appUpdateProgress = () => appUpdateState().progress;
export const appUpdateError = () => appUpdateState().error;
export const appUpdateQuitArmed = () => appUpdateState().quitArmed;

export async function checkAppUpdate(manual = false) {
  await appUpdate.check();
  if (!manual) return;
  const state = appUpdateState();
  if (state.phase === "failed") showToast("检查更新失败：" + state.error);
  else if (state.phase === "idle") showToast("已是最新版本");
}

export const relaunchIntoUpdate = () => appUpdate.relaunch();
export const armUpdateOnQuit = () => appUpdate.armQuit();
export const cancelAppUpdateDownload = () => appUpdate.cancel();

const APP_UPDATE_FIRST_CHECK_MS = 5000;
const APP_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
let appUpdateTimer: ReturnType<typeof setInterval> | null = null;

export function startAppUpdateChecks() {
  if (appUpdateTimer) return;
  setTimeout(() => void checkAppUpdate(false), APP_UPDATE_FIRST_CHECK_MS);
  appUpdateTimer = setInterval(() => void checkAppUpdate(false), APP_UPDATE_CHECK_INTERVAL_MS);
}

export async function connectAndBootstrap(manual?: { url: string; token: string; cfg?: HostConfig }) {
  connectionState.set("loading");
  connectionError.set(null);
  try {
    let cfg: HostConfig | null = null;
    if (manual?.cfg) {
      cfg = manual.cfg;
    } else if (manual && manual.url.trim() && manual.token.trim()) {
      cfg = {
        id: "manual",
        name: manual.url.trim(),
        url: manual.url.trim().replace(/\/+$/, ""),
        token: manual.token.trim(),
        source: "manual",
      };
      await Storage.setItem(SAVED_HOST_KEY, JSON.stringify(cfg)).catch(() => {});
    } else {
      cfg = (await loadSavedHost()) ?? (await loadLocalHostConfig());
    }
    if (!cfg) {
      batch(() => {
        connectionState.set("idle");
        needsPairing.set(true);
      });
      return;
    }
    needsPairing.set(false);
    if (hostConfig()?.url !== cfg.url) {
      serverAccounts.set(null);
      settingsCache.set({});
    }
    hostConfig.set(cfg);
    const host = cfg;
    if (!bootstrapData()) {
      const cached = await readCachedBootstrap(host.url);
      if (cached && !bootstrapData()) {
        setWorkspaceData(cached);
        void loadCurrentMessages();
      }
    }
    const data = await fetchBootstrap(host);
    writeCachedBootstrap(host.url, data);
    batch(() => {
      setWorkspaceData(data);
      connectionState.set("connected");
      if (!selectedMachineId()) {
        const firstOnline = data.machines.find((m) => m.online) ?? data.machines[0];
        if (firstOnline) selectedMachineId.set(firstOnline.id);
      }
      if (Object.keys(foldedProjects()).length === 0) {
        const initial: Record<string, boolean> = {};
        data.projects.forEach((p, idx) => {
          if (idx > 0) initial[p.id] = true;
        });
        foldedProjects.set(initial);
      }
    });
    await loadCurrentMessages();
    ensureLiveStream(cfg, data.teamId);
    void refreshPendingMachineEnrollments(cfg, data.teamId);
  } catch (err) {
    connectionState.set("error");
    connectionError.set(err instanceof Error ? err.message : String(err));
  }
}

export async function loadCurrentMessages() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const v = activeView();
  if (!host) return;
  void loadConversationModel(host, v);

  if (v.kind === "worker") {
    const todo = activeTodos().find((t) => t.id === v.todoId);
    if (todo?.oarSessionId) {
      messages.set([]);
      messagesLoading.set(false);
      await loadWorkerRecords(host, todo.oarSessionId);
      return;
    }
    oarRecords.set([]);
    oarLoading.set(false);
  } else {
    oarRecords.set([]);
  }

  let convId = currentConversationId();
  if (!convId && v.kind === "project" && teamId) {
    try {
      const ch = await ensureProjectChannel(host, teamId, v.projectId);
      convId = ch.threadId ?? ch.id ?? null;
      await refreshBootstrapQuiet();
    } catch {
    }
  }

  if (!convId) {
    messages.set([]);
    activeRun.set(null);
    messagesLoading.set(false);
    return;
  }
  const cached = await readCachedMessages(convId);
  if (!sameView(activeView(), v)) return;
  if (cached) messages.set(cached);
  messagesLoading.set(!cached);
  messagesError.set(null);
  try {
    const res = await fetchMessages(host, convId, 40);
    if (!sameView(activeView(), v)) return;
    messages.set(res.messages);
    activeRun.set(res.activeRun ?? null);
    if (v.kind !== "worker") void loadCoordinatorRecords(host, convId);
    void writeCachedMessages(convId, res.messages);
  } catch (err) {
    if (!cached) messages.set([]);
    activeRun.set(null);
    messagesError.set(err instanceof Error ? err.message : String(err));
  } finally {
    messagesLoading.set(false);
  }
}

export function removePendingAttachment(id: string) {
  pendingAttachments.update((prev) => prev.filter((a) => a.id !== id));
}

async function uploadPickedFile(file: File) {
  const host = hostConfig();
  if (!host) {
    showToast("请先连接 Cairn 服务端");
    return;
  }
  const localId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  pendingAttachments.update((prev) => [
    ...prev,
    {
      id: localId,
      fileName: file.name,
      mimeType: file.type || "application/octet-stream",
      sizeBytes: file.size,
      uploading: true,
    },
  ]);
  try {
    const uploaded = await uploadAttachment(host, file, "message");
    pendingAttachments.update((prev) =>
      prev.map((a) =>
        a.id === localId
          ? {
              ...a,
              uploading: false,
              token: uploaded.token,
              key: uploaded.key,
              attachmentId: uploaded.attachmentId,
            }
          : a,
      ),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    pendingAttachments.update((prev) =>
      prev.map((a) => (a.id === localId ? { ...a, uploading: false, error: msg } : a)),
    );
    showToast(`附件上传失败：${msg}`);
  }
}

export async function uploadPastedFiles(paste: { files: readonly { name: string; mime: string; data: Uint8Array }[] }) {
  for (const file of paste.files) await uploadPickedFile(new File([file.data], file.name, { type: file.mime }));
}

export async function pickAndUploadFiles() {
  try {
    const picked = await Picker.pickFiles({ multiple: true, maxSize: 32 * 1024 * 1024 });
    for (const item of picked) {
      if (item.status === "tooLarge" || !item.file) {
        showToast(`${item.name} 超过 32MB 上限`);
        continue;
      }
      await uploadPickedFile(item.file);
    }
  } catch (err) {
    showToast(`选择文件失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function pickAndUploadImages() {
  try {
    const picked = await Picker.pickImages({ multiple: true, maxDimension: 2560 });
    for (const item of picked) {
      await uploadPickedFile(item.file);
    }
  } catch (err) {
    showToast(`选择图片失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

export const retryingTurn = signal(false);

export async function retryLastTurn() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const threadId = currentConversationId();
  if (!host || !teamId || !threadId || retryingTurn()) return;
  retryingTurn.set(true);
  try {
    await retryFailedTurns(host, teamId, threadId);
    await loadCurrentMessages();
  } catch (err) {
    showToast(`重试失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    retryingTurn.set(false);
  }
}

export async function submitMessage(raw: string): Promise<boolean> {
  const readyAtts = pendingAttachments().filter((a) => !a.uploading && !a.error && a.token);
  const attTokens = readyAtts.map((a) => a.token!).join("\n");
  const trimmed = raw.trim();
  const content = trimmed && attTokens ? `${trimmed}\n\n${attTokens}` : trimmed || attTokens;
  if (!content) return false;
  if (pendingAttachments().some((a) => a.uploading)) {
    showToast("请等待附件上传完成");
    return false;
  }
  const host = hostConfig();
  if (!host) return false;

  const v = activeView();
  sendingMessage.set(true);
  try {
    if (v.kind === "worker") {
      const todo = activeTodos().find((t) => t.id === v.todoId);
      if (todo?.oarSessionId) {
        const cid = newClientMessageId();
        const sessionId = todo.oarSessionId;
        pendingInputs.update((prev) => [...prev, { sessionId, id: cid, text: content }]);
        try {
          await sendOarInput(host, sessionId, content, cid);
        } catch (err) {
          pendingInputs.update((prev) => prev.filter((p) => p.id !== cid));
          throw err;
        }
        pendingAttachments.set([]);
        return true;
      }
      await sendTodoMessage(host, v.todoId, content);
      pendingAttachments.set([]);
      setTimeout(() => void loadCurrentMessages(), 1200);
      return true;
    }

    const convId = currentConversationId();
    if (!convId) {
      showToast("这个项目还没有可用的对话，请稍后再试");
      return false;
    }
    const clientMessageId = newClientMessageId();
    const localId = `local-${clientMessageId}`;
    messages.update((prev) => [...prev, { id: localId, role: "user", content, createdAt: Date.now() }]);
    try {
      await sendConversationMessage(host, convId, {
        content,
        clientMessageId,
        projectId: v.kind === "project" ? v.projectId : null,
      });
    } catch (err) {
      messages.update((prev) => prev.filter((m) => m.id !== localId));
      throw err;
    }
    pendingAttachments.set([]);
    if (!streamConnected()) {
      setTimeout(() => void loadCurrentMessages(), 900);
    }
    return true;
  } catch (err) {
    showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`);
    return false;
  } finally {
    sendingMessage.set(false);
  }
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
    memoriesError.set(err instanceof Error ? err.message : String(err));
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
    showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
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
    showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export async function loadComputers() {
  const host = hostConfig();
  if (!host) return;
  computersFailed.set(false);
  computersLoading.set(true);
  try {
    computers.set(await fetchComputers(host));
  } catch {
    computersFailed.set(true);
    computers.set([]);
  } finally {
    computersLoading.set(false);
  }
}

export const openingScreenId = signal<string | null>(null);

export async function launchComputerScreen(computerId: string, title?: string) {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId || openingScreenId()) return;
  const open = rightTabs().find((t) => t.kind === "computer-live" && t.computerId === computerId);
  if (open && computerScreenSessions()[computerId]) return activateRightTab(open.id);
  openingScreenId.set(computerId);
  try {
    const info = await openComputerScreen(host, teamId, computerId, "view");
    const clean = host.url.replace(/\/+$/, "");
    const wsBase = clean.replace(/^http/i, "ws");
    const wsUrl = info.path.startsWith("ws")
      ? info.path
      : `${wsBase}${info.path.startsWith("/") ? "" : "/"}${info.path}`;
    const label = title || computers().find((c) => c.id === computerId)?.machine?.name || "远程画面";
    const existing = rightTabs().find((t) => t.kind === "computer-live" && t.computerId === computerId);
    const tabId = existing?.id ?? nextRightTabId("comp");
    batch(() => {
      computerScreenSessions.update((prev) => ({
        ...prev,
        [computerId]: { info, wsUrl, title: label, leaseId: null, interactive: false },
      }));
      if (!existing) {
        rightTabs.update((prev) => [
          ...prev,
          { id: tabId, kind: "computer-live", title: label, computerId },
        ]);
      }
      activeRightTabId.set(tabId);
      rightOpen.set(true);
    });
  } catch (err) {
    showToast(`打不开画面：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    openingScreenId.set(null);
  }
}

export async function toggleComputerControl(computerId: string) {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const cur = computerScreenSessions()[computerId];
  if (!host || !teamId || !cur) return;
  try {
    if (cur.interactive && cur.leaseId) {
      await releaseComputerControl(host, teamId, computerId, cur.leaseId);
      const info = await openComputerScreen(host, teamId, computerId, "view");
      const wsBase = host.url.replace(/\/+$/, "").replace(/^http/i, "ws");
      const wsUrl = info.path.startsWith("ws") ? info.path : `${wsBase}${info.path}`;
      computerScreenSessions.update((prev) => ({
        ...prev,
        [computerId]: { ...cur, info, wsUrl, leaseId: null, interactive: false },
      }));
    } else {
      const lease = await acquireComputerControl(host, teamId, computerId);
      const info = await openComputerScreen(host, teamId, computerId, "control", lease.leaseId);
      const wsBase = host.url.replace(/\/+$/, "").replace(/^http/i, "ws");
      const wsUrl = info.path.startsWith("ws") ? info.path : `${wsBase}${info.path}`;
      computerScreenSessions.update((prev) => ({
        ...prev,
        [computerId]: { ...cur, info, wsUrl, leaseId: lease.leaseId, interactive: true },
      }));
    }
  } catch (err) {
    showToast(`控制切换失败：${err instanceof Error ? err.message : String(err)}`);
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
    dailyUsageError.set(err instanceof Error ? err.message : String(err));
  } finally {
    dailyUsageLoading.set(false);
  }
}

export async function loadArtifactsForActiveView() {
  const host = hostConfig();
  const view = activeView();
  const request = ++artifactRequest;
  const id = view.kind === "worker" ? view.todoId : currentConversationId();
  if (!host || !id) {
    artifacts.set([]);
    artifactStatus.set("ready");
    return;
  }
  artifactStatus.set("loading");
  try {
    const pages = await fetchDesignPages(host, view.kind === "worker" ? "todos" : "threads", id);
    if (request !== artifactRequest || hostConfig() !== host) return;
    artifacts.set(pages);
    artifactStatus.set("ready");
  } catch {
    if (request === artifactRequest) artifactStatus.set("failed");
  }
}

export async function loadSettingsSection(section: "apps" | "secrets" | "remote" | "im") {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  settingsCache.update((prev) => ({ ...prev, [section]: { loading: true, data: prev[section]?.data } }));
  if (section === "apps" && !composioToolkits()) {
    void fetchComposioToolkits(host).then((list) => {
      if (list && list.length > 0) {
        composioToolkits.set(list as readonly RawComposioToolkit[]);
      }
    });
  }
  try {
    const data = await fetchSettingsSectionData(host, teamId, section);
    settingsCache.update((prev) => ({ ...prev, [section]: { loading: false, data } }));
  } catch (err) {
    settingsCache.update((prev) => ({
      ...prev,
      [section]: { loading: false, data: prev[section]?.data, error: err instanceof Error ? err.message : String(err) },
    }));
  }
}

export const settingsQuery = signal("");
export const appsCategory = signal<DirectoryFilterCategory>("all");

export const schedules = signal<CairnSchedule[]>([]);
export const schedulesStatus = signal<"idle" | "loading" | "ready" | "error">("idle");
export const schedulesError = signal("");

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

async function withHost(failure: string, work: (host: HostConfig, teamId: string) => Promise<unknown>): Promise<boolean> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return false;
  try {
    await work(host, teamId);
    return true;
  } catch (err) {
    showToast(`${failure}：${errorText(err)}`);
    return false;
  }
}

export interface AutomationDraft {
  id?: string;
  todoId?: string | null;
  projectId: string | null;
  prompt: string;
  cron?: string;
  at?: number;
}

export async function saveAutomation(draft: AutomationDraft): Promise<boolean> {
  const saved = await withHost("保存自动化失败", async (host, teamId) => {
    const base = {
      ...(draft.at === undefined ? { kind: "cron" as const, cron: draft.cron } : { kind: "once" as const, at: draft.at }),
      projectId: draft.projectId,
      tz: new Intl.DateTimeFormat().resolvedOptions().timeZone,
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

export const coordinatorDraft = signal<string | null>(null);

export function startCoordinatorDraft(text: string) {
  settingsOpen.set(false);
  selectView({ kind: "coordinator" });
  coordinatorDraft.set(text);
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

export const connectingAppId = signal("");
export const composioKeyFor = signal<ConnectAppInput | null>(null);
export const githubCode = signal<{ code: string; url: string } | null>(null);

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
    await loadSettingsSection("apps");
  });
  connectingAppId.set("");
}

async function waitForGithub(host: HostConfig, teamId: string, attemptId: string) {
  while (githubCode()) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    if (!githubCode()) return;
    const { status } = await pollGithubDevice(host, teamId, attemptId);
    if (status === "pending") continue;
    githubCode.set(null);
    if (status !== "complete") throw new Error("GitHub 没有完成授权");
    await loadSettingsSection("apps");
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
  if (await withHost("移除失败", (host, teamId) => deleteConnector(host, teamId, connectorId))) await loadSettingsSection("apps");
}

export async function toggleSkill(skillId: string, enabled: boolean) {
  if (await withHost("保存失败", (host, teamId) => setSkillEnabled(host, teamId, skillId, enabled))) await refreshBootstrapQuiet();
}

export async function removeSkill(skillId: string) {
  if (await withHost("移除失败", (host, teamId) => deleteSkill(host, teamId, skillId))) await refreshBootstrapQuiet();
}

export async function addSkill(source: { url: string } | { localPath: string }): Promise<boolean> {
  const added = await withHost("导入失败", (host, teamId) => importSkill(host, teamId, source));
  if (added) await refreshBootstrapQuiet();
  return added;
}

export async function readSkill(skillId: string): Promise<string | null> {
  let text: string | null = null;
  await withHost("读取失败", async (host, teamId) => {
    text = await fetchSkillText(host, teamId, skillId);
  });
  return text;
}

export const secretFormOpen = signal(false);
export const secretBeingChanged = signal<{ id: string; name: string } | null>(null);
export const pairingCode = signal<{ code: string; expiresAt: number } | null>(null);
export const slackFormOpen = signal(false);
export const wechatLogin = signal<{ loginId: string; qr: string; expired: boolean } | null>(null);
export const globalInstructions = signal<{ text: string; conflicts: number } | null>(null);

export async function addSecret(input: SecretInput): Promise<boolean> {
  const saved = await withHost("保存密钥失败", (host, teamId) => createSecret(host, teamId, input));
  if (saved) await loadSettingsSection("secrets");
  return saved;
}

export function changeSecretValue(id: string, value: string): Promise<boolean> {
  return withHost("保存密钥失败", (host, teamId) => updateSecretValue(host, teamId, id, value));
}

export async function removeSecret(id: string) {
  if (await withHost("删除密钥失败", (host, teamId) => deleteSecret(host, teamId, id))) await loadSettingsSection("secrets");
}

export async function createPairingCode() {
  await withHost("生成配对码失败", async (host) => pairingCode.set(await issuePairingCode(host)));
}

export async function removeDevice(ids: readonly string[]) {
  await withHost("移除设备失败", (host) => Promise.all(ids.map((id) => revokeDevice(host, id))));
  await loadSettingsSection("remote");
}

export async function addSlack(input: { appToken: string; botToken: string }): Promise<boolean> {
  const saved = await withHost("连接 Slack 失败", (host, teamId) => connectSlack(host, teamId, input));
  if (saved) await loadSettingsSection("im");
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
    await new Promise((resolve) => setTimeout(resolve, 2000));
    if (wechatLogin()?.loginId !== loginId) return;
    const { status } = await pollWechatLogin(host, teamId, loginId);
    if (status === "pending" || wechatLogin()?.loginId !== loginId) continue;
    if (status === "expired") {
      wechatLogin.update((prev) => (prev ? { ...prev, expired: true } : prev));
      return;
    }
    wechatLogin.set(null);
    await loadSettingsSection("im");
  }
}

export async function removeIm(id: string) {
  if (await withHost("断开失败", (host, teamId) => deleteImConnection(host, teamId, id))) await loadSettingsSection("im");
}

export async function retryIm(id: string) {
  if (await withHost("重新连接失败", (host, teamId) => reconnectIm(host, teamId, id))) await loadSettingsSection("im");
}

export async function answerImRequest(id: string, decision: "approve" | "reject") {
  if (await withHost("处理请求失败", (host, teamId) => decideImRequest(host, teamId, id, decision))) await loadSettingsSection("im");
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
