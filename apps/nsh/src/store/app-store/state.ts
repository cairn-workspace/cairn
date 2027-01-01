import { getLocale } from "../../i18n";
import { resolveTraceLocale } from "../../lib/trace-text";
import { t } from "../../i18n";
import type { SettledQuestion } from "../../lib/pending-question";
import { showToast } from "../../lib/toast";
import type { HostContent, MoveHostOptions } from "../../api/auth-and-machines";
import type { MigrationSummary } from "../../features/settings/cloud-migration-form";
import type { ViewerSocket } from "../../lib/computer-viewer-html";
import type { ChildSession } from "../../lib/work-trace";
import type { ColorSchemeId } from "../../lib/color-schemes";
import { linkedSignal, signal, Storage } from "nsh";
import { createWidgetHeights } from "../../lib/widget-heights";
import { type TodoDetail, withTodoDetail } from "../../lib/todo-detail";
import { isPhone } from "../../lib/phone";
import { popupMenu } from "../../lib/popup-menu";
import type { MacPermissionStatus } from "../../api/cairn-client";
import type { CairnArchivedSkill } from "../../api/types";
import type { SignInWay } from "../../lib/sign-in";
import type { PendingMachineEnrollment, MachineVendorAccounts, CairnSchedule, ConnectAppInput, ActiveView, CairnArtifact, CairnBootstrap, CairnMachine, CairnMemory, CairnMessage, CairnOarSession, CairnProject, CairnTodo, ComputerRecord, ComputerScreenResponse, ConversationUsageResponse, DailyUsageResponse, HoldingUpdatesState, HostConfig, SavedHostEntry, OarHandoffTarget, OarStreamRecord, PendingAttachment, RightPanelTab, SettingsSectionId } from "../../api/types";
import type { DirectoryFilterCategory, RawComposioToolkit } from "../../lib/mcp-directory";
import type { ActiveAccountSwitchEntry } from "../../lib/account-switch-notice";

export const hostConfig = signal<HostConfig | null>(null);

export const selectedHost = signal<SavedHostEntry | null>(null);

export const savedHosts = signal<SavedHostEntry[]>([]);

export const switchingHostId = signal<string | null>(null);

export const hostSwitchError = signal<string | null>(null);

export const connectionState = signal<"idle" | "loading" | "connected" | "error">("idle");

export const connectionError = signal<string | null>(null);

export const needsPairing = signal(false);
export const loginExpired = signal(false);
export const reconnecting = signal(false);

export const pairingBusy = signal(false);
export const occupiedServer = signal<{
  to: HostConfig;
  content: Partial<HostContent>;
  release: () => Promise<void>;
  options?: MoveHostOptions;
} | null>(null);
export const lastMigrationSummary = signal<MigrationSummary | null>(null);

export const bootstrapData = signal<CairnBootstrap | null>(null);

export const todoDetails = signal<Record<string, TodoDetail>>({});

export const activeView = signal<ActiveView>({ kind: "coordinator" });

export const messages = signal<CairnMessage[]>([]);

export const messagesLoading = signal(false);

export const messagesError = signal<string | null>(null);
export const messagesKept = signal(false);

export const sendingMessage = signal(false);

export const activeRun = signal<unknown>(null);

export const holdingUpdates = signal<HoldingUpdatesState | null>(null);
export const flushingHoldingUpdates = signal(false);

export const traceLocale = () => resolveTraceLocale(getLocale());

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

export const currentOarSession = signal<CairnOarSession | null>(null);

export const switchingSessionAccount = signal<string | null>(null);

export const activeAccountSwitches = signal<readonly ActiveAccountSwitchEntry[]>([]);

export const oarRecords = signal<OarStreamRecord[]>([]);

export const oarLoading = signal(false);

export const oarError = signal<string | null>(null);

export const earlierLoading = signal(false);

export const earlierError = signal<string | null>(null);

export const handoffTargets = signal<OarHandoffTarget[]>([]);

export const handoffTargetsLoading = signal(false);

export const handoffTargetsError = signal<string | null>(null);

export const handoffBusyMachineId = signal<string | null>(null);

export const handoffError = signal<string | null>(null);

export const liveStreamText = signal("");

export const liveStreamThinking = signal(false);

export const streamConnected = signal(false);

export const sidebarOpen = signal(!isPhone);
export const phoneDrawerOpen = signal(false);

