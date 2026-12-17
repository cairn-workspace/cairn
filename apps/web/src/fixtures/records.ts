import {
  type AgentTodoItem,
  type ApprovalDecision,
  type BackgroundTask,
  type ChatBlockResult,
  type ChiefOutage,
  type ChiefTurnErrorContent,
  type ClaudeLogin,
  type ConversationUsage,
  type DailyUsage,
  type GithubRepoSummary,
  type HarnessDriftEntry,
  type ImPlatform,
  type MachineExecutor,
  type MachineHardware,
  type MachineOsPlatform,
  type MachineTool,
  type MemoryRecord,
  type ModelSource,
  type OwnBrowserSetup,
  type PermissionState,
  PHASE_VALUES,
  type Phase,
  type ProjectColor,
  type ProjectIcon,
  type ProjectRepoKind,
  type ProviderRecord,
  type QuotaWait,
  type RetryFailureClass,
  type RouteOverride,
  type RunListRow,
  type RunnerOfflineContent,
  type RunTrace,
  type SecretListEntry,
  type ServerTextKey,
  type SkillLifecycle,
  type SkillSourceStatus,
  type StepPromptOrigin,
  type StepQueueBlocked,
  type TaskRequest,
  type TaskShip,
  type ThinkingLevel,
  type ThreadMessageContent,
  type ThreadReportContent,
  type TodoBoardResponse,
  type TodoDeliverables,
  type TodoExecution,
  type TodoOutputKind,
  type TodoOwner,
  type TodoRetryState,
  type TodoSection,
  type TodoSwarmSummary,
  type TodoWaitingOn,
  type TokenUsage,
  type UsageCost,
} from '@cairn/shared';
import type { MachineProvider } from '../api/claude-accounts.js';
import type { DocumentPreview } from '../board/artifact/viewers/file-kind.js';
import type { OarStreamDisplayItem } from '../oar/stream-model.js';
import type { AccountsContent } from './accounts.js';

export type { Phase };
export { PHASE_VALUES };

export interface AgentRef {
  id: string;
  displayName: string;
}

export interface AssignmentRecord {
  agentId: string;
}

export interface BuildRef {
  buildId: string;
  createdAt: number;
}

export type MadeKind = 'document' | 'design' | 'page' | 'slides' | 'image' | 'code';

export interface TodoRecord {
  id: string;
  teamId: string;
  projectId: string;
  title: string;
  spec: string;
  request?: TaskRequest | null;
  phase: Phase;
  phaseAt: number;
  archivedAt?: number | null;
  seqNum: number;
  orderIndex: number;
  githubLabelIds?: string[];
  assignment: AssignmentRecord | null;
  agent: AgentRef | null;
  latestBuildId: string | null;
  lastRunAt: number | null;
  hasChanges: boolean;
  hasPlan: boolean;
  buildHistory: BuildRef[];
  sourceTodo: string | null;
  blockedBy?: string[];
  v: number;
  chiefCreated?: boolean;
  waitingOn?: TodoWaitingOn;
  quotaWait?: QuotaWait | null;
  retry?: TodoRetryState | null;
  missingCommand?: string | null;
  failureClass?: RetryFailureClass | string | null;
  failureMessage?: string | null;
  failureReason?: string | null;
  sourceKind?: string | null;
  sourceRef?: string | null;
  usageCost?: UsageCost;
  context?: ChiefContextUsage | null;
  verified?: boolean;
  owner?: TodoOwner;
  output?: TodoOutputKind;
  section?: TodoSection | null;
  madeKind?: MadeKind;
  deliverables?: TodoDeliverables;
  previewUrl?: string;
  visibility?: 'private' | 'team';
  routeOverride?: RouteOverride | null;
  execution?: TodoExecution;
  swarm?: TodoSwarmSummary | null;
  /** How 「合并」 went for this task's changes (s133). */
  ship?: TaskShip | null;
}

export interface UsageCostContent {
  total: string;
  cacheRead: string;
  input: string;
  output: string;
}

export type OverlayKind = 'branch' | 'accept' | 'rerun' | 'reuse' | 'review' | 'reject';

export interface OverlayState {
  kind: OverlayKind;
}

