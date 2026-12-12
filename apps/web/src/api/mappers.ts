import type {
  ApprovalDecision,
  ChiefGetResponse,
  ChiefModelFallbackReason,
  ChiefPendingMessage,
  ChiefThread,
  ChiefTurnErrorContent,
  MachineRecord,
  McpServerRecord,
  ModelSource,
  ModelSourceRuntime,
  SkillRecord,
  StepActivity,
  StepQueueBlocked,
  StepQueueInfo,
  TodoWaitingOn,
  ToolCallRecord,
  UsageCost,
  ScheduleRecord as WireSchedule,
  TodoRecord as WireTodo,
} from '@cairn/shared';
import {
  ACCOUNT_VENDOR_NAMES,
  ASK_USER_QUESTION_KIND,
  accountSwitchedContentSchema,
  askUserQuestionContentSchema,
  CHIEF_TURN_ERROR_KIND,
  COMPACTION_ROW_KIND,
  chatBlockSchema,
  chiefDigestContentSchema,
  chiefModelFallbackContentSchema,
  chiefModelRestoredContentSchema,
  chiefNoticeContentSchema,
  chiefTurnErrorContentSchema,
  chiefTurnMachineContentSchema,
  chiefTurnStoppedContentSchema,
  coordinatorStepOfSourceId,
  derivePlaceholderTitle,
  extractPlainMessageText,
  formatModelDisplayName,
  imPlatformOfTranscriptRow,
  imTranscriptRowId,
  isChannelGreetingPrompt,
  isChiefPromptEcho,
  isOwnComputerTool,
  isSilentWakePrompt,
  liveQuickReplies,
  MODEL_SOURCE_RUNTIME_LABELS,
  OWN_BROWSER_TOOL,
  ownBrowserSetupOf,
  PLACEHOLDER_TITLE_FALLBACK,
  quickRepliesContentSchema,
  REQUEST_SECRET_TOOL,
  RUNNER_OS_LABELS,
  replyQuoteText,
  reportAckContentSchema,
  runnerOfflineContentSchema,
  runtimeUpdateRequired,
  SECRET_REQUEST_CANCELLED,
  SECRET_REQUEST_SAVED_PREFIX,
  SHOW_CHART_TOOL,
  SHOW_DIFF_TOOL,
  STALL_TEXT_KEYS,
  SUBAGENT_TOOL_NAME,
  SUGGEST_REPLIES_TOOL_NAME,
  stallNoticeSchema,
  subagentLabelOf,
  subagentLiveProgressSchema,
  subagentToolResultSchema,
  TAKEOVER_HANDED_BACK,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
  type TranscriptUserOrigin,
  type TurnErrorKind,
  threadMessageContentSchema,
  threadReportContentSchema,
  toolResultText,
  toolResultValue,
  turnErrorKind,
  unwrapCairnToolCall,
  visibleChiefMessageText,
} from '@cairn/shared';
import { relativeTime } from '../board/rel-time.js';
import { formatRetryWhen } from '../board/retry-copy.js';
import type {
  ChiefContent,
  ChiefContextUsage,
  ChiefStreamItem,
  ChiefSubagentInfo,
  ChiefToolRow,
  ScheduleRecord as DisplaySchedule,
  TodoRecord as DisplayTodo,
  MachineRow,
  McpRow,
  ModelOption,
  SkillRow,
  UsageCostContent,
} from '../fixtures/records.js';
import { formatClockTime } from '../lib/date-format.js';
import { activityLabel } from './activity.js';
import type { MachineProvider } from './claude-accounts.js';

const FALLBACK_NOTE_TEXT: Record<ChiefModelFallbackReason, string> = {
  quota: '主模型 {from} 额度用完，这轮改用 {to}',
  model_unavailable: '主模型 {from} 不再可用，这轮改用 {to}',
  auth: '主模型 {from} 认证失败，这轮改用 {to}',
  capacity: '主模型 {from} 被限流，这轮改用 {to}',
  provider_outage: '主模型 {from} 的服务暂时不可用，这轮改用 {to}',
  network: '主模型 {from} 网络不通，这轮改用 {to}',
};

const RUNNER_REFUSAL_LABELS: Partial<Record<StepQueueBlocked['kind'], string>> = {
  'runner-outdated': '排队中：{machine} 上的 Cairn 版本过旧，更新后自动继续',
  'runtime-disabled': '排队中：{machine} 上未检测到 {runtime}，安装后重启执行机',
  'model-unavailable': '排队中：{machine} 无法使用这一步的模型——在「设置 → 模型」中更换模型',
  'local-path': '排队中：本地项目只在它所在的执行机上运行，{machine} 无法运行',
  'machine-retired':
    '排队中：{machine} 已删除或注销，这一步不会改派——重新注册这台执行机，或在「设置 → 模型」中重新配置',
  'claude-rate-limited': '排队中：{machine} 的 Claude 被限流，恢复后自动继续',
  'claude-logged-out':
    '排队中：团队暂无可用的 Claude 订阅——在终端运行 claude setup-token，把 token 添加到「设置 → 模型」',
  'devin-subscription':
    '排队中：团队暂无可用的 Devin 订阅——在已登录 Devin 的电脑上运行 cat ~/.local/share/devin/credentials.toml，把完整输出添加到「设置 → 模型」',
  'antigravity-subscription':
    '排队中：团队暂无可用的 Antigravity 订阅——在执行机运行 agy acp --login 登录 Google 账号，并在「设置 → 模型」中添加 Antigravity 订阅',
  'account-switched':
    '排队中：Claude 账号已切换，这一步保留旧账号的进度——先停止，再点继续，会用新账号重新开始',
  'coordinator-provider-missing': 'Coordinator 规则使用的服务商「{name}」尚未添加',
  'coordinator-provider-no-key': 'Coordinator 规则用的服务商「{name}」没有 API key',
  'no-computer': '等待可用的电脑',
  'server-updating': '排队中：Cairn 正在更新，手头的任务做完后自动开始',
  'github-push-missing':
    '排队中：{machine} 无法推送到该 GitHub 仓库——在 {machine} 上运行 gh auth login 登录 GitHub，或确认该账号有仓库写权限',
};

const UNNAMED_RUNNER_REFUSAL_LABELS: Partial<Record<StepQueueBlocked['kind'], string>> = {
  'runner-outdated': '排队中：执行机上的 Cairn 版本过旧，更新后自动继续',
  'runtime-disabled': '排队中：执行机上未检测到 {runtime}，安装后重启执行机',
  'model-unavailable': '排队中：执行机无法使用这一步的模型——在「设置 → 模型」中更换模型',
  'local-path': '排队中：本地项目只在它所在的执行机上运行，这台执行机无法运行',
  'machine-retired':
    '排队中：这一步绑定的执行机已删除或注销，不会改派到其他执行机——重新注册那台执行机，或在「设置 → 模型」中重新配置',
  'claude-rate-limited': '排队中：执行机上的 Claude 被限流，恢复后自动继续',
  'claude-logged-out':
    '排队中：团队暂无可用的 Claude 订阅——在终端运行 claude setup-token，把 token 添加到「设置 → 模型」',
  'devin-subscription':
    '排队中：团队暂无可用的 Devin 订阅——在已登录 Devin 的电脑上运行 cat ~/.local/share/devin/credentials.toml，把完整输出添加到「设置 → 模型」',
  'antigravity-subscription':
    '排队中：团队暂无可用的 Antigravity 订阅——在执行机运行 agy acp --login 登录 Google 账号，并在「设置 → 模型」中添加 Antigravity 订阅',
  'github-push-missing':
    '排队中：没有在线执行机可推送到该 GitHub 仓库——在执行机上运行 gh auth login 登录 GitHub，或确认该账号有仓库写权限',
  'server-updating': '排队中：Cairn 正在更新，手头的任务做完后自动开始',
};

type StepWait = Pick<StepQueueInfo, 'hold' | 'waitingFor' | 'blocked'>;

const HOLD_LABELS: Record<NonNullable<StepQueueInfo['hold']>['reason'], string> = {
  quota: '额度用完 · {time} 恢复',
  'github-lookup': '等待 GitHub 仓库查询 · {time} 重试',
};