export const sidebarWidth = signal(264);

export const sidebarLaidWidth = linkedSignal(() => sidebarWidth());

export const foldedProjects = signal<Record<string, boolean>>({});

export const foldedCoordinator = signal(false);

export const foldedGroups = signal<Record<string, boolean>>({});

export const sidebarGroupBy = signal<"project" | "status" | "group">("project");

export const searchOpen = signal<false | "all" | "tasks" | "tabs">(false);

export const createProjectOpen = signal(false);
export const sessionsSheetOpen = signal(false);
export const modelNeededOpen = signal(false);

export const rightOpen = signal(false);

export const rightExpanded = signal(false);

export const rightWidth = signal(336);

export const rightTabs = signal<RightPanelTab[]>([{ id: "tab-tasks", kind: "tasks", title: "" }]);

export const activeRightTabId = signal<string>("tab-tasks");

export const visitedRightTabIds = signal<ReadonlySet<string>>(new Set());

export const MAIN_ATTACHMENT_SCOPE = "main";

export function taskAttachmentScope(todoId: string): string {
  return `todo:${todoId}`;
}

export function sideChatAttachmentScope(scope: string): string {
  return `side-chat:${scope}`;
}

export const pendingAttachmentsByScope = signal<Record<string, PendingAttachment[]>>({});

export function pendingAttachmentsFor(scope = MAIN_ATTACHMENT_SCOPE): PendingAttachment[] {
  return pendingAttachmentsByScope()[scope] ?? [];
}

export function setPendingAttachmentsFor(scope: string, next: PendingAttachment[]): void {
  pendingAttachmentsByScope.update((prev) => {
    if (next.length === 0) {
      if (!(scope in prev)) return prev;
      const copy = { ...prev };
      delete copy[scope];
      return copy;
    }
    return { ...prev, [scope]: next };
  });
}

export function updatePendingAttachmentsFor(
  scope: string,
  updater: (prev: PendingAttachment[]) => PendingAttachment[],
): void {
  setPendingAttachmentsFor(scope, updater(pendingAttachmentsFor(scope)));
}

export function clearAllPendingAttachments(): void {
  pendingAttachmentsByScope.set({});
}

export const pendingAttachments = Object.assign(
  () => pendingAttachmentsFor(MAIN_ATTACHMENT_SCOPE),
  {
    set: (next: PendingAttachment[]) => setPendingAttachmentsFor(MAIN_ATTACHMENT_SCOPE, next),
    update: (updater: (prev: PendingAttachment[]) => PendingAttachment[]) =>
      updatePendingAttachmentsFor(MAIN_ATTACHMENT_SCOPE, updater),
  },
);

export const computerScreenSessions = signal<
  Record<
    string,
    {
      info: ComputerScreenResponse;
      wsUrl: string;
      leaseId: string | null;
      acts: ViewerSocket | null;
    }
  >
>({});

export const quotedSnippet = signal<{ msgId: string; text: string } | null>(null);

export const selectionQuote = signal<{
  source: string;
  text: string;
  pageBounds?: { origin: { x: number; y: number }; size: { width: number; height: number } };
} | null>(null);

export const artifacts = signal<CairnArtifact[]>([]);

export const artifactStatus = signal<"loading" | "failed" | "ready">("ready");

export const memories = signal<CairnMemory[]>([]);

export const memoriesLoading = signal(false);

export const memoriesError = signal<string | null>(null);

export const computers = signal<ComputerRecord[]>([]);

export const computersFailed = signal(false);

export const computersLoading = signal(false);


export const dailyUsage = signal<DailyUsageResponse | null>(null);

export const dailyUsageLoading = signal(false);

export const dailyUsageError = signal<string | null>(null);

export const conversationUsage = signal<ConversationUsageResponse | null>(null);

export const composioToolkits = signal<readonly RawComposioToolkit[] | null>(null);

export const selectedMachineId = signal<string | null>(null);

export const selectedBrowserMachineId = signal<string | null>(null);

export const selectedModelLabel = signal<string>("");

export interface ModelChoiceView {
  provider: string;
  modelId: string;
  label: string;
  thinkingLevel?: string | null;
  serviceTier?: string | null;
}

export const selectedModelChoice = signal<ModelChoiceView | null>(null);

export const selectedThinkingLevel = signal<string | null>(null);

