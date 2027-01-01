import type { RuntimeUpdateStatus } from "../../../../packages/shared/src/models/model-source";
import type { TaskApp } from "../../../../packages/shared/src/protocol/task-app";
import type { GitSettings as SharedGitSettings } from "../../../../packages/shared/src/tools/git-settings";
import type { ComputerRecord as SharedComputerRecord } from "../../../../packages/shared/src/protocol/computer";
import type { PendingMachineEnrollment } from "../../../../packages/shared/src/protocol/machine-wire";
import type { MachineWorktree } from "../../../../packages/shared/src/protocol/worktrees-wire";
import type {
  ConversationUsage,
  ConversationUsageEntry,
  ConversationUsageModel,
} from "../../../../packages/shared/src/models/conversation-usage";
import type {
  DailyUsage,
  DailyUsageDay as SharedDailyUsageDay,
  DailyUsageModel,
} from "../../../../packages/shared/src/models/daily-usage";
import type {
  MachineAccountEntry as SharedMachineAccountEntry,
  MachineAccountUsageWindow as SharedMachineAccountUsageWindow,
  MachineCleanupGroup,
  MachineSpeechModel,
  MachineTtsModel,
  MachineVendorAccounts as SharedMachineVendorAccounts,
} from "../../../../packages/shared/src/protocol/machine-capabilities";
import type {
  GithubReposResponse,
  GithubRepoSummary,
} from "../../../../packages/shared/src/protocol/github";
import type {
  ProjectBranchesResponse,
  ProjectRepository,
} from "../../../../packages/shared/src/protocol/project";
import type { SkillRecord } from "../../../../packages/shared/src/tools/skill";
import type { QuotaWait } from "../../../../packages/shared/src/protocol/step";
import type {
  OarPreparing,
  StreamRecord,
  StreamRecordKind,
  TaskMergeConflict,
  TaskShip,
} from "../../../../packages/shared/src/protocol/stream";
import type { PrPanelRow } from "../../../../packages/shared/src/protocol/thread-pr";
import type { TodoWaitingOn } from "../../../../packages/shared/src/protocol/todo";
import type { ChiefPendingMessage, HoldingUpdatesState } from "../../../../packages/shared/src/protocol/chief";
import type { MessageArrival } from "../../../../packages/shared/src/protocol/common";
import type { MessageTokenUsage } from "../../../../packages/shared/src/models/token-usage";
import type { ModelOptionDetail as OptionDetail } from "../../../../packages/shared/src/models/fast-mode";
import type { OarRuntimeInstallProgress as InstallProgress } from "../../../../packages/shared/src/contracts/oar-install-progress";
import type { MachineAccountLimitResetEntry as LimitReset, MachineAccountLimitResets as LimitResets } from "../../../../packages/shared/src/models/account-limit-resets";
export type { ChiefPendingMessage, HoldingUpdatesState, InstallProgress, LimitReset, LimitResets, MessageArrival, OptionDetail };
export interface OarQueuedInput {
  clientMessageId: string;
  text: string;
  at: number;
}
export interface RelayEndpointConfig {
  url: string;
  roomId: string;
  responderPublicKey: string;
}

export interface HostConfig {
  id: string;
  name: string;
  url: string;
  token: string;
  source: "local-config" | "manual" | "paired" | "this-computer";
  deviceId?: string;
  environmentId?: string;
  runsTasksHere?: boolean;
  relay?: RelayEndpointConfig;
}

export type SavedHostEntry =
  | HostConfig
  | (Omit<HostConfig, "url" | "source"> & {
      source: "this-computer";
      url: null;
    });

const READY_HOST_URL_RE = /^https?:\/\/[^/\s]+/i;

export function isReadyHostConfig(host: SavedHostEntry | HostConfig | null | undefined): host is HostConfig {
  return host != null && typeof host.url === "string" && READY_HOST_URL_RE.test(host.url.trim());
}

export interface CairnUser {
  id?: string;
  name?: string | null;
  email?: string | null;
  displayName?: string | null;
  locale?: string | null;
  avatarUrl?: string | null;
}

