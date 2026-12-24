import type { ChiefPendingMessage } from "../../../../packages/shared/src/records/chief";
export type { MessageArrival } from "../../../../packages/shared/src/records/common";
import type { ArchivedSkill, SkillRecord } from "../../../../packages/shared/src/records/skill";
import type { QuotaWait } from "../../../../packages/shared/src/records/step";
import type { OarPreparing, TaskMergeConflict, TaskShip } from "../../../../packages/shared/src/records/stream";
import type { TodoWaitingOn } from "../../../../packages/shared/src/records/todo";
export interface HostConfig {
  id: string;
  name: string;
  url: string;
  token: string;
  source: "local-config" | "manual" | "paired" | "this-computer";
  deviceId?: string;
  environmentId?: string;
  runsTasksHere?: boolean;
}

export interface CairnUser {
  id?: string;
  name?: string | null;
  email?: string | null;
  displayName?: string | null;
  locale?: string | null;
  avatarUrl?: string | null;
}

export interface ProjectRepository {
  repoKind: "github" | "local";
  githubRepo?: string | null;
  localPath?: string | null;
  localMachineId?: string | null;
  baseBranch?: string | null;
}

export interface GitSettings {
  branchPrefix: string;
  autoFixNewPrs: boolean;
  autoArchiveMerged?: boolean;
}

export interface MachineWorktree {
  id: string;
  machineId: string;
  projectId?: string | null;
  branch: string;
  todoId?: string | null;
  lastUsedAt?: number | null;
  sizeBytes?: number | null;
  running?: boolean;
  onlyHere?: boolean;
}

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
  teamId?: string;
  modelOverrides?: {
    coordinator?: CairnModelChoice | null;
  } | null;
}

export interface ProjectBranchEntry {
  name: string;
  isDefault: boolean;
}

export interface ProjectBranchesResponse {
  defaultBranch: string | null;
  branches: ProjectBranchEntry[];
}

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
  shipInstruction?: string | null;
  modelOverrides?: {
    coordinator?: { provider: string; modelId: string; thinkingLevel?: string | null } | null;
  } | null;
}

export interface CairnThreadPr {
  buildId: string;
  threadId: string;
  projectId: string | null;
  repo: string;
  number: number;
  title: string;
  url: string;
  state: "open" | "draft" | "merged" | "closed";
  mergeState: "clean" | "behind" | "dirty" | "blocked" | "unstable" | "unknown";
  additions: number;
  deletions: number;
  branch: string;
  base: string;
  checks: {
    passed: number;
    failed: number;
    running: number;
    total: number;
    failedNames: string[];
  };
  head: string;
  checksReadFor: string;
  verdict: { result: "pass" | "block"; judgedHead: string } | null;
  autoFix: boolean;
  mergeWhenReady: boolean;
  autoArchive: boolean;
  dismissed: boolean;
  blockedSince: number | null;
  wakeRounds: number;
  lastReadAt: number;
}

export interface CairnTodoExecution {
  runtime?: string | null;
  modelId?: string | null;
  provider?: string | null;
  machineId?: string | null;
  preparing?: OarPreparing | null;
}

export interface CairnTodo {
  id: string;
  title: string;
  projectId?: string | null;
  section?: string | null;
  phase?: string | null;
  latestBuildId?: string | null;
  oarSessionId?: string | null;
  archivedAt?: string | number | null;
  hasChanges?: boolean;
  hasPlan?: boolean;
  spec?: string | null;
  output?: unknown;
  lastRunAt?: string | number | null;
  seqNum?: number | null;
  sourceTodo?: string | null;
  sourceKind?: string | null;
  execution?: CairnTodoExecution | null;
  ship?: TaskShip | null;
  mergeConflict?: TaskMergeConflict | null;
  waitingOn?: TodoWaitingOn | null;
  quotaWait?: QuotaWait | null;
}

export interface MachineAccountWindow {
  name?: string;
  id?: string;
  durationMs?: number;
  usedPercent?: number;
  resetsAt?: string;
  scope?: { kind?: string; name?: string };
}

export interface MachineAccountEntry {
  id: string;
  label?: string;
  identity?: string | null;
  state?: string;
  plan?: string | null;
  hostLogin?: boolean;
  usage?: { windows?: MachineAccountWindow[] } | null;
}

export interface MachineVendorAccounts {
  activeAccountId?: string | null;
  accounts: MachineAccountEntry[];
  detected?: { identity?: string | null } | null;
  canSignIn?: boolean;
}

export interface CleanupGroup {
  id: "worktrees" | "caches" | "logs";
  sizeMb: number;
}

export interface CairnMachine {
  id: string;
  name?: string | null;
  hostname?: string | null;
  kind?: string | null;
  online?: boolean;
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
    desktop?: { ready: boolean; reason?: string; screenLocked?: boolean };
    arch?: string;
    hardware?: { cpuCores: number; memoryTotalMb?: number; diskFreeMb: number };
    cleanup?: CleanupGroup[];
    workspaceDisk?: { freeMb: number; location?: { volume?: string; totalMb?: number } };
    runtimes?: { runtime: string; installState: string; version?: string; authState: string }[];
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
    [k: string]: unknown;
  } | null;
}

export interface SpeechModelState {
  id: string;
  label: string;
  sizeBytes: number;
  languages: number;
  vocabulary: boolean;
  state: "absent" | "downloading" | "ready" | "failed";
  progress?: number;
}

export interface CairnChiefThread {
  id: string;
  projectId?: string | null;
  title?: string | null;
  activeRun?: unknown;
  pending?: readonly ChiefPendingMessage[];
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
}