export interface OverlayUi {
  searchOpen?: boolean;
  searchQuery?: string;
  statusMenuOpen?: boolean;
  langDropdownOpen?: boolean;
  notificationBanner?: boolean;
  notificationPermission?: NotificationPermission;
  mcpDialog?:
    | { kind: 'catalog'; catalogId: string }
    | { kind: 'custom' }
    | { kind: 'manage'; connectorId: string }
    | { kind: 'authorizing'; catalogId: string }
    | { kind: 'confirm'; name: string; host: string }
    | { kind: 'landing'; reason: string; name?: string }
    | { kind: 'github-device'; step: GithubDeviceFixtureStep };
}

export type GithubDeviceFixtureStep =
  | 'code'
  | 'denied'
  | 'expired'
  | 'repos'
  | 'repos-missing'
  | 'reconnect';

export interface ScheduleRecord {
  id: string;
  teamId: string;
  projectId: string | null;
  todoId: string | null;
  chiefThreadId?: string | null;
  kind: 'hourly' | 'daily' | 'weekly' | 'once' | 'cron' | 'event' | 'webhook';
  at: number | null;
  tz: string;
  nextRunAt: number | null;
  cron?: string | null;
  prompt?: string;
  lastRunAt?: number | null;
  lastRunStatus?: string | null;
  lastRunError?: string | null;
  triggerSpec?: {
    topic?: 'todo.build.completed';
    filter?: unknown;
    wait?: { timeoutMs: number };
  } | null;
  precheckCommand?: string | null;
  precheckTimeoutMs?: number;
  consecutiveFailures?: number;
  retryCount?: number;
  lastTriggerKey?: string | null;
  lastPrecheckAt?: number | null;
  lastPrecheckExitCode?: number | null;
  lastPrecheckError?: string | null;
  webhookMasked?: string | null;
  webhookLastUsedAt?: number | null;
  missedRunWindowMs?: number | null;
  createdAt?: number | null;
  createdBy: string;
  enabled?: boolean;
  pausedReason?: string | null;
  todo: {
    seqNum: number;
    title: string;
    phase: Phase;
    projectName: string;
    ownerId: string;
  } | null;
  thread?: {
    id: string;
    title: string;
    projectName: string;
  } | null;
}

export interface ProjectContent {
  name: string;
  repoName: string;
  hosted: boolean;
  repoKind?: ProjectRepoKind;
  defaultBranch: string;
  description: string | null;
  icon?: ProjectIcon;
  color?: ProjectColor;
}

export interface TeamAgentCard {
  id: string;
  displayName: string;
  avatarUrl?: string | null;
  model: string;
  isDefault: boolean;
  machineId?: string | null;
  role: string | null;
  provider?: string | null;
}

export interface TeamContent {
  members: number;
  agents: TeamAgentCard[];
}

export interface FixtureSet {
  todos: TodoRecord[];
  now: number;
  modelOut?: import('@cairn/shared').ConversationModel['out'];
  detail?: DetailContent;
  details?: Record<string, DetailContent>;
  overlay?: OverlayState;
  reviewChoice?: {
    agents: { id: string; name: string; model: string; provider: string | null }[];
    defaultAgentId?: string;
    producerProvider: string | null;
    fanoutAvailable: boolean;
  };
  chiefUnread?: number;
  unreadThreadIds?: string[];
  chiefBusy?: boolean;
  ui?: OverlayUi;
  dailyUsage?: DailyUsage;
  conversationUsage?: ConversationUsage;
  schedules?: ScheduleRecord[];
  project?: ProjectContent;
  team?: TeamContent;
  resources?: ResourcesContent;
  projectNames?: Record<string, string>;
  projectGroups?: Record<string, string>;
  archivedProjects?: Array<{ id: string; name: string; archivedAt: number }>;
  projectAvatars?: Record<string, { icon?: ProjectIcon; color?: ProjectColor }>;
  chief?: ChiefContent;
  chiefChannels?: Record<string, ChiefContent>;
  github?: GithubFixture;
  attachments?: Record<string, { text?: string; src?: string; document?: DocumentPreview }>;
  runs?: RunListRow[];
  runTraces?: Record<string, RunTrace>;
  swarmBoards?: Record<string, TodoBoardResponse>;
  // A runner's screen in the 电脑 tab, keyed by machine id: the states only the desktop stream (a backend lane) can
  // report today. Labelled fixture in the frame (P3).
  screens?: Record<string, FixtureScreen>;
}