export type { GithubReposResponse, GithubRepoSummary, MachineWorktree, ProjectBranchesResponse, ProjectRepository };

export type GitSettings = Omit<SharedGitSettings, "autoArchiveMerged"> & { autoArchiveMerged?: boolean };

export interface CairnProject {
  repositories?: ProjectRepository[];
  id: string;
  name: string;
  group?: string | null;
  icon?: string | null;
  color?: string | null;
  repoKind?: string | null;
  repoName?: string | null;
  githubRepo?: string | null;
  localPath?: string | null;
  archivedAt?: string | number | null;
  baseBranch?: string | null;
  landingMode?: "branch" | "main" | null;
  shipInstruction?: string | null;
  description?: string | null;
  instructions?: string | null;
  localMachineId?: string | null;
  preferredMachineId?: string | null;
  teamId?: string;
  modelOverrides?: {
    coordinator?: CairnModelChoice | null;
  } | null;
}

export type ProjectBranchEntry = ProjectBranchesResponse["branches"][number];

export interface PatchProjectInput {
  repositories?: ProjectRepository[];
  name?: string;
  instructions?: string | null;
  icon?: string | null;
  color?: string | null;
  group?: string | null;
  description?: string | null;
  baseBranch?: string | null;
  landingMode?: "branch" | "main";
  githubRepo?: string;
  localMachineId?: string | null;
  preferredMachineId?: string | null;
  shipInstruction?: string | null;
  modelOverrides?: {
    coordinator?: { provider: string; modelId: string; thinkingLevel?: string | null } | null;
  } | null;
}

export type CairnThreadPr = PrPanelRow;

export interface CairnTodoExecution {
  runtime?: string | null;
  modelId?: string | null;
  provider?: string | null;
  machineId?: string | null;
  accountId?: string | null;
  accountLabel?: string | null;
  accountIdentity?: string | null;
  accountPlan?: string | null;
  preparing?: OarPreparing | null;
}

export interface CairnTodo {
  id: string;
  title: string;
  projectId?: string | null;
  section?: string | null;
  phase?: string | null;
  mode?: "plan" | "execute" | "lookup" | null;
  latestBuildId?: string | null;
  oarSessionId?: string | null;
  archivedAt?: string | number | null;
  hasChanges?: boolean;
  hasPlan?: boolean;
  spec?: string | null;
  v?: number;
  output?: unknown;
  lastRunAt?: string | number | null;
  phaseAt?: string | number | null;
  seqNum?: number | null;
  orderIndex?: number | null;
  sourceTodo?: string | null;
  sourceKind?: string | null;
  sourceRef?: string | null;
  execution?: CairnTodoExecution | null;
  ship?: TaskShip | null;
  app?: TaskApp | null;
  mergeConflict?: TaskMergeConflict | null;
  waitingOn?: TodoWaitingOn | null;
  quotaWait?: QuotaWait | null;
}

export type MachineAccountWindow = Partial<Omit<SharedMachineAccountUsageWindow, "scope">> & {
  scope?: { kind?: string; name?: string };
};

export type MachineAccountEntry = Pick<SharedMachineAccountEntry, "id"> & {
  label?: SharedMachineAccountEntry["label"];
  identity?: string | null;
  state?: string;
  paused?: boolean;
  plan?: string | null;
  hostLogin?: boolean;
  limitedUntil?: number;
  cooldownUntil?: number;
  heldAt?: number;
  groupHolds?: SharedMachineAccountEntry["groupHolds"];
  usage?: { windows?: MachineAccountWindow[]; updatedAt?: number } | null;
  quotaSync?: {
    refreshing?: boolean;
    lastAttemptAt?: number;
    nextRetryAt?: number;
    lastError?: string;
    partial?: boolean;
  } | null;
  limitResets?: LimitResets | null;
  limitedUntil?: SharedMachineAccountEntry["limitedUntil"];
  cooldownUntil?: SharedMachineAccountEntry["cooldownUntil"];
  groupHolds?: SharedMachineAccountEntry["groupHolds"];
  modelHolds?: SharedMachineAccountEntry["modelHolds"];
};