export interface CairnModelSource {
  runtime?: string;
  provider?: string;
  providerLabel?: string;
  installed?: boolean;
  hostname?: string;
  machineId?: string;
  runnable?: boolean;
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
  choice?: { provider: string; modelId: string; thinkingLevel?: string | null } | null;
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
export type { ArchivedSkill };

export interface CairnProvider {
  id?: string;
  providerId?: string;
  label?: string;
  name?: string;
  kind?: string;
  baseUrl?: string;
  api?: string;
  enabled?: boolean;
  models?: { id: string; name?: string }[];
}

export interface CairnTeam {
  id: string;
  name?: string | null;
  automaticAccountSwitching?: boolean;
}

export interface CairnBootstrap {
  teamId: string;
  gitSettings?: GitSettings | null;
  user?: CairnUser | null;
  githubLogin?: string | null;
  teams?: CairnTeam[];
  projects: CairnProject[];
  todos: CairnTodo[];
  prs?: CairnThreadPr[];
  archivedTodos?: CairnTodo[];
  machines: CairnMachine[];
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
  } | null;
  providerOrder?: string[] | null;
  modelSources?: {
    sources?: CairnModelSource[];
  } | null;
  topModels?: {
    models?: CairnModelChoice[] | null;
    updatedAt?: number | null;
  } | null;
  routingSettings?: {
    rules: {
      use: string;
      provider: string;
      modelId: string;
      thinkingLevel: string | null;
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
  tokenUsage?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } | null;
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
}

export type OarStreamRecordKind =
  | "lifecycle"
  | "user"
  | "assistant"
  | "thinking"
  | "tool"
  | "question"
  | "approval"
  | "usage"
  | "error"
  | "checkpoint"
  | "raw";

export interface OarStreamRecord {
  sessionId: string;
  runEpoch: number;
  oarSeq: number;
  globalSeq: number;
  at: number;
  kind: OarStreamRecordKind;
  payload?: Record<string, unknown> | null;
}

export interface DailyUsageDay {
  date: string;
  coordinator: number;
  tasks: number;
  outside: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  models?: Record<string, number>;
  projects?: Record<string, number>;
  machines: Record<string, number>;
  todos?: string[];
  cost?: number | null;
}

export interface DailyUsageModel {
  key: string;
  name: string;
  provider: string;
}

export interface DailyUsageProject {
  id: string;
  name: string;
}

export interface DailyUsageResponse {
  days: DailyUsageDay[];
  models?: DailyUsageModel[];
  projects?: DailyUsageProject[];
  machines: { id: string; name: string }[];
}

export interface ConversationUsageModel {
  key: string;
  name: string;
  provider: string | null;
  tokens: number;
  cost: number | null;
}

export interface ConversationUsageEntry {
  id: string;
  kind: "coordinator" | "task";
  title: string;
  lastActivityAt: number;
  tokens: number;
  cost: number | null;
  models: ConversationUsageModel[];
}

export interface ConversationUsageResponse {
  conversations: ConversationUsageEntry[];
}

export interface ComputerRecord {
  id: string;
  kind: string;
  scopeKey?: string;
  state?: string;
  activity?: { title?: string | null; url?: string | null } | null;
  machine?: {
    id: string;
    name?: string | null;
    online?: boolean;
  } | null;
}

export type ActiveView =
  | { kind: "coordinator" }
  | { kind: "project"; projectId: string };

export type RightTabId = "tasks" | "outputs" | "computers" | "terminal" | "memory";

export type RightPanelTabKind = RightTabId | "output-preview" | "computer-live" | "new-tab" | "task-thread";

export interface RightPanelTab {
  id: string;
  kind: RightPanelTabKind;
  title: string;
  outputItem?: OutputPreviewItem;
  computerId?: string;
  machineId?: string;
  todoId?: string;
  projectId?: string | null;
}

export interface PendingAttachment {
  id: string;
  scope: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  token?: string;
  key?: string;
  attachmentId?: string;
  uploading: boolean;
  error?: string;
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
  kind: "view" | "control";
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
  | "secrets";

export interface OutputPreviewItem {
  artifact: CairnArtifact;
  id: string;
  title: string;
  subtitle: string;
  html: string;
}

export interface ModelCatalogItem {
  id: string;
  modelId: string;
  provider: string;
  label: string;
  thinkingLevels?: string[];
  thinkingDefault?: string;
  supportsFastMode?: boolean;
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
  todo: { title: string; projectName: string } | null;
  thread: { title: string; projectName: string } | null;
}

export interface CreateScheduleInput {
  kind: "cron" | "once";
  cron?: string;
  at?: number;
  chiefThreadId: string;
  projectId?: string | null;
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
  runEpoch?: number;
  queuedInputs?: { clientMessageId: string; text: string; at: number }[];
}

export interface AccountLoginStatus {
  state: "starting" | "open-url" | "enter-code" | "scan" | "completed" | "failed" | "cancelled";
  url?: string;
  userCode?: string;
  qr?: string;
  accountId?: string;
  error?: string;
}

export interface PendingMachineEnrollment {
  enrollId: string;
  name?: string;
  code: string;
  createdAt: number;
  expiresAt: number;
}

export interface OarHandoffTarget {
  machineId: string;
  name: string;
}

export interface OarHandoffResponse {
  sessionId: string;
  runEpoch: number;
  machineId: string;
  status: string;
  summaryKind?: string;
  brief?: string;
}

export interface TranscribeSessionResponse {
  channelId: string;
  machineId: string;
  machineName: string;
  wsPath: string;
  wsProtocols: string[];
  hintsCount: number;
  expiresAt: number;
}