export interface FixtureScreen {
  state: 'live' | 'asleep' | 'connecting';
  image?: string;
}

export interface GithubFixture {
  connected: boolean;
  login?: string;
  scope?: string;
  repos?: GithubRepoSummary[];
  grantReposUrl?: string;
}

export interface SkillRow {
  name: string;
  description: string;
  enabled?: boolean;
  origin?: 'cairn' | 'local';
  sourceHarness?: string | null;
  computerName?: string;
  source?: SkillSourceStatus;
  lifecycle?: SkillLifecycle;
}

export interface McpRow {
  name: string;
  kind: string;
  url: string;
  ago: string;
}

export interface MachineRow {
  id?: string;
  kind?: 'local' | 'remote';
  name: string;
  hostname?: string;
  online?: boolean;
  lastSeenAt?: number | null;
  cliVersion?: string;
  pill?: string;
  enabledRuntimes?: string[];
  chiefHost?: boolean;
  isDefault?: boolean;
  runningSteps?: number;
  capabilities?: {
    mcpServers: string[];
    skills: string[];
    hardware?: MachineHardware;
    executor?: MachineExecutor;
    osPlatform?: MachineOsPlatform;
    machineTools?: MachineTool[];
    computerName?: string;
    hostname?: string;
    hostPermissions?: {
      accessibility: PermissionState;
      automation: PermissionState;
      screenRecording: PermissionState;
    };
    accounts?: import('@cairn/shared').MachineAccountsCapabilities;
    workspaceDisk?: import('@cairn/shared').MachineWorkspaceDisk;
    desktop?: RunnerDesktop;
  } | null;
  harnessDrift?: HarnessDriftEntry[];
  claudeLogin?: ClaudeLogin;
  syncHealth?: import('@cairn/shared').MachineSyncHealth | null;
  providers?: MachineProvider[];
}

// A runner's own report of its desktop (`capabilities.desktop`), as the shared contract carries it.
export type RunnerDesktop = import('@cairn/shared').MachineDesktop;

export interface ResourcesContent {
  skills: SkillRow[];
  archivedSkills?: import('@cairn/shared').ArchivedSkill[];
  mcpServers: McpRow[];
  mcpConnectors?: import('@cairn/shared').McpConnectorRecord[];
  githubConnector?: import('@cairn/shared').GithubConnectorAvailability;
  machines: MachineRow[];
  providerSources: ModelSource[];
  providers?: ProviderRecord[];
  memories?: MemoryRecord[];
  secrets?: SecretListEntry[];
  accounts?: AccountsContent;
  routingSettings?: import('@cairn/shared').TeamRoutingSettings;
  topModels?: import('@cairn/shared').TopModel[] | null;
}

export interface DocSegment {
  text: string;
  style?:
    | 'code'
    | 'link'
    | 'mention'
    | 'strong'
    | 'anchor'
    | 'attachment'
    | 'break'
    | 'genui-inline';
  href?: string;
  internal?: boolean;
  attachmentKey?: string;
  strong?: boolean;
  em?: boolean;
  del?: boolean;
  mentionKind?: 'todo' | 'skill' | 'agent' | 'project' | 'machine';
  mentionId?: string;
  /** A file the reply names; `image` when the reply writes it as a Markdown image of a picture file. */
  workspaceFile?: { path: string; label: string; image?: true };
  genuiTag?: string;
  genuiProps?: Record<string, unknown>;
  genuiText?: string;
}

export interface DocBlock {
  kind: 'para' | 'bullet' | 'head';
  segments: DocSegment[];
}

export interface FailFacts {
  files: number | null;
  commits: string[];
  pr: number | null;
}

export type WorkStep =
  | { kind: 'think'; id: string; text: string; seconds: number | null; running?: boolean }
  | {
      kind: 'say';
      id: string;
      text: string;
      workspaceFileLinks?: true;
      workspaceFilePaths?: string[];
    }
  | {
      kind: 'call';
      id: string;
      action: 'read' | 'search' | 'run' | 'edit' | 'tool' | 'setup';
      label: string;
      target?: string;
      description?: string;
      command?: string;
      diff?: { added: number; removed: number };
      changes?: { removed: string[]; added: string[] };
      output: string | null;
      error: boolean;
      running: boolean;
      unfinished: boolean;
      cancelled?: boolean;
      localized?: boolean;
      localizedVars?: Record<string, string | number>;
      background?: true;
      seconds: number | null;
    };