export type MachineVendorAccounts = Pick<SharedMachineVendorAccounts, "canSignIn"> & {
  activeAccountId?: string | null;
  accounts: MachineAccountEntry[];
  detected?: { identity?: string | null } | null;
  routingMode?: AccountRoutingMode;
};

export type { MachineOfflineReason } from "../../../../packages/shared/src/protocol/machine";
import type { AccountRoutingMode } from "../../../../packages/shared/src/models/account-weight";
import type { MachineOfflineReason } from "../../../../packages/shared/src/protocol/machine";
export type CleanupGroup = MachineCleanupGroup;

export interface CairnMachine {
  id: string;
  name?: string | null;
  hostname?: string | null;
  kind?: string | null;
  online?: boolean;
  offlineReason?: MachineOfflineReason | null;
  running?: { threadId: string; title: string }[];
  queued?: unknown[];
  starting?: boolean;
  syncHealth?: {
    syncedSkillsCount: number;
    syncedMcpCount: number;
    warnings?: string[];
    brokenSymlinks?: string[];
  } | null;
  lastSeenAt?: string | number | null;
  latestCliVersion?: string | null;
  claudeLogin?: unknown;
  enabledRuntimes?: string[];
  acceptsAutoDispatch?: boolean;
  capabilities?: {
    computerName?: string;
    hostname?: string;
    osPlatform?: string;
    osDistribution?: string;
    desktop?: {
      ready: boolean;
      reason?: string;
      detail?: string;
      nextStep?: string | null;
      install?: { auto: boolean; command?: string };
      screenLocked?: boolean;
    };
    arch?: string;
    hardware?: { cpuCores: number; memoryTotalMb?: number; diskFreeMb: number };
    cleanup?: CleanupGroup[];
    workspaceDisk?: { freeMb: number; location?: { volume?: string; totalMb?: number } };
    runtimes?: { runtime: string; installState: string; version?: string; availableVersion?: string | null; installable?: boolean; authState: string; error?: string | null; progress?: InstallProgress | null }[];
    acp?: { agents?: { id: string; name?: string; status?: string; authState?: string; error?: string | null; models?: { id: string; name?: string }[] }[] };
    accounts?: Record<string, MachineVendorAccounts | undefined>;
    transcribe?: {
      supported: true;
      engine?: string;
      model?: string;
      sampleRate?: number;
      languages?: string[];
      streaming?: boolean;
      available?: boolean;
      models?: SpeechModelState[];
    };
    tts?: {
      supported?: boolean;
      available?: boolean;
      idleUnloadMs?: number;
      models?: MachineTtsModel[];
    };
    [k: string]: unknown;
  } | null;
}

export type SpeechModelState = MachineSpeechModel;

export interface CairnChiefThread {
  id: string;
  projectId?: string | null;
  title?: string | null;
  activeRun?: unknown;
  holdingUpdates?: HoldingUpdatesState | null;
  pending?: ChiefPendingMessage[];
}

export interface CairnModelChoice {
  id?: string;
  modelId?: string;
  label?: string;
  name?: string;
  provider?: string;
  providerId?: string;
  vendor?: string;
  source?: string;
  thinkingLevel?: string | null;
  serviceTier?: string | null;
  roleNote?: string | null;
  roleNoteSource?: "auto" | "manual";
  tags?: string[];
}

export interface CairnModelSourceModel {
  id: string;
  name?: string;
  liveness?: string;
  updateRequired?: unknown;
  thinkingUnsettable?: boolean;
  thinkingLevels?: string[];
  thinkingDefault?: string;
  supportsFastMode?: boolean;
  free?: boolean;
  thinkingDetails?: OptionDetail[];
  serviceTierDetails?: OptionDetail[];
  runnable?: boolean;
}

export interface CairnModelSource {
  runtime?: string;
  provider?: string;
  providerLabel?: string;
  installed?: boolean;
  hostname?: string;
  machineId?: string;
  runnable?: boolean;
  version?: string | null;
  runtimeUpdate?: RuntimeUpdateStatus;
  models?: CairnModelSourceModel[];
}