export const computerSubTab = signal<"screen" | "browser" | "terminal">("screen");

export const settingsOpen = signal(false);

export const settingsRequest = signal<{ section?: SettingsSectionId } | null>(null);

export const viewRequest = signal<{ view: ActiveView } | null>(null);

export const settingsSection = signal<SettingsSectionId>("general");

export const pendingAddProvider = signal(false);

export const settingsProjectId = signal<string>("");

export const settingsMachineId = signal<string>("");

export const settingsSkillId = signal<string>("");
export const settingsAutomationId = signal<string | null>(null);

export const settingsCache = signal<Record<string, { loading: boolean; data?: unknown; error?: string }>>(
  {},
);

export const onboardingOpen = signal(false);
export const onboardingDue = signal<boolean | null>(null);

export const onboardingStep = signal(0);

export const macPerms = signal<MacPermissionStatus>({
  checked: false,
  accessibility: false,
  screenRecording: false,
  cuaInstalled: false,
});


export const connectedMcpIds = signal<Record<string, boolean>>({});

export const providerSaving = signal(false);

export const appearanceMode = signal<"system" | "light" | "dark">("system");

export const colorSchemeId = signal<ColorSchemeId>("graphite");


export const openNativeMenu = popupMenu;

export const providerOrderOverride = signal<string[] | null>(null);

export function activeProjects(): CairnProject[] {
  const all = bootstrapData()?.projects ?? [];
  return all.filter((p) => !p.archivedAt);
}

export function allTodos(): CairnTodo[] {
  const boot = bootstrapData();
  const details = todoDetails();
  const seen = new Set<string>();
  const merged: CairnTodo[] = [];
  for (const todo of boot?.todos ?? []) {
    if (seen.has(todo.id)) continue;
    seen.add(todo.id);
    merged.push(withTodoDetail(todo, details[todo.id]));
  }
  for (const todo of boot?.archivedTodos ?? []) {
    if (seen.has(todo.id)) continue;
    seen.add(todo.id);
    merged.push(withTodoDetail(todo, details[todo.id]));
  }
  return merged;
}

export function activeTodos(): CairnTodo[] {
  return allTodos().filter((t) => !t.archivedAt);
}

export function viewKeyOf(v: ActiveView): string {
  return v.kind === "worker" ? `w:${v.todoId}` : v.kind === "project" ? `p:${v.projectId}` : "coord";
}

export function currentTodo(): CairnTodo | null {
  const v = activeView();
  if (v.kind !== "worker") return null;
  return allTodos().find((t) => t.id === v.todoId) ?? null;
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

export function conversationIdForView(v: ActiveView): string | null {
  const boot = bootstrapData();
  if (!boot) return null;
  if (v.kind === "coordinator") {
    return boot.coordinatorChief?.threadId ?? boot.chiefThreads?.[0]?.id ?? null;
  }
  if (v.kind === "project") {
    return boot.chiefThreads.find((t) => t.projectId === v.projectId)?.id ?? null;
  }
  const todo = allTodos().find((t) => t.id === v.todoId);
  return todo?.latestBuildId ?? null;
}

export function currentConversationId(): string | null {
  return conversationIdForView(activeView());
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const serverAccounts = signal<Record<string, MachineVendorAccounts> | null>(null);

export const shortcutsOpen = signal(false);
export const runnersPopoverOpen = signal(false);
export const sidebarAccountsDetailOpen = signal(false);

type ClosedTab = { index: number; number?: number; kind: Exclude<RightPanelTab["kind"], "new-tab">; title: string; machineId?: string; artifact?: CairnArtifact; todoId?: string; projectId?: string | null; mobileDevice?: RightPanelTab["mobileDevice"] };

export const recentlyClosed: ClosedTab[] = [];


export const trayPopoverOpen = signal(false);

export const trayPopoverAnchor = signal<{
  origin: { x: number; y: number };
  size: { width: number; height: number };
} | null>(null);

export const togglingMachineDispatch = signal(false);
export const settingDefaultMachineId = signal<string | null>(null);

export const backgroundNotifications = signal(true);

export const notificationPermission = signal<"default" | "granted" | "denied" | "unavailable">("default");

export function sameView(a: ActiveView, b: ActiveView): boolean {
  if (a.kind === "coordinator" || b.kind === "coordinator") return a.kind === b.kind;
  if (a.kind === "project" || b.kind === "project") {
    return a.kind === b.kind && a.projectId === b.projectId;
  }
  return a.todoId === b.todoId;
}

export const appZoom = signal(1);

export const pendingMachineEnrollments = signal<PendingMachineEnrollment[]>([]);

export const dismissedEnrollmentIds = signal<Record<string, true>>({});

export const enrollmentActionBusy = signal(false);

export const enrollmentError = signal<string | null>(null);

export const retryingTurn = signal(false);


export const settingsQuery = signal("");

export const appsCategory = signal<DirectoryFilterCategory>("all");

export const schedules = signal<CairnSchedule[]>([]);

export const schedulesStatus = signal<"idle" | "loading" | "ready" | "error">("idle");

export const schedulesError = signal("");

export type HostActionResult = { ok: true } | { ok: false; error: string };

export async function withHostResult(
  failure: string,
  work: (host: HostConfig, teamId: string) => Promise<unknown>,
): Promise<HostActionResult> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return { ok: false, error: failure };
  try {
    await work(host, teamId);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `${failure}：${errorText(err)}` };
  }
}