export interface BackgroundTaskView {
  taskId: string;
  type: 'agent' | 'shell';
  description: string;
  prompt?: string;
  status: BackgroundTask['status'];
  startedAt: number;
  endedAt?: number;
  toolUses?: number;
  steps: WorkStep[];
}

export type TranscriptItem =
  | { kind: 'run'; at?: string; machine?: string; cancelled?: boolean }
  | {
      kind: 'user';
      text: string;
      seq?: number;
      title?: string;
      markdown?: string;
      id?: string;
      outboxKey?: string;
      delivery?: 'sending' | 'failed';
      at?: string;
      createdAt?: number;
    }
  | {
      kind: 'robot';
      paragraphs?: (RobotPara | DocSegment[])[];
      markdown?: string;
      footer?: RobotFooter;
      id?: string;
      createdAt?: number;
      workspaceFileLinks?: true;
      workspaceFilePaths?: string[];
    }
  | {
      kind: 'streaming';
      seconds?: number;
      startedAt?: number;
      label: string;
      text?: string;
      labelVars?: Record<string, string | number>;
      outputTokens?: number;
      blocked?: true;
      blockedKind?: StepQueueBlocked['kind'];
      quotaHeld?: true;
    }
  | {
      kind: 'work';
      id: string;
      steps: WorkStep[];
      expanded?: boolean;
      running?: boolean;
      startedAt?: number;
      outputTokens?: number;
      createdAt?: number;
    }
  | {
      kind: 'note';
      text: string;
      key?: ServerTextKey;
      vars?: Record<string, string>;
      id?: string;
    }
  | {
      kind: 'automatic-retry';
      headline: { key: string; params?: Record<string, string | number> };
      attempt: number;
      maxAttempts: number | null;
      priorError: string | null;
      id?: string;
    }
  | { kind: 'scheduled'; id?: string; stepId?: string }
  | { kind: 'scheduled-turn'; id: string; items: TranscriptItem[] }
  | { kind: 'automation-completed'; id: string }
  | { kind: 'chief' }
  | { kind: 'step-prompt'; id: string; origin: StepPromptOrigin; raw: string }
  | {
      kind: 'fail';
      label: string;
      labelVars?: Record<string, string | number>;
      body: string;
      bodyVars?: Record<string, string | number>;
      schedule?: { key: string; vars: Record<string, string | number> };
      raw: string;
      facts?: FailFacts;
      autoRetry?: boolean;
      id?: string;
      createdAt?: number;
    }
  | {
      kind: 'question';
      id: string;
      requestId: string;
      status: 'pending' | 'answered' | 'cancelled';
      questions: {
        header: string;
        question: string;
        options: {
          label: string;
          description?: string;
          recommended?: boolean;
          decision?: ApprovalDecision;
        }[];
        multiSelect?: boolean;
      }[];
      answers: { header: string; choices?: string[]; text?: string }[] | null;
    }
  | {
      kind: 'review';
      createdAt?: number;
      conclusion: string;
      findings: ReviewFinding[];
      extractionError?: string;
      id?: string;
    }
  | {
      kind: 'verify';
      createdAt?: number;
      passed: boolean;
      conclusion: string;
      evidence: { path: string; note?: string }[];
      extractionError?: string;
      id?: string;
    }
  | { kind: 'report'; markdown: string; id?: string; attachmentId?: string; createdAt?: number }
  | {
      kind: 'thinking';
      text: string;
      id?: string;
    }
  | { kind: 'agent-todo'; id?: string; items: AgentTodoItem[]; backgroundRunning?: number }
  | { kind: 'bg-tasks'; buildId: string; tasks: BackgroundTaskView[] };

export interface ReviewFinding {
  id: string;
  severity: 'blocking' | 'suggestion' | 'info';
  summary: string;
  description?: string;
  file?: string;
  line?: number;
  suggestion?: string;
}

export interface RobotPara {
  segments: DocSegment[];
  quote?: boolean;
  ordinal?: number;
  bullet?: boolean;
}