export interface CairnRoutingConnection {
  id: string;
  vendor?: string;
  kind?: string;
  models?: string[];
  available?: boolean;
}

export interface CairnConversationModel {
  choice?: { provider: string; modelId: string; thinkingLevel?: string | null; serviceTier?: string | null } | null;
  next?: { provider: string; modelId: string } | null;
  projectDefault?: { provider: string; modelId: string } | null;
}

export interface CairnContextUsage {
  tokens?: number;
  contextWindow?: number;
  compactAt?: number;
  used?: number;
  limit?: number;
  ratio?: number;
}

export type CairnSkill = Partial<SkillRecord>;

export interface CairnArchivedSkill {
  id: string;
  name: string;
  description?: string | null;
  archivedAt: number;
}

export interface CairnProvider {
  id?: string;
  providerId?: string;
  label?: string;
  name?: string;
  kind?: string;
  baseUrl?: string;
  api?: string;
  authHeader?: boolean;
  apiKeyMask?: string | null;
  enabled?: boolean;
  models?: { id: string; name?: string; free?: boolean }[];
}

export interface CairnTeam {
  id: string;
  name?: string | null;
  automaticAccountSwitching?: boolean;
}

export interface CairnBootstrapTaskTodoEntry {
  kind: "todo";
  id: string;
  question?: {
    requestId: string;
    threadId: string;
    projectId: string | null;
    text: string;
    content?: unknown;
  };
  [k: string]: unknown;
}

export interface CairnBootstrapTaskQuestionEntry {
  kind: "question";
  requestId: string;
  threadId: string;
  projectId: string | null;
  title: string;
  section: "needs_input";
  createdAt: number;
  content: unknown;
  [k: string]: unknown;
}

export type CairnBootstrapTaskEntry =
  | CairnBootstrapTaskTodoEntry
  | CairnBootstrapTaskQuestionEntry;

export interface CairnBootstrap {
  teamId: string;
  gitSettings?: GitSettings | null;
  user?: CairnUser | null;
  githubLogin?: string | null;
  teams?: CairnTeam[];
  projects: CairnProject[];
  todos: CairnTodo[];
  tasks?: { entries: CairnBootstrapTaskEntry[] } | null;
  prs?: CairnThreadPr[];
  archivedTodos?: CairnTodo[];
  machines: CairnMachine[];
  defaultMachineId?: string | null;
  chiefThreads: CairnChiefThread[];
  coordinatorChief?: {
    threadId: string;
    chief?: {
      context?: CairnContextUsage | null;
      chief?: { id?: string; tz?: string | null } | null;
      conversationModel?: CairnConversationModel | null;
    } | null;
  } | null;
  chief?: {
    context?: CairnContextUsage | null;
  } | null;
  providers?: {
    presets?: unknown[];
    providers?: CairnProvider[];
    providerOrder?: string[] | null;
    order?: string[] | null;
  } | null;
  providerOrder?: string[] | null;
  modelSources?: {
    sources?: CairnModelSource[];
  } | null;
  topModels?: {
    models?: CairnModelChoice[] | null;
    updatedAt?: number | null;
    autoOrganize?: boolean;
    lastOrganizedAt?: number | null;
    activeOrganizeJob?: {
      jobId: string;
      status: "running" | "completed" | "failed";
      trigger: "manual" | "periodic";
      startedAt: number;
      finishedAt?: number;
      count?: number;
      models?: CairnModelChoice[];
      updatedAt?: number | null;
      previousModels?: CairnModelChoice[];
      unverifiedCount?: number;
      cacheHits?: number;
      webLookups?: number;
      skippedUnchanged?: boolean;
      error?: string;
      code?: string;
    } | null;
  } | null;
  routingSettings?: {
    rules: {
      use: string;
      provider: string;
      modelId: string;
      thinkingLevel: string | null;
      serviceTier?: string | null;
      machineId: string | null;
      updatedAt?: number;
    }[];
    coordinatorDefault?: { provider: string | null; modelId: string | null };
    ruleIssues?: { use: string; reason: string }[];
  };
  modelRouting?: {
    connections?: CairnRoutingConnection[];
    [k: string]: unknown;
  } | null;
  skills?: CairnSkill[];
  claudeSubscriptions?: unknown[];
  antigravitySubscriptions?: unknown[];
  devinSubscriptions?: unknown[];
  notifications?: unknown;
}