export async function withHost(failure: string, work: (host: HostConfig, teamId: string) => Promise<unknown>): Promise<boolean> {
  const res = await withHostResult(failure, work);
  if (!res.ok) showToast(res.error);
  return res.ok;
}

export const settledQuestions = signal<ReadonlyMap<string, SettledQuestion>>(new Map());

export const coordinatorDraft = signal<string | null>(null);

export const connectingAppId = signal("");

export const composioKeyFor = signal<ConnectAppInput | null>(null);

export const githubCode = signal<{ code: string; url: string } | null>(null);

export const secretFormOpen = signal(false);

export const secretBeingChanged = signal<{ id: string; name: string } | null>(null);

export const pairingCode = signal<{
  code: string;
  expiresAt: number;
  environmentId?: string;
  serverUrl?: string | null;
  routes?: { kind: "lan" | "tailnet"; url: string }[];
  hostPairingLink?: string | null;
  relayUrl?: string;
} | null>(null);

export const slackFormOpen = signal(false);

export const wechatLogin = signal<{ loginId: string; qr: string; expired: boolean } | null>(null);

export const globalInstructions = signal<{ text: string; conflicts: number } | null>(null);

export const archivedSkills = signal<CairnArchivedSkill[]>([]);

export interface SignIn {
  way: SignInWay;
  url: string;
  secret: string;
  deviceName: string;
  runTasksHere?: boolean;
}

export const sessionBridge: {
  refreshBootstrapQuiet: () => Promise<void>;
  connectAndBootstrap: (chosen?: SavedHostEntry) => Promise<void>;
  connect: (chosen?: SavedHostEntry) => Promise<void>;
  signInTo: (signIn: SignIn) => Promise<boolean>;
  loadCurrentMessages: () => Promise<void>;
  reattachLocalHost?: (staleHost?: HostConfig, options?: { force?: boolean }) => Promise<HostConfig | null>;
} = {
  refreshBootstrapQuiet: async () => {},
  connectAndBootstrap: async () => {},
  connect: async () => {},
  signInTo: async () => false,
  loadCurrentMessages: async () => {},
};

export const widgetHeights = createWidgetHeights(Storage);

export function prepareScopedAttachmentsForSend(
  scope: string,
  raw: string,
): { ok: false } | { ok: true; content: string; restore: () => void } {
  const current = pendingAttachmentsFor(scope);
  const readyAtts = current.filter((a) => !a.uploading && !a.error && a.token);
  const attTokens = readyAtts.map((a) => a.token!).join("\n");
  const trimmed = raw.trim();
  const content = trimmed && attTokens ? `${trimmed}\n\n${attTokens}` : trimmed || attTokens;
  if (!content) return { ok: false };
  if (current.some((a) => a.error)) {
    showToast(t("storeSessions.uploadFailedBeforeSend"));
    return { ok: false };
  }
  if (current.some((a) => a.uploading)) {
    showToast(t("storeSessions.waitUpload"));
    return { ok: false };
  }
  const taken = current;
  const restore = () => {
    if (taken.length > 0 && pendingAttachmentsFor(scope).length === 0) {
      setPendingAttachmentsFor(scope, taken);
    }
  };
  if (taken.length > 0) setPendingAttachmentsFor(scope, []);
  return { ok: true, content, restore };
}