export interface RobotFooter {
  seconds?: number;
}

export interface DiffFile {
  path: string;
  added: number;
  removed?: number;
  hunks: DiffHunk[];
  fullContent?: string;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface DiffLine {
  kind: 'context' | 'add' | 'del' | 'marker';
  text: string;
  oldNo?: number;
  newNo?: number;
}

export interface ChangesContent {
  files: DiffFile[];
  expanded: boolean;
}

export interface DetailContent {
  transcript: TranscriptItem[];
  doc?: DocBlock[];
  changes?: ChangesContent;
  userMenuOpen?: boolean;
  usage?: { rows: TokenUsage[]; machines: string[] };
}

export interface ChiefSegment {
  text: string;
  code?: boolean;
  todo?: number;
  strong?: boolean;
}

export interface QueueWait {
  kind: 'no-computer' | 'machine-offline';
  machine?: string;
  stepId?: string;
  lockReason?: 'active-session' | 'local-project' | 'explicit-pin' | 'host-subscription';
}

export type ChiefStreamItem =
  | (ThreadReportContent & { id: string; projectId?: string | null })
  | (ThreadMessageContent & { id: string; projectId?: string | null })
  | {
      kind: 'note';
      text: string;
      key?: ServerTextKey;
      vars?: Record<string, string>;
      id?: string;
      machineName?: string;
      machineFallback?: { fromId: string; toId: string };
    }
  | {
      kind: 'error';
      text: string;
      error?: Omit<ChiefTurnErrorContent, 'kind'>;
      id?: string;
      createdAt?: number;
    }
  | { kind: 'handoff'; todoId: string; id?: string }
  | { kind: 'report-ack'; id: string; todoId: string; buildId: string }
  | { kind: 'browser-entry'; id: string; url: string }
  | { kind: 'own-browser-setup'; id: string; setup: OwnBrowserSetup }
  | {
      kind: 'takeover';
      id: string;
      reason: string;
      startedAt: number | null;
      endedAt: number | null;
      outcome: 'waiting' | 'handed-back' | 'not-done';
    }
  | {
      kind: 'secret-request';
      id: string;
      name: string;
      scope: 'team' | 'project';
      projectId: string | null;
      description: string;
      outcome: 'waiting' | 'saved' | 'cancelled' | 'failed';
    }
  | {
      kind: 'task-card';
      todoId: string;
      id: string;
      projectId: string | null;
      seq: number | null;
      title: string | null;
    }
  | {
      kind: 'task-failure';
      id: string;
      todoId: string;
      title?: string;
      summary: string;
      detail?: string;
      runId?: string;
      createdAt?: number;
    }
  | {
      kind: 'question';
      id?: string;
      requestId: string;
      status: 'pending' | 'answered' | 'cancelled';
      questions: {
        header: string;
        question: string;
        options: {
          label: string;
          description?: string;
          recommended?: boolean;
          decision?: ApprovalDecision;
        }[];
        multiSelect?: boolean;
      }[];
      answers: { header: string; choices?: string[]; text?: string }[] | null;
      cancelReason?: string;
      todoId?: string;
      forwardedTodoId?: string;
      createdAt?: number;
    }
  | {
      kind: 'user';
      text: string;
      id?: string;
      markdown?: string;
      pending?: 'steering' | 'queued' | 'held';
      delivery?: 'sending' | 'failed';
      outboxKey?: string;
      at?: string;
      createdAt?: number;
      projectId?: string | null;
      channel?: ImPlatform;
    }
  | {
      kind: 'stopped';
      todos: { id: string; seq: number; title: string }[];
      id?: string;
      createdAt?: number;
    }
  | {
      kind: 'compaction';
      id: string;
      createdAt?: number;
    }
  | {
      kind: 'robot';
      paragraphs?: ChiefSegment[][];
      bullets?: ChiefSegment[][];
      markdown?: string;
      plain?: { key: string; vars: Record<string, string> };
      seconds: string;
      tools?: ChiefToolRow[];
      id?: string;
      createdAt?: number;
      workspaceFileLinks?: true;
      workspaceFilePaths?: string[];
      fallbackModel?: string;
      machineIds?: string[];
      projectId?: string | null;
      report?: { todoId: string; buildId: string };
    }
  | {
      kind: 'thinking';
      text: string;
      id?: string;
    }
  | {
      /** One record of a worker's own work (thinking, a tool call, a question or approval it raised). */
      kind: 'step';
      id: string;
      step: OarStreamDisplayItem;
      createdAt?: number;
    }
  | {
      kind: 'chat-block';
      id: string;
      tool: 'diff' | 'chart';
      state: 'pending' | 'ready' | 'failed';
      block?: ChatBlockResult;
      path?: string;
    }
  | {
      kind: 'memory-receipt';
      id: string;
      memoryId: string | null;
      file: string;
      summary: string;
      action: 'save' | 'update';
      previousContent?: string;
    }
  | {
      kind: 'runner-offline';
      id: string;
      notice: RunnerOfflineContent;
    }
  | {
      kind: 'streaming';
      seconds?: number;
      startedAt?: number;
      label: string;
      text?: string;
      tools?: ChiefToolRow[];
      labelVars?: Record<string, string | number>;
      signalAt?: number;
      blocked?: true;
      blockedKind?: StepQueueBlocked['kind'];
      queueWait?: QueueWait;
    };

export interface ChiefSubagentInfo {
  label: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'timed_out' | 'aborted';
  toolCalls: number;
  lastTool?: string;
  partial?: boolean;
  durationMs?: number;
}

export interface ChiefToolRow {
  label: string;
  seconds?: number;
  error?: boolean;
  running?: boolean;
  subagent?: ChiefSubagentInfo;
}

export interface ChiefThreadRef {
  title: string;
  active?: boolean;
}

export interface ModelOption {
  runtime: string;
  provider: string;
  machineId?: string;
  providerLabel: string;
  modelId: string;
  modelName: string;
  liveness?: 'alive' | 'dead' | 'unknown';
  updateRequired?: { runtime: string; current: string; required: string };
  thinkingLevels?: readonly ThinkingLevel[];
  thinkingDefault?: ThinkingLevel;
  coordinatorThinkingLevels?: readonly ThinkingLevel[];
  coordinatorThinkingDefault?: ThinkingLevel;
}

export interface ChiefContextUsage {
  tokens: number;
  contextWindow: number;
  compactAt?: number;
  resume?: 'warm' | 'cold' | 'compacted' | 'idle';
  resumeExpiresAt?: number;
  cache?: { read: number; write: number; input: number };
}

export interface ChiefContent {
  bound: boolean;
  modelSlot?: string;
  agent?: { id?: string; displayName: string; avatarUrl: string | null };
  modelProvider?: string | null;
  threadTitle: string;
  threadId?: string;
  threads?: ChiefThreadRef[];
  draft?: string;
  stream?: ChiefStreamItem[];
  streamAt?: number[];
  running?: boolean;
  runningTool?: string;
  waitingTurn?: { messageId: string };
  noRunningTurn?: boolean;
  waitingRerun?: boolean;
  outage?: ChiefOutage;
  outageMachines?: string[];
  hasEarlier?: boolean;
  quickReplies?: string[];
  context?: ChiefContextUsage;
  composerFiles?: ComposerFileSeed[];
}

export interface ComposerFileSeed {
  name: string;
  state: 'ready' | 'uploading' | 'error';
  errorReason?: string;
}

export function todoFailureFields(w: {
  retry?: TodoRecord['retry'];
  missingCommand?: string | null;
  failureClass?: string | null;
  failureMessage?: string | null;
  failureReason?: string | null;
  verified?: TodoRecord['verified'];
}): Partial<
  Pick<
    TodoRecord,
    'retry' | 'missingCommand' | 'failureClass' | 'failureMessage' | 'failureReason' | 'verified'
  >
> {
  return {
    ...(w.retry !== undefined ? { retry: w.retry } : {}),
    ...(w.missingCommand != null ? { missingCommand: w.missingCommand } : {}),
    ...(w.failureClass != null ? { failureClass: w.failureClass } : {}),
    ...(w.failureMessage != null ? { failureMessage: w.failureMessage } : {}),
    ...(w.failureReason != null ? { failureReason: w.failureReason } : {}),
    ...(w.verified !== undefined ? { verified: w.verified } : {}),
  };
}