export interface CairnMessageQuestionOption {
  id?: string;
  label?: string;
  description?: string;
  recommended?: boolean;
}

export interface CairnMessage {
  id: string;
  role: "user" | "assistant" | "system" | string;
  content: unknown;
  createdAt?: string | number | null;
  projectId?: string | null;
  origin?: string | null;
  clientMessageId?: string | null;
  tokenUsage?: MessageTokenUsage | null;
}

export interface CairnMemory {
  projectId?: string | null;
  layer?: string;
  id: string;
  title?: string | null;
  name?: string | null;
  path?: string | null;
  content?: string | null;
  body?: string | null;
  kind?: string | null;
  updatedAt?: string | number | null;
}

export interface CairnArtifact {
  id: string;
  fileName: string;
  attachmentId: string;
  seq: number;
  createdAt?: number;
}

export type OarStreamRecordKind = StreamRecordKind;

export type OarStreamRecord = Omit<StreamRecord, "payload"> & {
  payload?: Record<string, unknown> | null;
};

export type DailyUsageDay = Omit<SharedDailyUsageDay, "models" | "projects" | "todos" | "cost"> &
  Partial<Pick<SharedDailyUsageDay, "models" | "projects" | "todos" | "cost">>;

export type { ConversationUsageEntry, ConversationUsageModel, DailyUsageModel };

export type DailyUsageProject = DailyUsage["projects"][number];

export type DailyUsageResponse = Omit<DailyUsage, "days" | "models" | "projects"> & {
  days: DailyUsageDay[];
  models?: DailyUsageModel[];
  projects?: DailyUsageProject[];
};

export type ConversationUsageResponse = ConversationUsage;

export type ComputerRecord = Pick<SharedComputerRecord, "id"> & {
  kind: string;
  scopeKey?: SharedComputerRecord["scopeKey"];
  state?: string;
  controlHolder?: SharedComputerRecord["controlHolder"];
  handoffReason?: SharedComputerRecord["handoffReason"];
  activity?: { title?: string | null; url?: string | null } | null;
  machine?: {
    id: string;
    name?: string | null;
    online?: boolean;
  } | null;
};

export type ActiveView =
  | { kind: "coordinator" }
  | { kind: "project"; projectId: string }
  | { kind: "worker"; todoId: string; projectId?: string | null };

export type RightTabId = "tasks" | "outputs" | "browser" | "computers" | "terminal" | "memory" | "side-chat";

export type RightPanelTabKind =
  | RightTabId
  | "output-preview"
  | "app"
  | "computer-live"
  | "mobile-live"
  | "new-tab"
  | "task-thread";

export interface RightPanelMobileDevice {
  id: string;
  name: string;
  os: "ios" | "android";
  osVersion?: string;
  isSimulator: boolean;
  online: boolean;
  frameUri?: string | null;
}

export interface RightPanelTab {
  id: string;
  kind: RightPanelTabKind;
  title: string;
  number?: number;
  outputItem?: OutputPreviewItem;
  computerId?: string;
  initialControl?: boolean;
  mobileDevice?: RightPanelMobileDevice;
  mobileInitialControl?: "human" | "agent";
  machineId?: string;
  todoId?: string;
  projectId?: string | null;
  sideChatScope?: string;
}

export interface PendingAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  token?: string;
  key?: string;
  attachmentId?: string;
  uploading: boolean;
  error?: string;
  note?: { id: string; n: number; body: string; place: string };
}

export interface CreateProjectInput {
  name: string;
  icon?: string;
  color?: string;
  group?: string;
  description?: string;
  repoKind?: "local" | "github";
  localPath?: string;
  localMachineId?: string;
  githubRepo?: string;
}