function queueLabel(queue: StepWait): {
  label: string;
  vars: Record<string, string | number>;
} | null {
  if (queue.hold != null) {
    return {
      label: HOLD_LABELS[queue.hold.reason],
      vars: { time: formatRetryWhen(queue.hold.retryAt) },
    };
  }
  const blocked = queue.blocked;
  if (blocked === undefined || blocked.kind === 'machine-offline') return null;
  if (blocked.kind === 'blocked-by') {
    const deadEnd = blocked.deadEnd ?? [];
    if (deadEnd.length > 0)
      return {
        label: '前置任务失败：{title}',
        vars: { title: deadEnd[0] ?? '' },
      };
    const titles = blocked.missing;
    if (titles.length === 1) return { label: '等「{title}」', vars: { title: titles[0] ?? '' } };
    if (titles.length > 1) return { label: '等 {n} 个任务', vars: { n: titles.length } };
    return { label: '等前置任务完成', vars: {} };
  }
  if (blocked.kind === 'capability-missing') {
    return blocked.platform !== undefined && queue.waitingFor == null
      ? {
          label: '排队中：暂无 {platform} 执行机 · 需要 {platform}',
          vars: { platform: RUNNER_OS_LABELS[blocked.platform] },
        }
      : {
          label: '排队中：没有执行机满足能力要求（缺 {missing}）——装齐后下一拍心跳即解锁',
          vars: { missing: blocked.missing.join('、') },
        };
  }
  const refusal =
    (queue.waitingFor == null ? UNNAMED_RUNNER_REFUSAL_LABELS[blocked.kind] : undefined) ??
    RUNNER_REFUSAL_LABELS[blocked.kind];
  if (refusal === undefined) return null;
  return {
    label: refusal,
    vars: {
      machine: queue.waitingFor?.name ?? '',
      runtime: blocked.missing.join('、'),
      name: blocked.missing.join('、'),
    },
  };
}

export function todoWaitLabel(wait: TodoWaitingOn): {
  label: string;
  vars: Record<string, string | number>;
} {
  const waitingFor = wait.waitingFor ?? null;
  const blocked = wait.blocked;
  const label =
    wait.on !== 'machine'
      ? queueLabel({ waitingFor, hold: { reason: wait.on, retryAt: wait.retryAt ?? Date.now() } })
      : blocked !== undefined && blocked.kind !== 'machine-offline'
        ? queueLabel({ waitingFor, blocked })
        : waitingFor !== null
          ? { label: '等 {machine} 上线', vars: { machine: waitingFor.name } }
          : null;
  return label ?? { label: '等默认执行机上线', vars: {} };
}

function connectingLine(queue: StepQueueInfo): {
  label: string;
  vars?: Record<string, string | number>;
  blocked: boolean;
} {
  const reason = queueLabel(queue);
  if (reason !== null) return { ...reason, blocked: queue.blocked != null };
  return queue.waitingFor != null
    ? { label: '正在连接 {machine}…', vars: { machine: queue.waitingFor.name }, blocked: false }
    : { label: '处理中…', blocked: false };
}

export interface MessageRow {
  id: string;
  role: 'system' | 'user' | 'assistant';
  content: unknown;
  createdAt: number;
  actor?: string | null;
  origin?: TranscriptUserOrigin | null;
  projectId?: string | null;
  clientMessageId?: string | null;
  workspaceFileLinks?: true;
  workspaceFilePaths?: string[];
}

function fileLinks(row: MessageRow): { workspaceFileLinks?: true; workspaceFilePaths?: string[] } {
  return row.role === 'assistant' && row.workspaceFileLinks === true
    ? {
        workspaceFileLinks: true,
        ...(row.workspaceFilePaths === undefined
          ? {}
          : { workspaceFilePaths: row.workspaceFilePaths }),
      }
    : {};
}

function rowProject(row: MessageRow): { projectId?: string | null } {
  return row.projectId === undefined ? {} : { projectId: row.projectId };
}

export function shownTaskTitle(title: string, ownerWords?: string): string {
  if (replyQuoteText(title) === title) return title;
  return (
    derivePlaceholderTitle(ownerWords ?? '') ||
    derivePlaceholderTitle(title) ||
    PLACEHOLDER_TITLE_FALLBACK
  );
}

export function threadContextOf(source: unknown): ChiefContextUsage | null {
  if (source == null || typeof source !== 'object') return null;
  const context = (source as { context?: unknown }).context;
  if (context == null || typeof context !== 'object') return null;
  const { tokens, contextWindow, compactAt, resumeExpiresAt, cache } = context as {
    tokens?: unknown;
    contextWindow?: unknown;
    compactAt?: unknown;
    resumeExpiresAt?: unknown;
    cache?: ChiefContextUsage['cache'];
  };
  if (typeof tokens !== 'number' || typeof contextWindow !== 'number') return null;
  if (!Number.isFinite(tokens) || !Number.isFinite(contextWindow) || contextWindow <= 0)
    return null;
  return {
    tokens,
    contextWindow,
    ...(typeof compactAt === 'number' && Number.isFinite(compactAt) && compactAt > 0
      ? { compactAt }
      : {}),
    ...(typeof resumeExpiresAt === 'number' && Number.isFinite(resumeExpiresAt)
      ? { resumeExpiresAt }
      : {}),
    ...(cache != null ? { cache } : {}),
  };
}

export function toDisplayTodo(w: WireTodo): DisplayTodo {
  return {
    id: w.id,
    teamId: w.teamId,
    projectId: w.projectId,
    title: shownTaskTitle(
      w.title,
      w.request?.segments[0]?.context?.messages.find((message) => message.role === 'user')?.text ??
        w.request?.segments[0]?.text,
    ),
    spec: w.spec,
    ...(w.request !== undefined ? { request: w.request } : {}),
    phase: w.phase,
    phaseAt: w.phaseAt,
    archivedAt: w.archivedAt ?? null,
    seqNum: w.seqNum,
    orderIndex: w.orderIndex,
    githubLabelIds: w.githubLabelIds ?? [],
    assignment: null,
    agent: null,
    latestBuildId: w.latestBuildId,
    lastRunAt: w.lastRunAt,
    hasChanges: w.hasChanges,
    hasPlan: w.hasPlan,
    buildHistory: w.buildHistory,
    sourceTodo: w.sourceTodo,
    ...(w.blockedBy != null && w.blockedBy.length > 0 ? { blockedBy: w.blockedBy } : {}),
    v: w.v,
    chiefCreated: w.sourceBuildId !== null,
    waitingOn: w.waitingOn ?? undefined,
    quotaWait: w.quotaWait ?? null,
    ...(w.retry !== undefined ? { retry: w.retry } : {}),
    ...(w.missingCommand != null ? { missingCommand: w.missingCommand } : {}),
    sourceKind: w.sourceKind,
    sourceRef: w.sourceRef,
    usageCost: w.usageCost,
    context: threadContextOf(w),
    owner: w.owner,
    output: w.output,
    section: w.section ?? null,
    ...(w.verified !== undefined ? { verified: w.verified } : {}),
    ...(w.deliverables !== undefined
      ? {
          deliverables: w.deliverables,
          ...(w.deliverables.items[0] !== undefined
            ? { madeKind: w.deliverables.items[0].kind }
            : {}),
        }
      : {}),
    ...(w.routeOverride !== undefined ? { routeOverride: w.routeOverride } : {}),
    ...(w.ship != null ? { ship: w.ship } : {}),
  };
}

export function cacheHitShare(usage: {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}): number | null {
  const total = usage.input + usage.cacheRead + usage.cacheWrite;
  return total === 0 ? null : usage.cacheRead / total;
}

function scaledTokens(n: number, divisor: number): string {
  return (n / divisor).toFixed(1).replace(/\.0$/, '');
}

export function formatTokens(n: number): string {
  const value = Math.round(n);
  if (value >= 999_950_000) return `${scaledTokens(value, 1_000_000_000)}B`;
  if (value >= 999_950) return `${scaledTokens(value, 1_000_000)}M`;
  if (value >= 1_000) return `${scaledTokens(value, 1_000)}k`;
  return String(value);
}