export interface PtyTokenResponse {
  token: string;
  channelId: string;
  sessionKey: string;
  wsPath: string;
  wsProtocols: string[];
  expiresAt: number;
  warmIdleMs: number;
}

export interface ComputerScreenResponse {
  path: string;
  wsProtocols: string[];
  kind: "view" | "control" | "acts";
  expiresAt: number;
  generation?: number;
}

export type SettingsSectionId =
  | "account"
  | "usage"
  | "general"
  | "projects"
  | "models"
  | "machines"
  | "voice"
  | "automations"
  | "skills"
  | "git"
  | "apps"
  | "im"
  | "remote"
  | "web-search"
  | "tracing"
  | "advanced"
  | "secrets";

export interface OutputPreviewItem {
  artifact: CairnArtifact;
  id: string;
  title: string;
  subtitle: string;
  html: string;
  markdown?: string;
}

export interface ModelCatalogItem {
  id: string;
  modelId: string;
  provider: string;
  label: string;
  thinkingLevels?: string[];
  thinkingDefault?: string;
  supportsFastMode?: boolean;
  free?: boolean;
  thinkingDetails?: OptionDetail[];
  serviceTierDetails?: OptionDetail[];
  runnable?: boolean;
  source?: string;
}

export interface ProviderModelGroup {
  key: string;
  label: string;
  vendor: string;
  models: ModelCatalogItem[];
  runnable?: boolean;
}

export interface CairnSchedule {
  id: string;
  projectId: string | null;
  machineId?: string | null;
  todoId: string | null;
  chiefThreadId: string | null;
  kind: string;
  cron: string | null;
  prompt: string;
  enabled: boolean;
  at: number | null;
  tz: string;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastRunStatus: string | null;
  lastRunError?: string | null;
  pausedReason: string | null;
  createdAt?: number | null;
  todo: { title: string; projectName: string } | null;
  thread: { title: string; projectName: string } | null;
  webhookUrl?: string | null;
  webhookToken?: string | null;
  sourceKind?: string | null;
  sourceFile?: string | null;
  modelChoice?: { provider: string; modelId: string; thinkingLevel: string | null } | null;
  reportThreadId?: string | null;
  maxRunMs?: number | null;
}

export interface CreateScheduleInput {
  kind: "cron" | "once" | "webhook";
  cron?: string;
  at?: number;
  chiefThreadId?: string;
  todoId?: string;
  projectId?: string | null;
  machineId?: string | null;
  modelChoice?: { provider: string; modelId: string; thinkingLevel: string | null } | null;
  reportThreadId?: string | null;
  maxRunMs?: number | null;
  tz: string;
  prompt: string;
}

export interface ConnectAppInput {
  source: "native" | "remote" | "composio";
  id: string;
  name: string;
  url: string;
  auth: string;
}

export type ConnectAppResult =
  | { status: "connected" }
  | { status: "authorize"; url: string; code?: string; attemptId?: string }
  | { status: "needs-composio-key" };

export interface CairnOarSessionAccount {
  vendor: string;
  accountId: string;
}

export interface CairnOarSession {
  id: string;
  kind?: string;
  runtime: string;
  status: string;
  machineId?: string | null;
  account?: CairnOarSessionAccount | null;
  model?: string | null;
  switchingAccount?: boolean;
  runEpoch?: number;
  queuedInputs?: OarQueuedInput[];
  context?: CairnContextUsage | null;
}

export type {
  ContextBreakdownCategory,
  ContextBreakdownItem,
  ContextBreakdownResponse,
  ContextCategoryKind,
  ContextTurnInjection,
  ContextTurnInjectionPart,
} from "../../../../packages/shared/src/protocol/context-breakdown";

export interface AccountLoginStatus {
  state: "starting" | "open-url" | "enter-code" | "scan" | "completed" | "failed" | "cancelled";
  url?: string;
  userCode?: string;
  qr?: string;
  accountId?: string;
  identity?: string;
  error?: string;
}

export type { PendingMachineEnrollment };

export type { OarHandoffResponse, OarHandoffTarget, TranscribeSessionResponse } from "./session-types";