export function formatUsd(n: number): string {
  return n > 0 && n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`;
}

export function usageCostKnown(cost: UsageCost): boolean {
  if (cost.priced === false) return false;
  if (cost.priced === true) return true;
  return cost.total > 0;
}

export function mapUsageCost(cost: UsageCost | undefined): UsageCostContent | null {
  if (cost === undefined || !usageCostKnown(cost)) return null;
  const split = cost.input + cost.output + cost.cacheRead + cost.cacheWrite > 0 || cost.total === 0;
  return {
    total: formatUsd(cost.total),
    cacheRead: split ? formatUsd(cost.cacheRead) : '—',
    input: split ? formatUsd(cost.input + cost.cacheWrite) : '—',
    output: split ? formatUsd(cost.output) : '—',
  };
}

export function clockTime(ms: number): string {
  return formatClockTime(ms, 'zh');
}

export function textOfContent(content: unknown): string {
  return extractPlainMessageText(content);
}

export function thinkingOfContent(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  let sawText = false;
  const parts: string[] = [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    const b = block as { type?: string; text?: string; thinking?: string };
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '') sawText = true;
    if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim() !== '') {
      parts.push(b.thinking);
    }
  }
  if (sawText || parts.length === 0) return null;
  return parts.join('');
}

export function toolCallOfContent(content: unknown): ToolCallRecord | null {
  if (content !== null && typeof content === 'object' && !Array.isArray(content)) {
    const c = content as { kind?: string; call?: ToolCallRecord };
    if (c.kind === 'toolcall' && c.call) return c.call;
  }
  return null;
}

function systemKindOf(content: unknown): string | null {
  if (typeof content === 'string') {
    try {
      const parsed = JSON.parse(content) as { kind?: string };
      return typeof parsed?.kind === 'string' ? parsed.kind : null;
    } catch {
      return null;
    }
  }
  if (content !== null && typeof content === 'object' && 'kind' in content) {
    const kind = (content as { kind?: unknown }).kind;
    return typeof kind === 'string' ? kind : null;
  }
  return null;
}

export function pillOf(call: ToolCallRecord): string {
  const args = (call.arguments ?? {}) as Record<string, unknown>;
  const primary =
    typeof args.file_path === 'string'
      ? args.file_path
      : typeof args.path === 'string'
        ? args.path
        : typeof args.command === 'string'
          ? args.command
          : '';
  return primary === '' ? call.name : `${call.name} ${primary}`;
}

export function runtimeUpdatePlain(
  raw: string,
): { key: string; vars: Record<string, string> } | null {
  const update = runtimeUpdateRequired(raw);
  if (update === null) return null;
  const vars = {
    runtime: update.runtime ?? 'Claude Code',
    current: update.current ?? '',
    required: update.required,
  };
  return {
    key:
      update.current === null
        ? '这个模型需要 {runtime} {required} 或更新的版本'
        : 'Cairn 自带的 {runtime} {current} 太旧，这个模型需要 {required} 或更新的版本',
    vars,
  };
}

export function mapSchedules(rows: WireSchedule[]): DisplaySchedule[] {
  return rows.map((r) => ({
    id: r.id,
    teamId: r.teamId,
    projectId: r.projectId,
    todoId: r.todoId,
    chiefThreadId: r.chiefThreadId ?? null,
    kind: r.kind,
    cron: r.cron,
    prompt: r.prompt,
    at: r.at,
    tz: r.tz,
    nextRunAt: r.nextRunAt ?? 0,
    lastRunAt: r.lastRunAt,
    lastRunStatus: r.lastRunStatus,
    lastRunError: r.lastRunError,
    triggerSpec: r.triggerSpec as WireSchedule['triggerSpec'],
    webhookMasked: r.webhookMasked,
    webhookLastUsedAt: r.webhookLastUsedAt,
    missedRunWindowMs: r.missedRunWindowMs,
    createdAt: r.createdAt,
    createdBy: r.createdBy,
    enabled: r.enabled,
    pausedReason: r.pausedReason,
    precheckCommand: r.precheckCommand,
    precheckTimeoutMs: r.precheckTimeoutMs,
    consecutiveFailures: r.consecutiveFailures,
    retryCount: r.retryCount,
    lastTriggerKey: r.lastTriggerKey,
    lastPrecheckAt: r.lastPrecheckAt,
    lastPrecheckExitCode: r.lastPrecheckExitCode,
    lastPrecheckError: r.lastPrecheckError,
    todo: r.todo,
    thread: r.thread ?? null,
  }));
}

export function mapMachines(
  rows: (MachineRecord & { providers?: MachineProvider[] })[],
): MachineRow[] {
  const local = rows.filter((m) => m.kind === 'local');
  const attached = rows.filter((m) => m.kind !== 'local');
  return [...local, ...attached].map((m) => {
    const cliVersion = m.latestCliVersion ?? m.capabilities?.runnerReleaseVersion;
    return {
      id: m.id,
      kind: m.kind,
      name: m.name,
      ...(m.hostname !== undefined ? { hostname: m.hostname } : {}),
      online: m.online,
      ...(m.lastSeenAt !== undefined ? { lastSeenAt: m.lastSeenAt } : {}),
      ...(cliVersion != null && cliVersion !== '' ? { cliVersion } : {}),
      enabledRuntimes: m.enabledRuntimes,
      ...(m.runningSteps !== undefined ? { runningSteps: m.runningSteps } : {}),
      ...(m.capabilities !== undefined ? { capabilities: m.capabilities } : {}),
      ...(m.claudeLogin !== undefined ? { claudeLogin: m.claudeLogin } : {}),
      ...(m.providers !== undefined ? { providers: m.providers } : {}),
    };
  });
}

export function mapSkills(rows: SkillRecord[]): SkillRow[] {
  return rows.map((s) => ({
    name: s.name,
    description: s.description ?? '',
    ...(s.computerName !== undefined ? { computerName: s.computerName } : {}),
    ...(s.source !== undefined ? { source: s.source } : {}),
    ...(s.lifecycle !== undefined ? { lifecycle: s.lifecycle } : {}),
  }));
}

export function mapMcpServers(rows: McpServerRecord[], now: number): McpRow[] {
  return rows.map((m) => ({
    name: m.label,
    kind: m.transport === 'http' ? 'HTTP' : 'stdio',
    url: m.transport === 'http' ? m.url : m.slug,
    ago: relativeTime(m.createdAt, now),
  }));
}

export const RUNTIME_LABELS: Record<ModelSourceRuntime, string> = MODEL_SOURCE_RUNTIME_LABELS;

export function toThinkingLevelDisplay(
  value: string | null,
  levels: readonly string[],
): string | null {
  return value !== null && levels.includes(value) ? value : null;
}

function thinkingOf(
  m: ModelSource['models'][number],
): Pick<
  ModelOption,
  'thinkingLevels' | 'thinkingDefault' | 'coordinatorThinkingLevels' | 'coordinatorThinkingDefault'
> {
  const inServer = m.inServerThinkingLevels !== undefined;
  const coordinatorLevels = inServer ? m.inServerThinkingLevels : m.thinkingLevels;
  const coordinatorDefault = inServer ? m.inServerThinkingDefault : m.thinkingDefault;
  return {
    ...(m.thinkingLevels !== undefined ? { thinkingLevels: m.thinkingLevels } : {}),
    ...(m.thinkingDefault !== undefined ? { thinkingDefault: m.thinkingDefault } : {}),
    ...(coordinatorLevels !== undefined ? { coordinatorThinkingLevels: coordinatorLevels } : {}),
    ...(coordinatorDefault !== undefined ? { coordinatorThinkingDefault: coordinatorDefault } : {}),
  };
}

export function toModelOptions(all: ModelSource[]): ModelOption[] {
  const sources = all.filter((source) => source.runnable !== false);
  const keyOf = (source: ModelSource, id: string) => {
    const provider = source.provider ?? source.runtime;
    return source.runtime === 'claude-code' && source.machineId !== undefined
      ? `${provider}/${source.machineId}/${id}`
      : `${provider}/${id}`;
  };
  const livenessByKey = new Map<string, 'alive' | 'dead' | 'unknown'>();
  for (const source of sources) {
    for (const m of source.models) {
      if (m.id === '') continue;
      const lv = m.liveness ?? 'unknown';
      const key = keyOf(source, m.id);
      const prev = livenessByKey.get(key);
      if (prev === undefined || (lv === 'dead' && prev !== 'dead')) {
        livenessByKey.set(key, lv);
      }
    }
  }
  const options: ModelOption[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const provider = source.provider ?? source.runtime;
    const providerLabel =
      source.providerLabel || (RUNTIME_LABELS[source.runtime] ?? source.runtime);
    for (const m of source.models) {
      if (m.id === '') continue;
      const key = keyOf(source, m.id);
      if (seen.has(key)) continue;
      seen.add(key);
      const lv = livenessByKey.get(key);
      options.push({
        runtime: source.runtime,
        provider,
        providerLabel,
        modelId: m.id,
        modelName: m.name,
        ...(source.machineId !== undefined ? { machineId: source.machineId } : {}),
        ...(lv !== undefined && lv !== 'unknown' ? { liveness: lv } : {}),
        ...(m.updateRequired !== undefined ? { updateRequired: m.updateRequired } : {}),
        ...thinkingOf(m),
      });
    }
  }
  return options;
}

export type TurnErrorFacts = Omit<ChiefTurnErrorContent, 'kind'>;

export type TurnFailureAction =
  | 'update'
  | 'retry'
  | 'continue'
  | 'swap'
  | 'pick'
  | 'provider'
  | 'key'
  | 'settings';

export interface TurnErrorCopy {
  kind: TurnErrorKind;
  title: string;
  why: string;
  vars: Record<string, string>;
  actions: TurnFailureAction[];
}

export function turnErrorCopy(error: TurnErrorFacts, onMac: boolean): TurnErrorCopy {
  const kind = turnErrorKind(error.message, error.failureCode);
  const named = error.provider !== undefined;
  const vars: Record<string, string> = {
    provider: error.provider ?? '',
    model: error.model ?? '',
    minutes: String(Math.round((error.elapsedMs ?? 0) / 60_000)),
    seconds: String(Math.max(1, Math.round((error.waitMs ?? 60_000) / 1000))),
  };
  const copy = (title: string, why: string, actions: TurnFailureAction[]): TurnErrorCopy => ({
    kind,
    title,
    why,
    vars,
    actions,
  });
  switch (kind) {
    case 'workspace-wait':
      return copy(
        '另一个对话占用了这个工作区',
        '这条消息等了 {seconds} 秒，工作区仍然被另一个对话占用。等它完成后重新发送这条消息即可。',
        ['retry'],
      );
    case 'timeout':
      return copy(
        '模型响应超时',
        (error.elapsedMs ?? 0) < 60_000
          ? '模型没有响应，本轮已停止。通常是服务商响应慢，重试即可；频繁出现时，请为 Coordinator 更换模型。'
          : named && error.model !== undefined
            ? '{model}（{provider}）{minutes} 分钟没有响应，本轮已停止。通常是服务商响应慢，重试即可；频繁出现时，请为 Coordinator 更换模型。'
            : '模型 {minutes} 分钟没有响应，本轮已停止。通常是服务商响应慢，重试即可；频繁出现时，请为 Coordinator 更换模型。',
        ['retry', 'swap'],
      );
    case 'connect':
      return copy(
        '无法连接服务商',
        named
          ? onMac
            ? 'Cairn 无法连接 {provider}。可能是地址填写有误、网络或代理不可用，或本地模型未启动。模型在这台 Mac 或局域网里时，还需在「系统设置 → 隐私与安全性 → 本地网络」里打开 Cairn。'
            : 'Cairn 无法连接 {provider}。可能是地址填写有误、网络或代理不可用，或本地模型未启动。'
          : onMac
            ? '可能是地址填写有误、网络或代理不可用，或本地模型未启动。模型在这台 Mac 或局域网里时，还需在「系统设置 → 隐私与安全性 → 本地网络」里打开 Cairn。'
            : '可能是地址填写有误、网络或代理不可用，或本地模型未启动。',
        ['provider', 'retry'],
      );
    case 'key':
      return copy(
        named ? '{provider} 不接受这个 API key' : '服务商不接受这个 API key',
        'API key 填写有误或已失效。请重新填写后重试。',
        ['key', 'retry'],
      );
    case 'quota':
      return copy(
        named ? '{provider} 的额度用完了' : '模型额度用完了',
        '这个账号的额度已用完。请充值或等待额度恢复后重试，或为 Coordinator 更换模型。',
        ['swap', 'retry'],
      );
    case 'busy':
      return copy(
        named ? '{provider} 当前繁忙' : '服务商当前繁忙',
        '这与你的设置无关。稍后重试，或为 Coordinator 更换模型。',
        ['retry', 'swap'],
      );
    case 'model':
      return copy(
        error.model !== undefined ? '{model} 不可用' : '这个模型不可用',
        '服务商已下线这个模型，或这个账号无法使用它。请为 Coordinator 更换一个可用的模型。',
        ['swap'],
      );
    case 'context':
      return copy(
        '对话太长，模型读不下了',
        '这段对话超过了模型可读取的长度，自动压缩后仍然超出。请更换上下文更长的模型后重试。',
        ['swap', 'retry'],
      );
    case 'provider':
      return copy(
        named ? '{provider} 这次出错了' : '服务商返回了错误',
        '服务商返回了错误，本轮未完成。请稍后重试；频繁出现时，请为 Coordinator 更换模型。',
        ['retry', 'swap'],
      );
    case 'no-model':
      return copy(
        'Coordinator 暂无可用的模型',
        'Coordinator 的模型没有选，或者它的服务商已经删掉了。选一个模型后再重试。',
        ['pick', 'retry'],
      );
    case 'runtime-no-model':
      return copy(
        '运行环境没有可用模型',
        '这个运行环境没有提供可用的模型：通常是对应的订阅账号已退出登录，或者额度、并发已用满。重新登录该运行环境，或为 Coordinator 换一个模型后重试。',
        ['swap', 'retry'],
      );
    case 'mcp-startup':
      return copy(
        'MCP 工具没有加载',
        '这个运行环境里有 MCP 服务没有启动，这一轮停下了。检查 MCP 服务和连接器后重试。',
        ['retry'],
      );
    case 'interrupted':
      return copy(
        '这一轮被打断了',
        'Cairn 在回复途中重启或断开，本轮未完成。已完成的操作不会撤回；重试会重新发送刚才的消息。',
        ['retry'],
      );
    case 'runtime-update': {
      const plain = runtimeUpdatePlain(error.message);
      Object.assign(vars, plain?.vars ?? {});
      return copy(plain?.key ?? '这个模型需要更新的 Claude Code', '更新 Cairn 后再重试。', [
        'update',
      ]);
    }
    case 'turn-limit':
      return copy(
        '这一轮的步数用完了',
        'Coordinator 连续执行了很多步仍未完成，已暂停。点击「继续」让它继续执行。',
        ['continue'],
      );
    case 'disk':
      return /^Runner error:/i.test(error.message)
        ? copy('执行机磁盘已满', 'Cairn 无法写入本轮记录。请在这台执行机上腾出磁盘空间后重试。', [
            'retry',
          ])
        : copy('磁盘空间不足', '运行环境磁盘空间不足，无法继续写入。清理对应设备空间后再重试。', [
            'retry',
          ]);
    case 'unknown':
      return copy(
        '这一轮没有完成',
        '未能识别具体原因。通常重试即可；持续出现时，点击「详情」查看原始错误。',
        ['retry', 'settings'],
      );
  }
}

export function chiefTurnErrorOfContent(content: unknown): TurnErrorFacts | null {
  if (typeof content !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    (parsed as { kind?: unknown }).kind !== CHIEF_TURN_ERROR_KIND
  ) {
    return null;
  }
  const row = chiefTurnErrorContentSchema.safeParse(parsed);
  if (!row.success) return null;
  const { kind: _kind, ...facts } = row.data;
  return facts;
}

const WATCH_PROVENANCE_PREFIX = 'watch:';

export function askQuestionOfContent(content: unknown): {
  requestId: string;
  status: 'pending' | 'answered' | 'cancelled';
  questions: {
    header: string;
    question: string;
    options: { label: string; description?: string; decision?: ApprovalDecision }[];
    multiSelect?: boolean;
  }[];
  answers: { header: string; choices?: string[]; text?: string }[] | null;
  cancelReason?: string;
  todoId?: string;
  forwardedTodoId?: string;
} | null {
  let parsed: unknown = content;
  if (typeof content === 'string') {
    try {
      parsed = JSON.parse(content);
    } catch {
      return null;
    }
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    (parsed as { kind?: unknown }).kind !== ASK_USER_QUESTION_KIND
  ) {
    return null;
  }
  const row = askUserQuestionContentSchema.safeParse(parsed);
  if (!row.success) return null;
  return {
    requestId: row.data.requestId,
    status: row.data.status,
    questions: row.data.questions,
    answers: row.data.answers,
    ...(row.data.cancelReason !== undefined ? { cancelReason: row.data.cancelReason } : {}),
    ...(row.data.provenance?.startsWith(WATCH_PROVENANCE_PREFIX)
      ? { todoId: row.data.provenance.slice(WATCH_PROVENANCE_PREFIX.length) }
      : {}),
    ...(row.data.forwardedFrom !== undefined
      ? { forwardedTodoId: row.data.forwardedFrom.todoId }
      : {}),
  };
}

function browserEntryUrlOf(call: ToolCallRecord): string | null {
  if (call.name !== 'browser_navigate' || call.isError === true) return null;
  const url = (call.arguments as { url?: unknown } | null)?.url;
  return typeof url === 'string' && url !== '' ? url : null;
}

function takeoverItemOf(call: ToolCallRecord, id: string): ChiefStreamItem {
  const args = call.arguments as { reason?: unknown } | null;
  const reason = args?.reason;
  const finished = call.result !== undefined || call.endedAt !== undefined || call.isError === true;
  const handedBack =
    finished &&
    call.isError !== true &&
    (toolResultText(call.result) ?? '').includes(TAKEOVER_HANDED_BACK);
  return {
    kind: 'takeover',
    id,
    reason: typeof reason === 'string' ? reason : '',
    startedAt: call.startedAt ?? null,
    endedAt: call.endedAt ?? null,
    outcome: !finished ? 'waiting' : handedBack ? 'handed-back' : 'not-done',
  };
}

function memoryReceiptItemOf(call: ToolCallRecord, id: string): ChiefStreamItem | null {
  if (
    (call.name !== 'save_memory' && call.name !== 'update_memory') ||
    (call.endedAt === undefined && call.result === undefined) ||
    call.isError === true
  )
    return null;
  const args = (call.arguments ?? {}) as Record<string, unknown>;
  const decoded = toolResultValue(call.result);
  const parsed =
    decoded !== null && typeof decoded === 'object' && !Array.isArray(decoded)
      ? (decoded as { id?: unknown; file?: unknown; content?: unknown })
      : null;
  const file =
    typeof parsed?.file === 'string'
      ? parsed.file
      : typeof args.file === 'string'
        ? args.file
        : 'MEMORY.md';
  const memoryId = typeof parsed?.id === 'string' ? parsed.id : null;
  const rawSnippet =
    typeof args.new_str === 'string'
      ? args.new_str
      : typeof args.content === 'string'
        ? args.content
        : typeof parsed?.content === 'string'
          ? parsed.content
          : file;
  const firstLine =
    rawSnippet
      .split('\n')
      .map((line) => line.trim().replace(/^[-*#>\s]+/, ''))
      .find((line) => line !== '') ?? file;
  const summary = firstLine.length > 56 ? `${firstLine.slice(0, 56).trimEnd()}…` : firstLine;
  const previousContent =
    call.name === 'update_memory' &&
    typeof args.old_str === 'string' &&
    typeof args.new_str === 'string' &&
    typeof parsed?.content === 'string' &&
    parsed.content.includes(args.new_str)
      ? parsed.content.replace(args.new_str, args.old_str)
      : undefined;
  return {
    kind: 'memory-receipt',
    id,
    memoryId,
    file,
    summary,
    action: call.name === 'save_memory' ? 'save' : 'update',
    ...(previousContent !== undefined ? { previousContent } : {}),
  };
}

function secretRequestItemOf(call: ToolCallRecord, id: string): ChiefStreamItem {
  const args = call.arguments as {
    name?: unknown;
    scope?: unknown;
    projectId?: unknown;
    description?: unknown;
  } | null;
  const finished = call.result !== undefined || call.endedAt !== undefined || call.isError === true;
  const text = call.isError === true ? '' : (toolResultText(call.result) ?? '');
  const projectId = typeof args?.projectId === 'string' ? args.projectId : null;
  return {
    kind: 'secret-request',
    id,
    name: typeof args?.name === 'string' ? args.name : '',
    scope: args?.scope === 'project' && projectId !== null ? 'project' : 'team',
    projectId: args?.scope === 'project' ? projectId : null,
    description: typeof args?.description === 'string' ? args.description : '',
    outcome: !finished
      ? 'waiting'
      : text.startsWith(SECRET_REQUEST_SAVED_PREFIX)
        ? 'saved'
        : text === SECRET_REQUEST_CANCELLED
          ? 'cancelled'
          : 'failed',
  };
}

function chatBlockItemOf(call: ToolCallRecord, id: string): ChiefStreamItem {
  const tool = call.name === SHOW_DIFF_TOOL ? 'diff' : 'chart';
  const finished = call.result !== undefined || call.endedAt !== undefined || call.isError === true;
  if (!finished) {
    const focus = (call.arguments as { focus?: { path?: unknown }[] } | null)?.focus?.[0]?.path;
    return {
      kind: 'chat-block',
      id,
      tool,
      state: 'pending',
      ...(typeof focus === 'string' && focus !== '' ? { path: focus } : {}),
    };
  }
  const parsed = call.isError === true ? null : toolResultValue(call.result);
  const block = chatBlockSchema.safeParse(parsed);
  return block.success
    ? { kind: 'chat-block', id, tool, state: 'ready', block: block.data }
    : { kind: 'chat-block', id, tool, state: 'failed' };
}

function handoffTodoOf(call: ToolCallRecord): string | null {
  if (call.name !== 'message_todo' || call.result === undefined || call.isError === true)
    return null;
  const todoId = (call.arguments as { todoId?: unknown } | null)?.todoId;
  return typeof todoId === 'string' && todoId !== '' ? todoId : null;
}

const TASK_CARD_TOOLS: ReadonlySet<string> = new Set(['create_todo', 'dispatch_task']);

function createdTodoOf(call: ToolCallRecord): {
  todoId: string;
  projectId: string | null;
  seq: number | null;
  title: string | null;
} | null {
  if (!TASK_CARD_TOOLS.has(call.name) || call.result === undefined || call.isError === true)
    return null;
  const result = toolResultValue(call.result) as {
    id?: unknown;
    seqNum?: unknown;
    title?: unknown;
    projectId?: unknown;
    record?: { projectId?: unknown } | null;
  } | null;
  const todoId = result?.id;
  if (typeof todoId !== 'string' || todoId === '') return null;
  const args = call.arguments as { projectId?: unknown; title?: unknown } | null;
  const resultProjectId = result?.record?.projectId ?? result?.projectId;
  const projectId = resultProjectId ?? args?.projectId;
  const title =
    typeof result?.title === 'string' && result.title !== '' ? result.title : args?.title;
  return {
    todoId,
    projectId: typeof projectId === 'string' && projectId !== '' ? projectId : null,
    seq: typeof result?.seqNum === 'number' ? result.seqNum : null,
    title: typeof title === 'string' && title !== '' ? shownTaskTitle(title) : null,
  };
}

function archivedTodoIdsOf(call: ToolCallRecord): string[] {
  if (call.name !== 'archive_todos' || call.result === undefined || call.isError === true)
    return [];
  const value = toolResultValue(call.result) as { archived?: unknown } | null;
  return Array.isArray(value?.archived)
    ? value.archived.filter((id): id is string => typeof id === 'string')
    : [];
}

function isSubagentToolName(name: string): boolean {
  return name === SUBAGENT_TOOL_NAME;
}

function subagentToolRowOf(call: ToolCallRecord): ChiefToolRow {
  const args = (call.arguments ?? {}) as { task?: unknown; label?: unknown };
  const argsLabel = subagentLabelOf(args);
  const rawResult = toolResultText(call.result)?.trim() ?? '';
  let parsedJson: unknown = null;
  if (rawResult.startsWith('{')) {
    try {
      parsedJson = JSON.parse(rawResult);
    } catch {
      parsedJson = null;
    }
  }
  const finished = subagentToolResultSchema.safeParse(parsedJson);
  if (finished.success) {
    const label =
      finished.data.label !== undefined && finished.data.label.trim() !== ''
        ? finished.data.label.trim()
        : argsLabel || SUBAGENT_TOOL_NAME;
    const subagent: ChiefSubagentInfo = {
      label,
      status: finished.data.status,
      toolCalls: finished.data.toolCalls,
      ...(finished.data.partial === true ? { partial: true } : {}),
      durationMs: finished.data.durationMs,
    };
    return {
      label,
      seconds: Math.max(0, Math.round(finished.data.durationMs / 1000)),
      ...(finished.data.status === 'failed' || call.isError === true ? { error: true } : {}),
      subagent,
    };
  }
  const live = subagentLiveProgressSchema.safeParse(parsedJson);
  if (live.success) {
    const label =
      live.data.label !== undefined && live.data.label.trim() !== ''
        ? live.data.label.trim()
        : argsLabel || SUBAGENT_TOOL_NAME;
    const ended = call.endedAt !== undefined || call.isError === true;
    const status: ChiefSubagentInfo['status'] = ended
      ? call.isError === true
        ? /abort/i.test(rawResult)
          ? 'aborted'
          : 'failed'
        : 'completed'
      : live.data.status;
    const subagent: ChiefSubagentInfo = {
      label,
      status,
      toolCalls: live.data.toolCalls,
      ...(live.data.lastTool !== undefined ? { lastTool: live.data.lastTool } : {}),
      durationMs: live.data.elapsedMs,
    };
    return {
      label,
      ...(call.startedAt !== undefined && call.endedAt !== undefined
        ? { seconds: Math.max(0, Math.round((call.endedAt - call.startedAt) / 1000)) }
        : {}),
      ...(call.isError === true ? { error: true } : {}),
      ...(!ended ? { running: true } : {}),
      subagent,
    };
  }
  const label = argsLabel || SUBAGENT_TOOL_NAME;
  const isRunning =
    call.result === undefined && call.endedAt === undefined && call.isError !== true;
  const status: ChiefSubagentInfo['status'] = isRunning
    ? 'running'
    : /abort/i.test(rawResult)
      ? 'aborted'
      : call.isError === true
        ? 'failed'
        : 'completed';
  return {
    label,
    ...(call.startedAt !== undefined && call.endedAt !== undefined
      ? { seconds: Math.max(0, Math.round((call.endedAt - call.startedAt) / 1000)) }
      : {}),
    ...(call.isError === true ? { error: true } : {}),
    ...(isRunning ? { running: true } : {}),
    subagent: { label, status, toolCalls: 0 },
  };
}

function settleToolRow(tool: ChiefToolRow): ChiefToolRow {
  const { running: _settled, ...rest } = tool;
  if (
    rest.subagent !== undefined &&
    (rest.subagent.status === 'running' || rest.subagent.status === 'queued')
  ) {
    return {
      ...rest,
      subagent: {
        ...rest.subagent,
        status: rest.error === true ? 'failed' : 'completed',
      },
    };
  }
  return rest;
}

const RAW_API_ERROR_RE = /^API Error: /;
const REPLY_ONLY_TOOL_RE = /notify_user|suggest_replies|tool_search/;

export function mapChiefStream(messages: MessageRow[]): ChiefStreamItem[] {
  return collectChiefStream(messages).items;
}

function dropThinkingOfFailedTurns(items: ChiefStreamItem[], itemsAt: number[]): void {
  const drop = new Set<number>();
  let turn: number[] = [];
  let answered = false;
  items.forEach((item, index) => {
    if (item.kind === 'user') {
      turn = [];
      answered = false;
    } else if (item.kind === 'robot') answered = true;
    else if (item.kind === 'thinking') turn.push(index);
    else if (item.kind === 'error' && !answered) for (const at of turn) drop.add(at);
  });
  for (let index = items.length - 1; index >= 0; index--) {
    if (!drop.has(index)) continue;
    items.splice(index, 1);
    itemsAt.splice(index, 1);
  }
}

function isQuickRepliesRow(m: MessageRow): boolean {
  if (m.role !== 'system' || typeof m.content !== 'string') return false;
  try {
    return quickRepliesContentSchema.safeParse(JSON.parse(m.content)).success;
  } catch {
    return false;
  }
}

function turnsAnsweringLater(
  messages: readonly MessageRow[],
  pendingIds: ReadonlyMap<string, ChiefPendingMessage['state']>,
): Map<number, number | null> {
  const turnOf = messages.map((m) =>
    m.role === 'assistant' && toolCallOfContent(m.content) === null
      ? coordinatorStepOfSourceId(m.id)
      : m.role === 'user' &&
          isChiefPromptEcho(m) &&
          m.id.startsWith(TRANSCRIPT_PROMPT_ROW_ID_PREFIX)
        ? m.id.slice(TRANSCRIPT_PROMPT_ROW_ID_PREFIX.length)
        : null,
  );
  const turnStart = new Map<string, number>();
  const nextTurnRow: (number | null)[] = [];
  let upcoming: number | null = null;
  for (let index = messages.length - 1; index >= 0; index--) {
    nextTurnRow[index] = upcoming;
    const step = turnOf[index];
    if (step == null) continue;
    upcoming = index;
    turnStart.set(step, index);
  }
  const answeredAt = new Map<number, number | null>();
  let running: string | null = null;
  for (const [index, m] of messages.entries()) {
    const step = turnOf[index];
    if (step != null) {
      running = step;
      continue;
    }
    const after = nextTurnRow[index];
    if (m.role !== 'user' || isChiefPromptEcho(m) || pendingIds.has(m.id) || after == null)
      continue;
    const platform = imPlatformOfTranscriptRow(m.id);
    const imStep = platform === null ? null : m.id.slice(imTranscriptRowId(platform, '').length);
    const own =
      imStep === null
        ? turnStart.get(m.id)
        : (turnStart.get(imStep) ?? turnStart.get(imStep.replace(/-\d+$/, '')));
    if (own !== undefined && own > index) {
      if (after < own) answeredAt.set(index, own);
    } else if (running !== null && turnOf[after] === running) answeredAt.set(index, null);
  }
  return answeredAt;
}

function collectChiefStream(
  messages: MessageRow[],
  pendingIds: ReadonlyMap<string, ChiefPendingMessage['state']> = new Map(),
  opts: { opening?: boolean } = {},
): {
  items: ChiefStreamItem[];
  itemsAt: number[];
  trailingTools: ChiefToolRow[];
  pending: ChiefStreamItem[];
  eventTurn: boolean;
  sawUser: boolean;
} {
  const items: ChiefStreamItem[] = [];
  const itemsAt: number[] = [];
  let lastAt = 0;
  const pendingById = new Map<string, ChiefStreamItem>();
  let fallback: { model: string; stepId: string } | null = null;
  let turnMachineIds: string[] = [];
  let pendingTools: ChiefToolRow[] = [];
  let pendingCards: ChiefStreamItem[] = [];
  let opening = opts.opening === true;
  let openingFailed = false;
  let openingRobots: { index: number; at: number }[] = [];
  let openingChipsAt: number | null = null;
  const flushCards = () => {
    items.push(...pendingCards);
    pendingCards = [];
  };
  const finishOpening = () => {
    if (!opening) return;
    opening = false;
    const chipsAt = openingChipsAt;
    const keep =
      !openingFailed && chipsAt !== null
        ? openingRobots.reduce<{ index: number; at: number } | undefined>(
            (best, row) =>
              best === undefined || Math.abs(row.at - chipsAt) < Math.abs(best.at - chipsAt)
                ? row
                : best,
            undefined,
          )
        : openingRobots.at(-1);
    const drop = openingFailed ? openingRobots : openingRobots.filter((row) => row !== keep);
    for (const index of [...drop.map((row) => row.index)].reverse()) {
      items.splice(index, 1);
      itemsAt.splice(index, 1);
    }
    openingRobots = [];
  };
  let eventTurn = false;
  let noticeAnswered = false;
  let noticeCallAt: number | null = null;
  let lastWorkAt: number | null = null;
  let sawUser = false;
  const answeredAt = turnsAnsweringLater(messages, pendingIds);
  const turnStarts = new Map<number, { id: string; shown: boolean }[]>();
  for (const [index, m] of messages.entries()) {
    while (itemsAt.length < items.length) itemsAt.push(lastAt);
    lastAt = m.createdAt;
    for (const owner of turnStarts.get(index) ?? []) {
      if (fallback !== null && fallback.stepId !== owner.id) fallback = null;
      eventTurn = false;
      if (!owner.shown) continue;
      noticeAnswered = false;
      noticeCallAt = null;
      lastWorkAt = null;
      pendingTools = [];
      turnMachineIds = [];
      flushCards();
    }
    const ownTurnAt = m.role === 'user' ? answeredAt.get(index) : undefined;
    let answeredLater: { id: string; shown: boolean } | null = null;
    if (typeof ownTurnAt === 'number') {
      answeredLater = { id: m.id, shown: false };
      turnStarts.set(ownTurnAt, [...(turnStarts.get(ownTurnAt) ?? []), answeredLater]);
    }
    if (
      m.role === 'system' &&
      m.content === '' &&
      m.id.startsWith(TRANSCRIPT_PROMPT_ROW_ID_PREFIX)
    ) {
      eventTurn = false;
      noticeAnswered = false;
      noticeCallAt = null;
      lastWorkAt = null;
      pendingTools = [];
      fallback = null;
      turnMachineIds = [];
      flushCards();
      continue;
    }
    if (m.role === 'user' && fallback !== null && ownTurnAt === undefined) {
      const stepOfRow = m.id.startsWith(TRANSCRIPT_PROMPT_ROW_ID_PREFIX)
        ? m.id.slice(TRANSCRIPT_PROMPT_ROW_ID_PREFIX.length)
        : m.id;
      if (stepOfRow !== fallback.stepId) fallback = null;
    }
    if (m.role === 'user' && isChiefPromptEcho(m)) {
      const echo = textOfContent(m.content).trim();
      eventTurn = isSilentWakePrompt(echo);
      noticeAnswered = false;
      noticeCallAt = null;
      lastWorkAt = null;
      if (eventTurn) pendingTools = [];
      if (!isChannelGreetingPrompt(echo)) finishOpening();
      continue;
    }
    const pendingState = m.role === 'user' ? pendingIds.get(m.id) : undefined;
    if (m.role === 'user' && pendingState === undefined && answeredLater === null) {
      eventTurn = false;
    }
    if (pendingState === 'queued' || pendingState === 'held') {
      finishOpening();
      sawUser = true;
      const text = textOfContent(m.content).trim();
      pendingById.set(m.id, {
        kind: 'user',
        text,
        id: m.id,
        markdown: text,
        pending: pendingState,
        at: clockTime(m.createdAt),
        createdAt: m.createdAt,
        ...(m.clientMessageId != null ? { outboxKey: m.clientMessageId } : {}),
        ...rowProject(m),
      });
      continue;
    }
    const turnError = m.role === 'system' ? chiefTurnErrorOfContent(m.content) : null;
    if (turnError !== null) {
      if (opening) openingFailed = true;
      pendingTools = [];
      const last = items.at(-1);
      if (last?.kind === 'error' && last.error === undefined) items.pop();
      items.push({ kind: 'error', text: turnError.message, error: turnError, id: m.id });
      continue;
    }
    if (m.role === 'system') {
      let parsed: unknown = null;
      try {
        parsed =
          typeof m.content === 'string'
            ? JSON.parse(m.content)
            : typeof m.content === 'object' && m.content !== null
              ? m.content
              : null;
      } catch {
        parsed = null;
      }
      const stall = stallNoticeSchema.safeParse(parsed);
      if (stall.success) {
        pendingTools = [];
        items.push({
          kind: 'robot',
          markdown: '',
          seconds: '',
          plain: { key: STALL_TEXT_KEYS[stall.data.reason], vars: stall.data.vars ?? {} },
          id: m.id,
        });
        continue;
      }
      const report = threadReportContentSchema.safeParse(parsed);
      if (report.success) {
        items.push({
          ...report.data,
          title: shownTaskTitle(report.data.title),
          id: m.id,
          ...rowProject(m),
        });
        continue;
      }
      const direct = threadMessageContentSchema.safeParse(parsed);
      if (direct.success) {
        items.push({
          ...direct.data,
          title: shownTaskTitle(direct.data.title),
          id: m.id,
          ...rowProject(m),
        });
        continue;
      }
      const stopped = chiefTurnStoppedContentSchema.safeParse(parsed);
      if (stopped.success) {
        pendingTools = [];
        items.push({ kind: 'stopped', todos: stopped.data.todos, id: m.id });
        continue;
      }
      if (systemKindOf(m.content) === COMPACTION_ROW_KIND) {
        pendingTools = [];
        items.push({ kind: 'compaction', id: m.id });
        continue;
      }
      const ranOn = chiefTurnMachineContentSchema.safeParse(parsed);
      if (ranOn.success) {
        if (!turnMachineIds.includes(ranOn.data.machineId))
          turnMachineIds = [...turnMachineIds, ranOn.data.machineId];
        if (ranOn.data.fallbackFromMachineId !== undefined && !eventTurn) {
          items.push({
            kind: 'note',
            text: '{from} 离线，这轮改在 {to} 上运行',
            machineFallback: {
              fromId: ranOn.data.fallbackFromMachineId,
              toId: ranOn.data.machineId,
            },
            id: m.id,
          });
        }
        continue;
      }
      const accountSwitch = accountSwitchedContentSchema.safeParse(parsed);
      if (accountSwitch.success) {
        const row = accountSwitch.data;
        items.push({
          kind: 'note',
          text: row.automatic
            ? '{host} 的 {vendor} {from} 额度用完，已自动切换到 {to}'
            : row.moved > 0
              ? '你把 {host} 的 {vendor} 切换到 {to}，{n} 个任务已在 {to} 上继续'
              : '你把 {host} 的 {vendor} 切换到 {to}',
          vars: {
            host: row.machineName,
            vendor: ACCOUNT_VENDOR_NAMES[row.vendor],
            from: row.fromLabel,
            to: row.toLabel,
            n: String(row.moved),
          },
          id: m.id,
        });
        continue;
      }
      const switched = chiefModelFallbackContentSchema.safeParse(parsed);
      if (switched.success) {
        fallback = { model: switched.data.to, stepId: switched.data.stepId };
        if (switched.data.announced === true) {
          items.push({
            kind: 'note',
            text:
              switched.data.reason === undefined
                ? '主模型 {from} 暂时不可用，这轮改用 {to}'
                : FALLBACK_NOTE_TEXT[switched.data.reason],
            vars: {
              from: formatModelDisplayName(switched.data.from),
              to: formatModelDisplayName(switched.data.to),
            },
            id: m.id,
          });
        }
        continue;
      }
      const restored = chiefModelRestoredContentSchema.safeParse(parsed);
      if (restored.success) {
        items.push({
          kind: 'note',
          text: '主模型 {model} 恢复了，这轮起改回 {model}',
          vars: { model: formatModelDisplayName(restored.data.model) },
          id: m.id,
        });
        continue;
      }
      const notice = chiefNoticeContentSchema.safeParse(parsed);
      if (notice.success) {
        pendingTools = [];
        if (notice.data.copy !== undefined) {
          items.push({
            kind: 'robot',
            markdown: '',
            plain: {
              key: notice.data.copy.key,
              vars: notice.data.copy.vars ?? {},
            },
            seconds: '',
            id: m.id,
            ...rowProject(m),
          });
          continue;
        }
        const update = notice.data.runtimeUpdate;
        if (update === undefined) {
          if (m.id.startsWith('notice-result-')) {
            const noticeStepId = m.id.slice('notice-result-'.length);
            if (
              noticeStepId !== '' &&
              items.some((item) => item.kind === 'robot' && item.id === `chief-msg-${noticeStepId}`)
            ) {
              continue;
            }
          }
          const visible = visibleChiefMessageText(m);
          if (visible === null && notice.data.report === undefined) continue;
          noticeAnswered =
            notice.data.report === undefined &&
            !notice.data.provenance?.startsWith(WATCH_PROVENANCE_PREFIX) &&
            !(noticeCallAt !== null && lastWorkAt !== null && lastWorkAt >= noticeCallAt);
          items.push({
            kind: 'robot',
            markdown: visible?.text ?? notice.data.message,
            seconds: '',
            id: m.id,
            ...(notice.data.report !== undefined ? { report: notice.data.report } : {}),
          });
          continue;
        }
        items.push({
          kind: 'robot',
          markdown: notice.data.message,
          plain: {
            key:
              update.current === null
                ? '任务「{task}」已暂停：它的模型需要 {runtime} {required} 或更新的版本。更新 Cairn 后再重试。'
                : '任务「{task}」已暂停：Cairn 自带的 {runtime} {current} 太旧，它的模型需要 {required} 或更新的版本。更新 Cairn 后再重试。',
            vars: {
              task: update.task,
              runtime: update.runtime ?? 'Claude Code',
              current: update.current ?? '',
              required: update.required,
            },
          },
          seconds: '',
          id: m.id,
          ...(notice.data.report !== undefined ? { report: notice.data.report } : {}),
        });
        continue;
      }
      const ack = reportAckContentSchema.safeParse(parsed);
      if (ack.success) {
        items.push({
          kind: 'report-ack',
          id: m.id,
          todoId: ack.data.todoId,
          buildId: ack.data.buildId,
        });
        continue;
      }
      const runnerOffline = runnerOfflineContentSchema.safeParse(parsed);
      if (runnerOffline.success) {
        pendingTools = [];
        items.push({ kind: 'runner-offline', id: m.id, notice: runnerOffline.data });
        continue;
      }
      if (chiefDigestContentSchema.safeParse(parsed).success) continue;
    }
    const rawCall = toolCallOfContent(m.content);
    const call = rawCall !== null ? unwrapCairnToolCall(rawCall) : null;
    if (call !== null) {
      if (call.name === 'notify_user') noticeCallAt = m.createdAt;
      else if (!REPLY_ONLY_TOOL_RE.test(call.name)) {
        lastWorkAt = m.createdAt;
        noticeAnswered = false;
      }
    }
    if (call?.name === SUGGEST_REPLIES_TOOL_NAME) continue;
    if (call?.name === SHOW_DIFF_TOOL || call?.name === SHOW_CHART_TOOL) {
      if (!eventTurn) items.push(chatBlockItemOf(call, m.id));
      continue;
    }
    const browsed = call !== null && !eventTurn ? browserEntryUrlOf(call) : null;
    if (browsed !== null) {
      const last = items.at(-1);
      if (last?.kind === 'browser-entry') items[items.length - 1] = { ...last, url: browsed };
      else items.push({ kind: 'browser-entry', id: `${m.id}:browser`, url: browsed });
    }
    if (call?.name === 'request_takeover') {
      items.push(takeoverItemOf(call, m.id));
      continue;
    }
    if (call?.name === REQUEST_SECRET_TOOL) {
      items.push(secretRequestItemOf(call, m.id));
      continue;
    }
    const memoryReceipt = call !== null ? memoryReceiptItemOf(call, m.id) : null;
    if (memoryReceipt !== null) {
      if (!eventTurn) items.push(memoryReceipt);
      continue;
    }
    if (call?.name === OWN_BROWSER_TOOL && call.endedAt !== undefined) {
      const setup = ownBrowserSetupOf(toolResultText(call.result) ?? '');
      const stale = items.findIndex((item) => item.kind === 'own-browser-setup');
      if (stale !== -1) items.splice(stale, 1);
      if (setup !== null) items.push({ kind: 'own-browser-setup', id: m.id, setup });
      continue;
    }
    if (call !== null && isOwnComputerTool(call.name)) continue;
    if (rawCall !== null && call !== null) {
      const created = createdTodoOf(call);
      if (created !== null)
        pendingCards.push({ kind: 'task-card', id: `${m.id}:task-card`, ...created });
      const undone = new Set(archivedTodoIdsOf(call));
      if (undone.size > 0)
        pendingCards = pendingCards.filter(
          (card) => card.kind !== 'task-card' || !undone.has(card.todoId),
        );
      if (eventTurn) continue;
      pendingTools.push(
        isSubagentToolName(call.name)
          ? subagentToolRowOf(call)
          : {
              label: pillOf(rawCall),
              ...(call.startedAt !== undefined && call.endedAt !== undefined
                ? { seconds: Math.max(0, Math.round((call.endedAt - call.startedAt) / 1000)) }
                : {}),
              ...(call.isError === true ? { error: true } : {}),
              ...(call.result === undefined && call.endedAt === undefined && call.isError !== true
                ? { running: true }
                : {}),
            },
      );
      const handoffTodoId = handoffTodoOf(call);
      if (handoffTodoId !== null)
        items.push({ kind: 'handoff', todoId: handoffTodoId, id: `${m.id}:handoff` });
      continue;
    }
    const ask = m.role === 'assistant' ? askQuestionOfContent(m.content) : null;
    if (ask !== null) {
      items.push({
        kind: 'question',
        id: m.id,
        requestId: ask.requestId,
        status: ask.status,
        questions: ask.questions,
        answers: ask.answers,
        ...(ask.cancelReason !== undefined ? { cancelReason: ask.cancelReason } : {}),
        ...(ask.todoId !== undefined ? { todoId: ask.todoId } : {}),
        ...(ask.forwardedTodoId !== undefined ? { forwardedTodoId: ask.forwardedTodoId } : {}),
      });
      continue;
    }
    if (eventTurn && m.role === 'assistant') continue;
    const rawText = textOfContent(m.content).trim();
    if (rawText === '') {
      const thinking = m.role === 'assistant' ? thinkingOfContent(m.content) : null;
      if (thinking !== null) items.push({ kind: 'thinking', text: thinking, id: m.id });
      continue;
    }
    if (m.role === 'user') {
      const visible = visibleChiefMessageText(m);
      if (visible === null) continue;
      finishOpening();
      sawUser = true;
      if (answeredLater !== null) answeredLater.shown = true;
      else {
        noticeAnswered = false;
        noticeCallAt = null;
        lastWorkAt = null;
      }
      if (ownTurnAt === undefined) {
        pendingTools = [];
        turnMachineIds = [];
        flushCards();
      }
      const channel = imPlatformOfTranscriptRow(m.id);
      items.push({
        kind: 'user',
        text: visible.text,
        id: m.id,
        markdown: visible.text,
        at: clockTime(m.createdAt),
        createdAt: m.createdAt,
        ...(pendingState !== undefined ? { pending: pendingState } : {}),
        ...(channel !== null ? { channel } : {}),
        ...(m.clientMessageId != null ? { outboxKey: m.clientMessageId } : {}),
        ...rowProject(m),
      });
      continue;
    }
    if (m.role === 'system') {
      if (opening && openingChipsAt === null && isQuickRepliesRow(m)) openingChipsAt = m.createdAt;
      continue;
    }
    if (RAW_API_ERROR_RE.test(rawText)) {
      if (opening) openingFailed = true;
      pendingTools = [];
      items.push({ kind: 'error', text: rawText, id: m.id });
      continue;
    }
    const visible = visibleChiefMessageText(m);
    if (visible === null || noticeAnswered) continue;
    items.push({
      kind: 'robot',
      markdown: visible.text,
      seconds: '',
      id: m.id,
      createdAt: m.createdAt,
      ...fileLinks(m),
      ...(pendingTools.length > 0 ? { tools: pendingTools.map(settleToolRow) } : {}),
      ...(fallback !== null ? { fallbackModel: fallback.model } : {}),
      ...(turnMachineIds.length > 0 ? { machineIds: turnMachineIds } : {}),
      ...rowProject(m),
    });
    if (opening) {
      openingRobots.push({ index: items.length - 1, at: m.createdAt });
      openingFailed = false;
    }
    pendingTools = [];
    flushCards();
  }
  flushCards();
  while (itemsAt.length < items.length) itemsAt.push(lastAt);
  finishOpening();
  dropThinkingOfFailedTurns(items, itemsAt);
  items.forEach((item, index) => {
    if (
      item.kind === 'user' ||
      item.kind === 'robot' ||
      item.kind === 'question' ||
      item.kind === 'error' ||
      item.kind === 'stopped'
    )
      item.createdAt = itemsAt[index] ?? lastAt;
  });
  const pending = [...pendingIds.keys()].flatMap((id) => {
    const item = pendingById.get(id);
    return item === undefined ? [] : [item];
  });
  return { items, itemsAt, trailingTools: pendingTools, pending, eventTurn, sawUser };
}

export function mapChief(
  env: ChiefGetResponse,
  opts: {
    threads: ChiefThread[];
    activeThreadId: string | null;
    messages: MessageRow[];
    draft?: string;
    liveThinking?: string;
    activity?: StepActivity | null;
    hasEarlier?: boolean;
  },
): ChiefContent {
  const bound = env.chief.agent !== null;
  const active =
    opts.activeThreadId !== null
      ? (opts.threads.find((t) => t.id === opts.activeThreadId) ?? null)
      : null;
  const pendingIds = new Map((active?.pending ?? []).map((p) => [p.messageId, p.state] as const));
  const parked =
    active?.turnRunning !== true &&
    (active?.waitingRerun === 'held' || [...pendingIds.values()].includes('held'));
  const running = active?.activeRun != null && !parked;
  const opening = active?.projectId != null && opts.hasEarlier !== true;
  const collected =
    active === null ? null : collectChiefStream(opts.messages, pendingIds, { opening });
  const chiefStream: ChiefStreamItem[] = collected?.items ?? [];
  const trailingTools = collected?.trailingTools ?? [];
  let waitingTurn: ChiefContent['waitingTurn'];
  if (running && collected?.eventTurn !== true) {
    if ((opts.liveThinking ?? '').trim() !== '') {
      chiefStream.push({ kind: 'thinking', text: opts.liveThinking ?? '' });
    }
    if (
      chiefStream.findLast((item) => item.kind !== 'task-card')?.kind !== 'robot' ||
      trailingTools.length > 0 ||
      (collected?.pending.length ?? 0) > 0
    ) {
      const lastUser = collected?.items.findLastIndex((item) => item.kind === 'user') ?? -1;
      const turnStartedAt = lastUser >= 0 ? collected?.itemsAt[lastUser] : undefined;
      const turnQueue = active?.turnQueue ?? null;
      if (turnQueue != null) {
        const queued = connectingLine(turnQueue);
        const waitKind = turnQueue.blocked?.kind;
        if (waitKind === 'no-computer' || waitKind === 'machine-offline') {
          chiefStream.push({
            kind: 'streaming',
            label: waitKind === 'no-computer' ? '等待可用的电脑' : '排队中：等执行机上线',
            queueWait: {
              kind: waitKind,
              ...(turnQueue.waitingFor != null ? { machine: turnQueue.waitingFor.name } : {}),
              stepId: turnQueue.stepId,
              ...(turnQueue.lockReason !== undefined ? { lockReason: turnQueue.lockReason } : {}),
            },
          });
        } else {
          chiefStream.push({
            kind: 'streaming',
            ...(queued.blocked && turnQueue.blocked != null
              ? { blocked: true as const, blockedKind: turnQueue.blocked.kind }
              : {}),
            label: queued.label,
            ...(queued.vars !== undefined ? { labelVars: queued.vars } : {}),
          });
        }
      } else {
        const actLabel = opts.activity != null ? activityLabel(opts.activity) : null;
        chiefStream.push({
          kind: 'streaming',
          ...(turnStartedAt !== undefined ? { startedAt: turnStartedAt } : {}),
          label: actLabel?.label ?? '处理中…',
          ...(actLabel?.vars !== undefined ? { labelVars: actLabel.vars } : {}),
          ...(opts.activity != null ? { signalAt: opts.activity.at } : {}),
          ...(trailingTools.length > 0 ? { tools: trailingTools } : {}),
        });
      }
    }
  }
  const waitingQueue =
    running && collected?.eventTurn !== true ? (active?.turnQueue ?? null) : null;
  if (waitingQueue != null) {
    const asked = collected?.items.find(
      (item) => item.kind === 'user' && item.id !== undefined && item.id === waitingQueue.stepId,
    );
    if (asked?.kind === 'user' && asked.id !== undefined) waitingTurn = { messageId: asked.id };
  }
  chiefStream.push(...(collected?.pending ?? []));
  const quickReplies =
    active === null
      ? []
      : liveQuickReplies(opts.messages, {
          running: active.activeRun != null,
          runningStepId: opts.activity?.stepId ?? null,
        });
  const outageMachines =
    env.outage?.reason === 'runner-offline'
      ? [
          ...new Set(
            opts.threads.flatMap((thread) =>
              thread.turnQueue?.blocked?.kind === 'machine-offline' &&
              thread.turnQueue.waitingFor != null
                ? [thread.turnQueue.waitingFor.name]
                : [],
            ),
          ),
        ]
      : [];
  return {
    bound,
    ...(bound && env.agentActor
      ? {
          modelSlot: env.agentActor.modelId ?? 'n/a',
          agent: {
            id: env.agentActor.id,
            displayName: env.agentActor.displayName,
            avatarUrl: env.agentActor.avatarUrl,
          },
          modelProvider: env.agentActor.provider,
        }
      : {}),
    threadTitle: active?.title ?? '新主题',
    ...(active !== null ? { threadId: active.id } : {}),
    ...(opts.threads.length > 0
      ? {
          threads: opts.threads.map((t) => ({
            title: t.title,
            ...(t.id === opts.activeThreadId ? { active: true } : {}),
          })),
        }
      : {}),
    ...(active === null ? {} : { stream: chiefStream, streamAt: collected?.itemsAt ?? [] }),
    ...(running ? { running: true } : {}),
    ...(opts.activity?.phase === 'tool' && opts.activity.tool != null
      ? { runningTool: opts.activity.tool }
      : active?.activeRun?.tool != null
        ? { runningTool: active.activeRun.tool.toolName }
        : {}),
    ...(waitingTurn !== undefined ? { waitingTurn } : {}),
    ...(active?.turnRunning === false ? { noRunningTurn: true } : {}),
    ...(active?.waitingRerun != null ? { waitingRerun: true } : {}),
    ...(opts.draft !== undefined ? { draft: opts.draft } : {}),
    ...(env.outage != null ? { outage: env.outage } : {}),
    ...(outageMachines.length > 0 ? { outageMachines } : {}),
    ...(quickReplies.length > 0 ? { quickReplies } : {}),
  };
}

export { relativeTime };
