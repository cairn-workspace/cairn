import { randomUUID } from 'node:crypto';
import { chmodSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AnswerQuestionOutcome,
  askSideQuestion,
  buildInterruptDeliverOptions,
  type ContextBreakdown,
  type HarnessDegradation,
  isContextOverflowError,
  type McpServer,
  type ModelRequest,
  type OarSessionForkResult,
  outputLimitStop,
  type RawEvent,
  type Runtime,
  runtimeInputIdForClientMessage,
  type SideQuestionResult,
  type UserQuestionAnswer,
} from '@cairn/oar-runtime';
import {
  cacheTtlMsFor,
  canonicalHarnessWireModel,
  classifyQuietNoop,
  isAcpHistoryOnlySessionError,
  parseAcpWireModel,
  redactSecrets,
  resolveCacheRetentionTier,
  type SecretBox,
  type StepActivity,
  type UserRecord,
} from '@cairn/shared';
import { otlpTraceIdOfStep } from '@cairn/shared/otel';
import { and, asc, desc, eq, inArray, lt, notInArray, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Db } from '../../db/client.js';
import {
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  coordinatorInput,
  project,
  session,
} from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import {
  type CoordinatorTurnSpanRecord,
  emitCoordinatorTurnSpans,
  emitLangfuseScore,
} from '../../runtime-otel.js';
import { compactionStateBlock, recordCompactionMarker } from '../conversations/compaction-state.js';
import { scheduleCompactionSummary } from '../conversations/compaction-summary.js';
import {
  compactionWindow,
  evaluatePreTtlIdleCompaction,
} from '../conversations/compaction-window.js';
import { connectorToolDefsForTeam } from '../integrations/connector-broker.js';
import { scanLocalSkills } from '../integrations/skills.js';
import { formatMachinesRoutingPromptSection } from '../machines/machine-health.js';
import { activeServerPiProviders } from '../machines/server-host-accounts.js';
import { memoryScopeRoot, readMemoryDocument } from '../memory/memory-files.js';
import {
  clearSessionMemoryPrefix,
  freezeSessionMemoryPrefix,
  type MemoryPromptEntry,
  markSessionMemoryDelivered,
  resolveSessionMemoryPrompt,
} from '../memory/memory-prefix-cache.js';
import { createSubdirAgentsSessionTracker } from '../memory/subdir-agents-lazyload.js';
import { COORDINATOR_HELPER_BOUNDARY_NOTE } from '../oar/hierarchical-workers.js';
import { buildOarAppendSystemPrompt } from '../oar/oar-control-plane-hooks.js';
import { syncCoordinatorPiAgentDir } from '../oar/oar-pi-agent-dir.js';
import {
  CAIRN_TURN_LOCK_ENV,
  removeTurnLockFile,
  turnLockFilePath,
  writeTurnLockFile,
} from '../oar/oar-pi-turn-lock-extension.js';
import type { OarStreamStore } from '../oar/oar-stream-store.js';
import { uncachedTokenTotals } from '../oar/oar-token-totals.js';
import { coordinatorPiProviderIds, providerIdOfModel } from '../oar/oar-worker-dispatch.js';
import {
  WORKER_ARTIFACT_CHECK_FALLBACK_REMINDER,
  WORKER_ARTIFACT_CHECK_HEADER,
} from '../oar/worker-artifact-check.js';
import type { ProviderCredentialStateMachine } from '../providers/provider-state-machine.js';
import { isQuotaOrRateLimitError, quotaResetsAtOf } from '../providers/quota-classifier.js';
import { upsertTokenUsageWithCost } from '../providers/token-usage-cost.js';
import { formatTopModelsPromptSection } from '../providers/top-models.js';
import type { TeamStreamHub } from '../system/events.js';
import { buildCoordinatorShipPromptSection } from '../tasks/task-ship.js';
import { activateCoordinatorAccount, selectCoordinatorAccount } from './coordinator-account.js';
import { settleCoordinatorQuotaFailure } from './coordinator-account-switch.js';
import { wakeCoordinator } from './coordinator-context.js';
import {
  consumeCoordinatorInput,
  inputRequestId,
  promoteOrphanedPendingSteers,
} from './coordinator-inputs.js';
import { normalizeTeamCoordinatorTaskLinks } from './coordinator-task-links.js';
import { settleChiefActiveRun } from './coordinator-turns.js';
import { ensureCoordinatorWorkspace } from './coordinator-workspace.js';
import {
  COORDINATOR_CORE_TOOL_NAMES,
  type CoordinatorMcpDeps,
  type CoordinatorMcpMount,
  coordinatorToolNames,
  mountCoordinatorMcpServers,
} from './oar-coordinator-mcp.js';
import {
  type CoordinatorHarnessRuntime,
  type CoordinatorLifecycleStore,
  type CoordinatorRuntimeRegistry,
  checkCoordinatorNativeOpen,
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
  createOarRuntimeClient,
  type ExtractedProviderFailure,
  extractProviderFailureFromError,
  extractProviderFailureFromRawEvent,
  type LiveCoordinatorSession,
  openCoordinatorOarSession,
  recordCoordinatorProviderFailure,
} from './oar-coordinator-runtime.js';
import { assertCoordinatorStablePrefix, PromptReanchorTracker } from './prompt-split.js';
import { restrictedTurnKind } from './report-turn.js';
import {
  abortShadowCompactionSlot,
  DEFAULT_SHADOW_COMPACTION_TIMEOUT_MS,
  formatShadowIncrementalTurns,
  runWithShadowTimeout,
  type ShadowCompactionInspection,
  type ShadowCompactionSlot,
  type ShadowIncrementalTurn,
  shadowCompactionThreshold,
} from './shadow-compaction.js';
import {
  classifyTtftBucket,
  createTtftMetricsTracker,
  summarizeChiefTurnUsageTtft,
  type TtftMetricsSummary,
} from './ttft-metrics.js';

function coordinatorAccountsExhaustedMessage(pool: {
  readonly kind: 'exhausted';
  readonly retryAt: number | null;
  readonly pausedAlternatives: boolean;
}): string {
  const head = pool.pausedAlternatives
    ? 'Coordinator quota exhausted on the active account and the other accounts are paused'
    : 'Coordinator quota exhausted on every account';
  return pool.retryAt === null
    ? head
    : `${head}; next usable at ${new Date(pool.retryAt).toISOString()}`;
}

export type CoordinatorTurnKind =
  | 'user'
  | 'worker_completion'
  | 'ask_user_followup'
  | 'automation_wake';

export interface CoordinatorTurnInput {
  readonly teamId: string;
  readonly threadId: string;
  readonly kind: CoordinatorTurnKind;
  readonly prompt: string;
  readonly ownerMessageIds?: readonly string[];
  readonly messageId?: string;
  readonly projectId?: string | null;
  readonly runtime?: CoordinatorHarnessRuntime;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string | null;
  readonly credentialFingerprint?: string;
  readonly cwd?: string;
  readonly suppressTextStream?: boolean;
}

export interface CoordinatorTurnResult {
  readonly sessionId: string;
  readonly runtimeSessionId: string;
  readonly runEpoch: number;
  readonly status: 'completed' | 'failed' | 'aborted';
  readonly assistantText: string;
  readonly sealedSegments?: readonly string[];
  readonly minReplyCreatedAt?: number;
  readonly error?: string;
}

export type AppendSystemPromptLoader = (args: {
  readonly teamId: string;
  readonly threadId: string;
  readonly projectId: string | null;
  readonly runtime?: CoordinatorHarnessRuntime;
  readonly cwd?: string;
}) => Promise<string | null> | string | null;

export interface OarCoordinatorSupervisorDeps {
  readonly db: Db;
  readonly store: OarStreamStore;
  readonly streamsDir: string;
  readonly attachmentsDir: string;
  readonly reposDir?: string;
  readonly machineHub: CoordinatorMcpDeps['machineHub'];
  readonly convHub?: CoordinatorMcpDeps['convHub'];
  readonly hub?: TeamStreamHub;
  readonly user?: UserRecord;
  readonly githubAppIdentity?: CoordinatorMcpDeps['githubAppIdentity'];
  readonly box: SecretBox;
  readonly dataDir?: string;
  readonly skillsDir?: string;
  readonly stateMachine?: ProviderCredentialStateMachine;
  readonly registry?: CoordinatorRuntimeRegistry;
  readonly lifecycleStore?: CoordinatorLifecycleStore;
  readonly defaultRuntime?: CoordinatorHarnessRuntime;
  readonly defaultCwd?: string;
  readonly socketDirectory?: string;
  readonly keepaliveTtlMs?: number;
  readonly env?: Record<string, string | undefined>;
  readonly preTtlIdleLeadMs?: number;
  readonly preTtlIdleDelayOverrideMs?: number;
  readonly shadowCompactionTimeoutMs?: number;
  readonly askUserParkMs?: number;
  readonly spuriousInterruptAbortRetryDelayMs?: number;
  readonly logger?: Pick<Logger, 'warn'> & Partial<Pick<Logger, 'info'>>;
  readonly loadAppendSystemPrompt?: AppendSystemPromptLoader;
  readonly mcpPorts?: Pick<
    CoordinatorMcpDeps,
    'memorySearch' | 'memoryWrite' | 'automations' | 'externalMcpServers'
  >;
  readonly connectorBroker?: CoordinatorMcpDeps['connectorBroker'];
}

interface QueuedTurn {
  readonly id: string;
  readonly messageId: string | undefined;
  readonly kind: CoordinatorTurnKind;
  readonly prompt: string;
  readonly input: CoordinatorTurnInput;
  readonly resolve: (result: CoordinatorTurnResult) => void;
  readonly reject: (error: unknown) => void;
}

export interface CoordinatorCompactionRecord {
  readonly route: 'native' | 'handoff';
  readonly trigger: 'context_overflow' | 'context_threshold' | 'idle_pre_ttl';
  readonly flush: 'done' | 'failed' | 'skipped_overflow';
}

export interface CoordinatorHarnessReport {
  readonly runtime: CoordinatorHarnessRuntime;
  readonly droppedOptions: readonly string[];
  readonly degradations: readonly HarnessDegradation[];
  readonly compactions: readonly CoordinatorCompactionRecord[];
}

export const COORDINATOR_MEMORY_FLUSH_PROMPT = [
  '[memory_flush]',
  'This conversation is about to continue in a fresh session that will only see a short handoff.',
  'Save every durable fact, decision or owner preference that is not yet in MEMORY.md with `memory_write`, then reply exactly `<noop/>`.',
].join('\n');

interface ManagedThreadSession {
  readonly teamId: string;
  readonly threadId: string;
  readonly projectId: string | null;
  model: string | undefined;
  effort: string | undefined;
  readonly cwd: string;
  sessionId: string;
  shadowEpochSeq: number;
  readonly runtime: CoordinatorHarnessRuntime;
  credentialFingerprint: string;
  toolsFingerprint: string;
  accountId?: string;
  accountEnv?: Readonly<Record<string, string>>;
  env?: Readonly<Record<string, string>>;
  readonly turnLockFile?: string;
  readonly turnPromptRef: { current: string | null };
  readonly turnOwnerMessageIdsRef: { current: readonly string[] };
  readonly turnIdRef: { current: string | null };
  readonly turnProjectIdRef: { current: string | null };
  readonly turnAbortControllerRef: { current: AbortController | null };
  lastUsageTotals?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cacheWrite1h: number;
  };
  lastContextTokens?: number;
  lastTurnCacheRead?: number;
  lastTurnCacheWrite?: number;
  lastTurnCacheWrite1h?: number;
  idleCompactTimer: ReturnType<typeof setTimeout> | null;
  backgroundCompactTimer: ReturnType<typeof setTimeout> | null;
  live: LiveCoordinatorSession;
  pendingHandoff: boolean;
  pendingSystemPreamble: string | null;
  pendingToolsChangedNotice: string | null;
  currentToolSnapshot: readonly string[];
  compactDue: boolean;
  shadowCompactDue: boolean;
  shadowCompaction: ShadowCompactionSlot<LiveCoordinatorSession> | null;
  pendingShadowIncrementalTurns: readonly ShadowIncrementalTurn[];
  readonly compactions: CoordinatorCompactionRecord[];
  mcpMount: CoordinatorMcpMount;
  readonly rawEventListeners: Set<(record: RawEvent) => void>;
  readonly providerFailureListeners: Set<(evidence: ExtractedProviderFailure) => void>;
  inFlight: {
    readonly messageId: string | undefined;
    readonly abort: (reason: string) => void;
    readonly sealPreSteerText?: (createdAt: number, steerId: string) => boolean;
    readonly unsuppressStream?: () => void;
    readonly maxSealedAt?: () => number | null;
    readonly noteMinNextCreatedAt?: (at: number) => void;
    readonly refreshActivity?: () => void;
    readonly beginInterruptDelivery?: () => void;
    readonly endInterruptDelivery?: (outcome: {
      readonly landed: 'steered' | 'queued' | 'prompted' | 'rejected';
      readonly promptText?: string;
    }) => void;
  } | null;
  readonly queue: QueuedTurn[];
  processingQueue: boolean;
  steerDeliveries: Promise<void>;
}

export function isThinkingSignatureMismatchError(error: string | undefined): boolean {
  if (!error) return false;
  return (
    /invalid\s+`?signature`?\s+in\s+`?thinking`?\s+block/i.test(error) ||
    /bound to a different conversation/i.test(error) ||
    /prefix_mismatch_behavior/i.test(error)
  );
}

function extractMessageText(rawContent: unknown): string | null {
  let parsed: unknown = rawContent;
  if (typeof rawContent === 'string') {
    const trimmed = rawContent.trim();
    if (trimmed === '') return null;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      return trimmed;
    }
  }
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (Array.isArray(parsed)) {
    const text = parsed
      .map((block) =>
        block !== null &&
        typeof block === 'object' &&
        'text' in block &&
        typeof (block as { text?: unknown }).text === 'string'
          ? (block as { text: string }).text
          : '',
      )
      .join('\n')
      .trim();
    return text === '' ? null : text;
  }
  return null;
}

function buildHandoffSummaryForThread(db: Db, threadId: string): string | null {
  const rows = db
    .select({
      role: chiefMessage.role,
      content: chiefMessage.content,
    })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .orderBy(desc(chiefMessage.createdAt))
    .limit(12)
    .all()
    .reverse();

  const lines: string[] = [];
  let totalChars = 0;
  for (const row of rows) {
    if (row.role === 'system') continue;
    const text = extractMessageText(row.content);
    if (text === null) continue;
    const redacted = String(redactSecrets(text).value ?? '').trim();
    if (redacted === '') continue;
    const capped = redacted.length > 1200 ? `${redacted.slice(0, 1200)}…` : redacted;
    const entry = `${row.role === 'user' ? 'User' : 'Assistant'}: ${capped}`;
    if (totalChars + entry.length > 10_000) break;
    lines.push(entry);
    totalChars += entry.length;
  }
  if (lines.length === 0) return null;
  return [
    '[Conversation handoff summary — prior turns before runtime session refresh]',
    ...lines,
    '[End handoff summary]',
  ].join('\n');
}

function buildColdStartHandoff(db: Db, teamId: string, threadId: string): string | null {
  const summary = buildHandoffSummaryForThread(db, threadId);
  const state = compactionStateBlock(db, { teamId, threadId });
  const parts = [
    ...(state !== null ? [`[Coordinator state at handoff]\n${state}`] : []),
    ...(summary !== null ? [summary] : []),
  ];
  return parts.length > 0 ? parts.join('\n\n') : null;
}

function withHandoff(handoff: string | null, promptText: string): string {
  return handoff === null ? promptText : `${handoff}\n\n[Current message]\n${promptText}`;
}

function systemPreambleOf(
  live: LiveCoordinatorSession,
  appendSystemPrompt: string | null,
): string | null {
  return appendSystemPrompt !== null && live.harness.droppedOptions.includes('appendSystemPrompt')
    ? appendSystemPrompt
    : null;
}

function formatTurnPrompt(input: CoordinatorTurnInput): string {
  switch (input.kind) {
    case 'user':
      return input.prompt;
    case 'worker_completion': {
      const checkReminder = input.prompt.includes(WORKER_ARTIFACT_CHECK_HEADER)
        ? ''
        : `\n${WORKER_ARTIFACT_CHECK_FALLBACK_REMINDER}`;
      return `[worker_completion]\n${input.prompt}${checkReminder}\n(If you silently steered the worker and have nothing to report to the user yet, reply with exact \`<noop/>\`.)`;
    }
    case 'ask_user_followup':
      return `[ask_user_followup]\n${input.prompt}`;
    case 'automation_wake':
      return `[automation_wake]\n${input.prompt}\n(If there is nothing actionable to report to the user, reply with exact \`<noop/>\`. When reporting an alert or status, use crisp declarative sentences only—never append trailing offer questions like "需要我…吗？" or "要我…吗？" unless an explicit owner decision is required.)`;
  }
}

export const COORDINATOR_PROTOCOL_PROMPT = [
  '## Cairn Coordinator (Pure Router)',
  'Warm voice. Hellos: 1–2 lines, no dispatch/menus.',
  'Check live state via tools; never claim no visibility.',
  '0 repo reads. Repo/CI: `dispatch_task` in 1 turn (<5s); omit `prompt` on user turns (text/files sent verbatim; optional 1–2 line `briefing` for file paths). Omit machine names on dispatch; no IDs, `verify-mac-*`, `*.local`, `tw-dev` (Mac mini only if asked).',
  'Cite tasks ONLY via `[title](todo:<id>)` from tools—never plain text.',
  'Verify proof (`steer_task` on gaps/in-flight edits; new goals -> `dispatch_task`). Workers run computer/browser/HTML/skills.',
  'User language, 1–3 lines, zero preamble ("好的，我来帮你…"). zh-CN: 执行机/未能加载. Save habits: `memory_write`, templates/skills, linters. Decisions: `ask_user` (never nest HTML/images; workers render inline).',
].join('\n');

function toolSnapshotPath(streamsDir: string, sessionId: string): string {
  return join(streamsDir, `${sessionId}.tools.json`);
}

function readToolSnapshot(filePath: string): readonly string[] | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { tools?: unknown };
    if (!Array.isArray(parsed.tools)) return null;
    return parsed.tools.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return null;
  }
}

function writeToolSnapshot(filePath: string, tools: readonly string[]): void {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify({ tools })}\n`, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
}

function formatToolsChangedNotice(
  previous: readonly string[] | null,
  current: readonly string[],
): string | null {
  if (previous === null) return null;
  const prevSet = new Set(previous);
  const currSet = new Set(current);
  const added = current.filter((name) => !prevSet.has(name));
  const removed = previous.filter((name) => !currSet.has(name));
  if (added.length === 0 && removed.length === 0) return null;
  const changes: string[] = [];
  if (added.length > 0) {
    const head = added.slice(0, 12).join(', ');
    changes.push(`Newly available (${added.length}): ${head}${added.length > 12 ? ', ...' : ''}`);
  }
  if (removed.length > 0) {
    const head = removed.slice(0, 12).join(', ');
    changes.push(`Removed (${removed.length}): ${head}${removed.length > 12 ? ', ...' : ''}`);
  }
  return `[Tools updated] ${changes.join('; ')}. Rely on current tool definitions rather than earlier turns about missing capabilities.`;
}

const MEMORY_PROMPT_MAX_LINES = 200;
const MEMORY_PROMPT_MAX_BYTES = 25 * 1024;

function truncateUtf8Safe(value: string, maxBytes: number): string {
  const buf = Buffer.from(value, 'utf8');
  if (buf.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

export function boundMemoryPrompt(raw: string): string {
  const redacted = String(redactSecrets(raw).value ?? '').trim();
  if (redacted === '') return '';
  const lines = redacted.split(/\r\n|\r|\n/).slice(0, MEMORY_PROMPT_MAX_LINES);
  let out = lines.join('\n');
  if (Buffer.byteLength(out, 'utf8') > MEMORY_PROMPT_MAX_BYTES) {
    out = truncateUtf8Safe(out, MEMORY_PROMPT_MAX_BYTES);
  }
  return out;
}

function summarizeSkillDescription(description: string | null | undefined): string {
  const clean = (description ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= 60) return clean;
  return `${clean.slice(0, 57).trimEnd()}...`;
}

function formatTeamSkillsCatalog(skillsDir?: string): string {
  if (!skillsDir) return '';
  try {
    const skills = scanLocalSkills(skillsDir);
    if (skills.length === 0) return '';
    const lines = skills.map((sk) => {
      const summary = summarizeSkillDescription(sk.description);
      return summary !== ''
        ? `- \`skill://${sk.id}/SKILL.md\`: ${summary}`
        : `- \`skill://${sk.id}/SKILL.md\``;
    });
    return [
      'When a request matches a team skill below, read its `SKILL.md` via `read_mcp_resource` (`server: "cairn"`) and follow its instructions:',
      ...lines,
    ].join('\n');
  } catch {
    return '';
  }
}

function readMemoryPromptEntries(
  dataDir: string | undefined,
  args: { readonly teamId: string; readonly projectId: string | null; readonly skillsDir?: string },
): MemoryPromptEntry[] {
  const entries: MemoryPromptEntry[] = [];
  if (dataDir !== undefined) {
    const teamMem = readMemoryDocument(
      dataDir,
      { teamId: args.teamId, projectId: null },
      'MEMORY.md',
    );
    if (teamMem !== null) {
      const bounded = boundMemoryPrompt(teamMem.content);
      if (bounded !== '') entries.push({ title: 'Team Memory (MEMORY.md)', content: bounded });
    }
    if (args.projectId !== null) {
      const projectMem = readMemoryDocument(
        dataDir,
        { teamId: args.teamId, projectId: args.projectId },
        'MEMORY.md',
      );
      if (projectMem !== null) {
        const bounded = boundMemoryPrompt(projectMem.content);
        if (bounded !== '') entries.push({ title: 'Project Memory (MEMORY.md)', content: bounded });
      }
    }
  }
  const skillsCatalog = formatTeamSkillsCatalog(args.skillsDir);
  if (skillsCatalog !== '') {
    entries.push({ title: 'Team Skills (cairn MCP)', content: skillsCatalog });
  }
  return entries;
}

function formatMemoryTail(tailEntries: readonly MemoryPromptEntry[]): string | null {
  if (tailEntries.length === 0) return null;
  return [
    '[Memory update — these entries changed after this session opened; the session-start copy in memory is stale, so use this version]',
    ...tailEntries.map((entry) =>
      entry.content === ''
        ? `## ${entry.title}\n(now empty or deleted — drop the session-start copy of this entry)`
        : `## ${entry.title}\n${entry.content}`,
    ),
    '[End memory update]',
  ].join('\n');
}

function memoryFileStatFingerprint(
  dataDir: string | undefined,
  scope: { readonly teamId: string; readonly projectId: string | null },
): string {
  if (dataDir === undefined) return 'none';
  try {
    const st = statSync(join(memoryScopeRoot(dataDir, scope), 'MEMORY.md'));
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return 'missing';
  }
}

function projectRowFingerprint(db: Db, projectId: string | null): string {
  if (projectId === null) return 'none';
  const row = db
    .select({
      name: project.name,
      instructions: project.instructions,
      shipInstruction: project.shipInstruction,
      archivedAt: project.archivedAt,
    })
    .from(project)
    .where(eq(project.id, projectId))
    .get();
  if (row === undefined) return 'missing';
  return JSON.stringify(row);
}

export function defaultAppendSystemPromptLoader(
  db: Db,
  dataDir?: string,
  skillsDir?: string,
): AppendSystemPromptLoader {
  const promptCache = new Map<string, { readonly fingerprint: string; readonly prompt: string }>();
  return ({ teamId, projectId }) => {
    assertCoordinatorStablePrefix(COORDINATOR_PROTOCOL_PROMPT);
    const cacheKey = `${teamId}\0${projectId ?? ''}`;
    const teamMemFp = memoryFileStatFingerprint(dataDir, { teamId, projectId: null });
    const projMemFp =
      projectId !== null ? memoryFileStatFingerprint(dataDir, { teamId, projectId }) : 'none';
    const skillsCatalog = formatTeamSkillsCatalog(skillsDir);
    const projDbFp = projectRowFingerprint(db, projectId);
    const shipRules = buildCoordinatorShipPromptSection(db, teamId, projectId);
    const topModelsSection = formatTopModelsPromptSection(db, teamId, {
      includeRoleMetadata: true,
    });
    const machinesSection = formatMachinesRoutingPromptSection(db, teamId);
    const fingerprint = [
      teamMemFp,
      projMemFp,
      skillsCatalog,
      projDbFp,
      shipRules,
      topModelsSection,
      machinesSection,
    ].join('\0');
    const cached = promptCache.get(cacheKey);
    if (cached !== undefined && cached.fingerprint === fingerprint) {
      return cached.prompt;
    }

    const sections: string[] = [COORDINATOR_PROTOCOL_PROMPT, COORDINATOR_HELPER_BOUNDARY_NOTE];
    if (dataDir) {
      const teamMem = readMemoryDocument(dataDir, { teamId, projectId: null }, 'MEMORY.md');
      if (teamMem !== null) {
        const bounded = boundMemoryPrompt(teamMem.content);
        if (bounded !== '') {
          sections.push(`## Team Memory (MEMORY.md)\n${bounded}`);
        }
      }
      if (projectId !== null) {
        const projMem = readMemoryDocument(dataDir, { teamId, projectId }, 'MEMORY.md');
        if (projMem !== null) {
          const bounded = boundMemoryPrompt(projMem.content);
          if (bounded !== '') {
            sections.push(`## Project Memory (MEMORY.md)\n${bounded}`);
          }
        }
      }
    }
    if (skillsCatalog !== '') {
      sections.push(`## Team Skills (cairn MCP)\n${skillsCatalog}`);
    }
    const built = buildOarAppendSystemPrompt(db, {
      teamId,
      agentId: null,
      projectId,
    });
    if (built.appendSystemPrompt !== null) {
      sections.push(built.appendSystemPrompt);
    }
    if (shipRules !== '') {
      sections.push(shipRules);
    }
    if (topModelsSection !== '') {
      sections.push(topModelsSection);
    }
    if (machinesSection !== '') {
      sections.push(machinesSection);
    }
    const prompt = sections.join('\n\n');
    promptCache.set(cacheKey, { fingerprint, prompt });
    return prompt;
  };
}

export class OarCoordinatorSupervisor {
  private readonly registry: CoordinatorRuntimeRegistry;
  private readonly ttftMetrics = createTtftMetricsTracker();
  private readonly lifecycleStore: CoordinatorLifecycleStore;
  private readonly defaultRuntime: CoordinatorHarnessRuntime;
  private readonly loadAppendSystemPrompt: AppendSystemPromptLoader;
  private readonly threads = new Map<string, ManagedThreadSession>();
  private readonly openingSessions = new Map<string, Promise<ManagedThreadSession>>();
  private readonly openingTurns = new Map<
    string,
    {
      readonly messageId: string | undefined;
      aborted: boolean;
      reason?: string;
      readonly done: Promise<void>;
      readonly resolveDone: () => void;
    }
  >();
  private readonly refreshingTools = new Map<string, Promise<void>>();
  private readonly pendingDisposals = new Map<string, Promise<void>>();
  private readonly reanchorTracker = new PromptReanchorTracker();
  private readonly subdirAgentsTracker = createSubdirAgentsSessionTracker();
  private disposingAll = false;

  constructor(private readonly deps: OarCoordinatorSupervisorDeps) {
    this.registry =
      deps.registry ??
      createCoordinatorRuntimeRegistry({
        ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
      });
    this.lifecycleStore =
      deps.lifecycleStore ??
      createCoordinatorLifecycleStore({ db: deps.db, streamsDir: deps.streamsDir });
    this.defaultRuntime = deps.defaultRuntime ?? 'pi';
    this.loadAppendSystemPrompt =
      deps.loadAppendSystemPrompt ??
      defaultAppendSystemPromptLoader(deps.db, deps.dataDir, deps.skillsDir);
  }

  getTtftMetrics(): TtftMetricsSummary {
    return this.ttftMetrics.snapshot();
  }

  getPersistedTtftMetrics(options?: {
    readonly threadId?: string;
    readonly sinceMs?: number;
    readonly coldStepIds?: ReadonlySet<string>;
  }): TtftMetricsSummary {
    return summarizeChiefTurnUsageTtft(this.deps.db, options);
  }

  hasSession(threadId: string): boolean {
    if (this.threads.has(threadId)) return true;
    const row = this.deps.db
      .select({ id: session.id, status: session.status })
      .from(session)
      .where(and(eq(session.kind, 'coordinator'), eq(session.dispatchClientMessageId, threadId)))
      .get();
    return row !== undefined && row.status !== 'completed' && row.status !== 'failed';
  }

  hasActiveTurn(threadId: string): boolean {
    if (this.openingTurns.has(threadId)) return true;
    const managed = this.threads.get(threadId);
    return managed?.inFlight !== null && managed?.inFlight !== undefined;
  }

  getThreadSessionId(threadId: string): string | undefined {
    const managed = this.threads.get(threadId);
    if (managed) return managed.sessionId;
    return this.deps.db
      .select({ id: session.id })
      .from(session)
      .where(and(eq(session.kind, 'coordinator'), eq(session.dispatchClientMessageId, threadId)))
      .get()?.id;
  }

  private mountMcpServers(
    input: Pick<
      CoordinatorMcpDeps,
      | 'teamId'
      | 'sessionId'
      | 'threadId'
      | 'turnPrompt'
      | 'turnOwnerMessageIds'
      | 'turnId'
      | 'turnProjectId'
      | 'turnAbortSignal'
    > & { readonly projectId: string | null; readonly socketDirectory: string },
  ): Promise<CoordinatorMcpMount> {
    return mountCoordinatorMcpServers({
      db: this.deps.db,
      store: this.deps.store,
      machineHub: this.deps.machineHub,
      secretBox: this.deps.box,
      ...(this.deps.convHub !== undefined ? { convHub: this.deps.convHub } : {}),
      ...(this.deps.hub !== undefined ? { hub: this.deps.hub } : {}),
      ...(this.deps.user !== undefined ? { user: this.deps.user } : {}),
      ...(this.deps.githubAppIdentity !== undefined
        ? { githubAppIdentity: this.deps.githubAppIdentity }
        : {}),
      ...(this.deps.dataDir !== undefined ? { dataDir: this.deps.dataDir } : {}),
      ...(this.deps.skillsDir !== undefined ? { skillsDir: this.deps.skillsDir } : {}),
      attachmentsDir: this.deps.attachmentsDir,
      ...(this.deps.reposDir !== undefined ? { reposDir: this.deps.reposDir } : {}),
      ...(this.deps.askUserParkMs !== undefined ? { askUserParkMs: this.deps.askUserParkMs } : {}),
      ...(this.deps.logger !== undefined ? { logger: this.deps.logger } : {}),
      ...(this.deps.mcpPorts ?? {}),
      ...(this.deps.connectorBroker !== undefined
        ? { connectorBroker: this.deps.connectorBroker }
        : {}),
      ...input,
    });
  }

  private socketDirectory(): string {
    return this.deps.socketDirectory ?? join(this.deps.streamsDir, '.host-tools');
  }

  async checkReadiness(input: {
    readonly teamId: string;
    readonly runtime: Exclude<CoordinatorHarnessRuntime, 'pi'>;
    readonly provider: string;
    readonly model: string;
  }): Promise<void> {
    const model = canonicalHarnessWireModel(input.runtime, input.model, input.provider);
    const account = selectCoordinatorAccount(
      {
        db: this.deps.db,
        ...(this.deps.dataDir !== undefined ? { dataDir: this.deps.dataDir } : {}),
      },
      { teamId: input.teamId, runtime: input.runtime, model },
    );
    const probeId = `readiness-${randomUUID()}`;
    const mount = await this.mountMcpServers({
      teamId: input.teamId,
      sessionId: probeId,
      threadId: probeId,
      projectId: null,
      socketDirectory: this.socketDirectory(),
    });
    try {
      await checkCoordinatorNativeOpen({
        runtime: input.runtime,
        registry: this.registry,
        cwd: this.deps.defaultCwd ?? ensureCoordinatorWorkspace(this.deps.streamsDir, 'readiness'),
        model,
        ...(account.kind === 'selected' ? { accountEnv: account.env } : {}),
        mcpServers: mount.mcpServers,
      });
    } finally {
      await mount.close();
    }
  }

  private selectAccount(
    teamId: string,
    runtime: CoordinatorHarnessRuntime,
    model: string | undefined,
  ) {
    const selection = selectCoordinatorAccount(
      {
        db: this.deps.db,
        ...(this.deps.dataDir !== undefined ? { dataDir: this.deps.dataDir } : {}),
      },
      { teamId, runtime, model },
    );
    if (selection.kind === 'selected' && this.deps.hub !== undefined) {
      activateCoordinatorAccount(
        { db: this.deps.db, hub: this.deps.hub, machineHub: this.deps.machineHub },
        { teamId, selection },
      );
    }
    return selection;
  }

  private recordSessionAccount(sessionId: string, accountId: string): void {
    const meta = this.deps.store.readSessionMetadata(sessionId) ?? {};
    if (meta.accountId === accountId) return;
    this.deps.store.writeSessionMetadata(sessionId, { ...meta, accountId });
  }

  private sessionFingerprints(
    teamId: string,
    account?: ReturnType<OarCoordinatorSupervisor['selectAccount']>,
  ): {
    readonly credentialFingerprint: string;
    readonly toolsFingerprint: string;
  } {
    const baseCredentialFingerprint = activeServerPiProviders(this.deps.db)
      .map((s) => `${s.providerId}:${s.credentialFingerprint}`)
      .sort()
      .join(',');
    const credentialFingerprint =
      account?.kind === 'selected'
        ? `${baseCredentialFingerprint}##account:${account.vendor}:${account.account.id}`
        : baseCredentialFingerprint;
    const toolsFingerprint = [
      this.deps.connectorBroker !== undefined
        ? connectorToolDefsForTeam(this.deps.db, teamId, { readOnlyOnly: true })
            .map((d) => d.name)
            .sort()
            .join(',')
        : '',
      coordinatorToolNames(this.deps.db, teamId)
        .filter((n) => !(COORDINATOR_CORE_TOOL_NAMES as readonly string[]).includes(n))
        .sort()
        .join(','),
    ].join('##');
    return { credentialFingerprint, toolsFingerprint };
  }

  private async ensureManagedSession(input: {
    readonly teamId: string;
    readonly threadId: string;
    readonly projectId?: string | null;
    readonly runtime?: CoordinatorHarnessRuntime;
    readonly provider?: string;
    readonly model?: string;
    readonly effort?: string | null;
    readonly cwd?: string;
  }): Promise<ManagedThreadSession> {
    const runtime = input.runtime ?? this.defaultRuntime;
    const wireModel =
      input.model !== undefined
        ? canonicalHarnessWireModel(runtime, input.model, input.provider)
        : undefined;

    for (;;) {
      while (this.pendingDisposals.has(input.threadId)) {
        await this.pendingDisposals.get(input.threadId);
      }
      const inFlightOpen = this.openingSessions.get(input.threadId);
      if (inFlightOpen !== undefined) {
        await inFlightOpen.catch(() => undefined);
        continue;
      }
      const inFlightRefresh = this.refreshingTools.get(input.threadId);
      if (inFlightRefresh !== undefined) {
        await inFlightRefresh.catch(() => undefined);
        continue;
      }
      const existing = this.threads.get(input.threadId);
      const account = this.selectAccount(input.teamId, runtime, wireModel ?? existing?.model);
      const { credentialFingerprint, toolsFingerprint } = this.sessionFingerprints(
        input.teamId,
        account,
      );
      if (existing) {
        const runtimeOrModelOrCredChanged =
          existing.runtime !== runtime ||
          (wireModel !== undefined && existing.model !== wireModel) ||
          existing.credentialFingerprint !== credentialFingerprint;
        if (runtimeOrModelOrCredChanged) {
          await this.disposeThreadSession(input.threadId);
          continue;
        }
        if (input.effort === null) {
          if (existing.effort !== undefined) {
            await this.disposeThreadSession(input.threadId);
            continue;
          }
        } else if (input.effort !== undefined && existing.effort !== input.effort) {
          if (existing.live.setEffort) {
            let accepted = false;
            try {
              const outcome = await existing.live.setEffort(input.effort);
              accepted = outcome.kind === 'accepted';
            } catch {
              accepted = false;
            }
            if (this.threads.get(input.threadId) !== existing) {
              continue;
            }
            if (accepted) {
              existing.effort = input.effort;
            } else {
              await this.disposeThreadSession(input.threadId);
              continue;
            }
          } else {
            await this.disposeThreadSession(input.threadId);
            continue;
          }
        }
        if (existing.toolsFingerprint !== toolsFingerprint) {
          const runtimeImpl = this.registry.get(existing.runtime);
          const supportsLiveToolRefresh = runtimeImpl.mcpToolsListChanged === 'full';
          if (supportsLiveToolRefresh) {
            const refreshTask = (async () => {
              const nextTools = await existing.mcpMount.refreshTools();
              if (this.threads.get(input.threadId) !== existing) return;
              const nextSnapshot = [...nextTools.map((t) => t.name)].sort((a, b) =>
                a.localeCompare(b),
              );
              const snapshotFile = toolSnapshotPath(this.deps.streamsDir, existing.sessionId);
              const previousSnapshot =
                readToolSnapshot(snapshotFile) ?? existing.currentToolSnapshot;
              const notice = formatToolsChangedNotice(previousSnapshot, nextSnapshot);
              existing.toolsFingerprint = toolsFingerprint;
              existing.currentToolSnapshot = nextSnapshot;
              existing.pendingToolsChangedNotice = notice;
            })();
            this.refreshingTools.set(input.threadId, refreshTask);
            try {
              await refreshTask;
            } finally {
              if (this.refreshingTools.get(input.threadId) === refreshTask) {
                this.refreshingTools.delete(input.threadId);
              }
            }
            if (this.threads.get(input.threadId) !== existing) {
              continue;
            }
          } else {
            await this.disposeThreadSession(input.threadId);
            continue;
          }
        }
        return existing;
      }
      const openTask = this.openManagedSession({
        ...input,
        effort: input.effort ?? undefined,
        runtime,
        wireModel,
        account,
        credentialFingerprint,
        toolsFingerprint,
      });
      this.openingSessions.set(input.threadId, openTask);
      try {
        return await openTask;
      } finally {
        if (this.openingSessions.get(input.threadId) === openTask) {
          this.openingSessions.delete(input.threadId);
        }
      }
    }
  }

  private async openManagedSession(input: {
    readonly teamId: string;
    readonly threadId: string;
    readonly projectId?: string | null;
    readonly runtime: CoordinatorHarnessRuntime;
    readonly provider?: string;
    readonly model?: string;
    readonly wireModel: string | undefined;
    readonly effort?: string;
    readonly cwd?: string;
    readonly account: ReturnType<OarCoordinatorSupervisor['selectAccount']>;
    readonly credentialFingerprint: string;
    readonly toolsFingerprint: string;
  }): Promise<ManagedThreadSession> {
    const { runtime, wireModel, account, credentialFingerprint, toolsFingerprint } = input;
    const created = await this.deps.store.createSessionIfAbsent({
      teamId: input.teamId,
      kind: 'coordinator',
      runtime,
      parentChiefThreadId: input.threadId,
      dispatchClientMessageId: input.threadId,
    });
    const sessionId = created.session.id;
    const runtimeSwitched = !created.created && created.session.runtime !== runtime;
    if (runtimeSwitched) {
      this.deps.db.update(session).set({ runtime }).where(eq(session.id, sessionId)).run();
    }
    const turnLockFile =
      runtime === 'pi'
        ? turnLockFilePath(this.deps.dataDir ?? this.deps.streamsDir, sessionId)
        : undefined;
    const piEnv =
      runtime === 'pi'
        ? {
            ...syncCoordinatorPiAgentDir({
              db: this.deps.db,
              box: this.deps.box,
              ...(this.deps.dataDir !== undefined ? { dataDir: this.deps.dataDir } : {}),
              teamId: input.teamId,
              allowedProviderIds: coordinatorPiProviderIds(
                this.deps.db,
                input.teamId,
                input.provider ?? providerIdOfModel(input.model),
              ),
            }),
            ...(turnLockFile !== undefined ? { [CAIRN_TURN_LOCK_ENV]: turnLockFile } : {}),
          }
        : undefined;
    if (account.kind === 'selected') {
      this.recordSessionAccount(sessionId, account.account.id);
    }
    if (!created.created && created.session.parentChiefThreadId === null) {
      this.deps.db
        .update(session)
        .set({ parentChiefThreadId: input.threadId })
        .where(eq(session.id, sessionId))
        .run();
    }
    const socketDirectory = this.socketDirectory();
    const cwd =
      input.cwd ??
      this.deps.defaultCwd ??
      ensureCoordinatorWorkspace(this.deps.streamsDir, input.threadId);

    const turnPromptRef: { current: string | null } = { current: null };
    const turnOwnerMessageIdsRef: { current: readonly string[] } = { current: [] };
    const turnIdRef: { current: string | null } = { current: null };
    const turnProjectIdRef: { current: string | null } = { current: input.projectId ?? null };
    const turnAbortControllerRef: { current: AbortController | null } = { current: null };
    const mcpMount = await this.mountMcpServers({
      teamId: input.teamId,
      sessionId,
      threadId: input.threadId,
      projectId: input.projectId ?? null,
      socketDirectory,
      turnPrompt: () => turnPromptRef.current,
      turnOwnerMessageIds: () => turnOwnerMessageIdsRef.current,
      turnId: () => turnIdRef.current,
      turnProjectId: () => turnProjectIdRef.current,
      turnAbortSignal: () => turnAbortControllerRef.current?.signal,
    });

    const threadRawListeners = new Set<(record: RawEvent) => void>();
    const threadFailureListeners = new Set<(evidence: ExtractedProviderFailure) => void>();
    try {
      // Snapshot before the prompt is built: a write in between then shows up as a tail, never gets lost.
      clearSessionMemoryPrefix(input.threadId, this.deps.db);
      this.freezeMemoryPrefix(input.threadId, input.teamId, input.projectId ?? null);
      const appendSystemPrompt = await this.loadAppendSystemPrompt({
        teamId: input.teamId,
        threadId: input.threadId,
        projectId: input.projectId ?? null,
        runtime,
        cwd,
      });
      const live = await openCoordinatorOarSession({
        sessionId,
        runtime,
        registry: this.registry,
        store: this.deps.store,
        lifecycleStore: this.lifecycleStore,
        cwd,
        ...(wireModel !== undefined ? { model: wireModel } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(piEnv !== undefined ? { env: piEnv } : {}),
        ...(account.kind === 'selected' ? { accountEnv: account.env } : {}),
        ...(appendSystemPrompt !== null ? { appendSystemPrompt } : {}),
        mcpServers: mcpMount.mcpServers,
        ...(this.deps.keepaliveTtlMs !== undefined
          ? { keepaliveTtlMs: this.deps.keepaliveTtlMs }
          : {}),
        ...(runtimeSwitched ? { forceFreshNativeSession: true } : {}),
        onRawEvent: (record) => {
          for (const fn of threadRawListeners) fn(record);
        },
        onProviderFailure: (evidence) => {
          for (const fn of threadFailureListeners) fn(evidence);
        },
      });
      if (this.disposingAll) {
        await live.dispose().catch(() => {});
        throw new Error('coordinator supervisor is disposing');
      }
      const currentToolSnapshot = [...mcpMount.tools.map((t) => t.name)].sort((a, b) =>
        a.localeCompare(b),
      );
      const snapshotFile = toolSnapshotPath(this.deps.streamsDir, sessionId);
      const previousToolSnapshot = readToolSnapshot(snapshotFile);
      const pendingToolsChangedNotice = formatToolsChangedNotice(
        previousToolSnapshot,
        currentToolSnapshot,
      );
      if (previousToolSnapshot === null) {
        writeToolSnapshot(snapshotFile, currentToolSnapshot);
      }
      const activeManaged: ManagedThreadSession = {
        teamId: input.teamId,
        threadId: input.threadId,
        projectId: input.projectId ?? null,
        model: wireModel,
        effort: input.effort,
        cwd,
        sessionId,
        shadowEpochSeq: 0,
        runtime,
        credentialFingerprint,
        toolsFingerprint,
        ...(account.kind === 'selected'
          ? { accountId: account.account.id, accountEnv: account.env }
          : {}),
        ...(piEnv !== undefined ? { env: piEnv } : {}),
        ...(turnLockFile !== undefined ? { turnLockFile } : {}),
        turnPromptRef,
        turnOwnerMessageIdsRef,
        turnIdRef,
        turnProjectIdRef,
        turnAbortControllerRef,
        idleCompactTimer: null,
        backgroundCompactTimer: null,
        live,
        pendingHandoff: live.recoveredFreshNative === true || runtimeSwitched,
        pendingSystemPreamble: systemPreambleOf(live, appendSystemPrompt),
        pendingToolsChangedNotice,
        currentToolSnapshot,
        compactDue: false,
        shadowCompactDue: false,
        shadowCompaction: null,
        pendingShadowIncrementalTurns: [],
        compactions: [],
        mcpMount,
        rawEventListeners: threadRawListeners,
        providerFailureListeners: threadFailureListeners,
        inFlight: null,
        queue: [],
        processingQueue: false,
        steerDeliveries: Promise.resolve(),
      };
      this.threads.set(input.threadId, activeManaged);
      this.deps.logger?.info?.(
        {
          event: 'oar_coordinator_session_opened',
          sessionId,
          threadId: input.threadId,
          runtime,
          ...(wireModel !== undefined ? { model: wireModel } : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
          mcpTools: mcpMount.tools.map((t) => t.name),
          appendSystemPromptChars: appendSystemPrompt?.length ?? 0,
          streamFile: join(this.deps.streamsDir, `${sessionId}.jsonl`),
        },
        'opened OAR coordinator session',
      );
      return activeManaged;
    } catch (error) {
      clearSessionMemoryPrefix(input.threadId, this.deps.db);
      await mcpMount.close();
      throw error;
    }
  }

  async prewarmThread(input: {
    readonly teamId: string;
    readonly threadId: string;
    readonly projectId?: string | null;
    readonly runtime?: CoordinatorHarnessRuntime;
    readonly provider?: string;
    readonly model?: string;
    readonly effort?: string;
    readonly cwd?: string;
  }): Promise<void> {
    if (
      this.disposingAll ||
      this.threads.has(input.threadId) ||
      this.openingSessions.has(input.threadId)
    ) {
      return;
    }
    await this.ensureManagedSession(input);
  }

  /**
   * Run a Coordinator turn (user message, worker completion wake, ask_user follow-up,
   * or automation wake). Queues cleanly if a turn is already in flight on the thread.
   */
  async runTurn(input: CoordinatorTurnInput): Promise<CoordinatorTurnResult> {
    while (this.openingTurns.has(input.threadId)) {
      await this.openingTurns.get(input.threadId)?.done;
    }
    const existing = this.threads.get(input.threadId);
    if (existing && (existing.inFlight !== null || existing.processingQueue)) {
      return new Promise<CoordinatorTurnResult>((resolve, reject) => {
        existing.queue.push({
          id: input.messageId ?? `turn-${nowMs()}-${existing.queue.length}`,
          messageId: input.messageId,
          kind: input.kind,
          prompt: input.prompt,
          input,
          resolve,
          reject,
        });
      });
    }
    const openStartAt = Date.now();
    const wasWarm = this.threads.has(input.threadId);
    let resolveOpeningDone!: () => void;
    const openingDone = new Promise<void>((resolve) => {
      resolveOpeningDone = resolve;
    });
    const openingState: {
      readonly messageId: string | undefined;
      aborted: boolean;
      reason?: string;
      readonly done: Promise<void>;
      readonly resolveDone: () => void;
    } = {
      messageId: input.messageId,
      aborted: false,
      done: openingDone,
      resolveDone: resolveOpeningDone,
    };
    this.openingTurns.set(input.threadId, openingState);
    try {
      const managed = await this.ensureManagedSession(input);
      const sessionOpenMs = Math.max(0, Date.now() - openStartAt);
      if (openingState.aborted) {
        await this.disposeThreadSession(input.threadId);
        return {
          sessionId: managed.sessionId,
          runtimeSessionId: managed.live.runtimeSessionId,
          runEpoch: managed.live.runEpoch,
          status: 'aborted',
          assistantText: '',
          ...(openingState.reason !== undefined ? { error: openingState.reason } : {}),
        };
      }
      if (managed.inFlight === null && !managed.processingQueue) {
        this.applyReadyShadowSwap(managed);
      }
      if (managed.shadowCompactDue && managed.shadowCompaction === null) {
        this.clearBackgroundCompactionTimer(managed);
        managed.shadowCompactDue = false;
        this.startShadowCompaction(managed, 'context_threshold');
      } else if (
        managed.compactDue &&
        managed.shadowCompaction === null &&
        managed.inFlight === null &&
        !managed.processingQueue
      ) {
        this.clearBackgroundCompactionTimer(managed);
        managed.compactDue = false;
        await this.compactThread(input.threadId, 'context_threshold').catch((error: unknown) => {
          this.deps.logger?.warn(
            { event: 'oar_coordinator_compaction_failed', threadId: input.threadId, error },
            'context-threshold compaction failed; continuing on the current session',
          );
        });
        if (openingState.aborted) {
          await this.disposeThreadSession(input.threadId);
          return {
            sessionId: managed.sessionId,
            runtimeSessionId: managed.live.runtimeSessionId,
            runEpoch: managed.live.runEpoch,
            status: 'aborted',
            assistantText: '',
            ...(openingState.reason !== undefined ? { error: openingState.reason } : {}),
          };
        }
      }
      if (managed.inFlight !== null || managed.processingQueue) {
        if (this.openingTurns.get(input.threadId) === openingState) {
          this.openingTurns.delete(input.threadId);
          openingState.resolveDone();
        }
        return new Promise<CoordinatorTurnResult>((resolve, reject) => {
          managed.queue.push({
            id: input.messageId ?? `turn-${nowMs()}-${managed.queue.length}`,
            messageId: input.messageId,
            kind: input.kind,
            prompt: input.prompt,
            input,
            resolve,
            reject,
          });
        });
      }
      return await this.executeTurn(managed, input, {
        coldOpen: !wasWarm,
        sessionOpenMs,
      });
    } finally {
      if (this.openingTurns.get(input.threadId) === openingState) {
        this.openingTurns.delete(input.threadId);
        openingState.resolveDone();
      }
    }
  }

  /**
   * Enqueue a turn without awaiting completion (useful for testing `withdraw` / `steer`
   * against a queued message while another turn is in flight).
   */
  enqueueTurn(input: CoordinatorTurnInput): Promise<CoordinatorTurnResult> {
    return this.runTurn(input);
  }

  /**
   * Snapshot the MEMORY.md entries that the freshly opened session's appendSystemPrompt
   * already contains, so later changes show up as a turn-tail delta instead of mutating
   * the cached prefix (eta#1259).
   */
  private freezeMemoryPrefix(threadId: string, teamId: string, projectId: string | null): void {
    if (this.deps.dataDir === undefined && this.deps.skillsDir === undefined) return;
    freezeSessionMemoryPrefix(
      threadId,
      readMemoryPromptEntries(this.deps.dataDir, {
        teamId,
        projectId,
        ...(this.deps.skillsDir !== undefined ? { skillsDir: this.deps.skillsDir } : {}),
      }),
      nowMs(),
      this.deps.db,
    );
  }

  private memoryTailForTurn(
    managed: ManagedThreadSession,
  ): { text: string; current: MemoryPromptEntry[] } | null {
    if (this.deps.dataDir === undefined && this.deps.skillsDir === undefined) return null;
    const current = readMemoryPromptEntries(this.deps.dataDir, {
      teamId: managed.teamId,
      projectId: managed.projectId,
      ...(this.deps.skillsDir !== undefined ? { skillsDir: this.deps.skillsDir } : {}),
    });
    const { tailEntries } = resolveSessionMemoryPrompt(
      managed.threadId,
      current,
      nowMs(),
      this.deps.db,
    );
    const text = formatMemoryTail(tailEntries);
    return text === null ? null : { text, current };
  }

  private composeTurnPrompt(
    managed: ManagedThreadSession,
    promptText: string,
    opts: { isHandoff: boolean; includeMemoryTail: boolean },
  ): { text: string; memoryCurrent: MemoryPromptEntry[] | null } {
    let body = promptText;
    if (opts.isHandoff) {
      this.reanchorTracker.reset(managed.threadId);
      const baseHandoff = buildColdStartHandoff(this.deps.db, managed.teamId, managed.threadId);
      const incrementalBlock = formatShadowIncrementalTurns(managed.pendingShadowIncrementalTurns);
      managed.pendingShadowIncrementalTurns = [];
      const combinedHandoff =
        baseHandoff !== null && incrementalBlock !== null
          ? `${baseHandoff}\n\n${incrementalBlock}`
          : (baseHandoff ?? incrementalBlock);
      body = withHandoff(combinedHandoff, promptText);
    }
    const turnBefore = this.reanchorTracker.peekTurn(managed.threadId);
    const turnContextPrefix = this.reanchorTracker.next(managed.threadId, managed.live.runEpoch);
    const parts: string[] = [];
    if (managed.pendingSystemPreamble !== null) {
      parts.push(managed.pendingSystemPreamble);
      managed.pendingSystemPreamble = null;
    }
    if (managed.pendingToolsChangedNotice !== null) {
      parts.push(managed.pendingToolsChangedNotice);
      managed.pendingToolsChangedNotice = null;
      writeToolSnapshot(
        toolSnapshotPath(this.deps.streamsDir, managed.sessionId),
        managed.currentToolSnapshot,
      );
    }
    if (turnContextPrefix && (turnBefore > 0 || opts.isHandoff)) {
      parts.push(turnContextPrefix);
    }
    const memoryTail = opts.includeMemoryTail ? this.memoryTailForTurn(managed) : null;
    if (memoryTail !== null) parts.push(memoryTail.text);
    const subdirDeltas = this.subdirAgentsTracker.drainTailDeltas(managed.threadId);
    if (subdirDeltas.length > 0) parts.push(...subdirDeltas);
    parts.push(body);
    return { text: parts.join('\n\n'), memoryCurrent: memoryTail?.current ?? null };
  }

  private async executeTurn(
    managed: ManagedThreadSession,
    input: CoordinatorTurnInput,
    timing?: { readonly coldOpen: boolean; readonly sessionOpenMs: number },
  ): Promise<CoordinatorTurnResult> {
    this.clearIdleCompactionTimer(managed);
    this.clearBackgroundCompactionTimer(managed);
    let suppressTextStream = input.suppressTextStream === true;
    const promptText = formatTurnPrompt(input);
    const provider = input.provider ?? managed.runtime;
    const credentialFingerprint = input.credentialFingerprint ?? `${input.teamId}:${provider}`;
    let assistantText = '';
    const sealedSegments: string[] = [];
    let segmentIndex = 0;
    let maxSealedAt: number | null = null;
    let minNextCreatedAt = 0;
    let sawToolCall = false;
    let pendingParagraphBreak = false;
    let lastActivityKey: string | null = null;
    const activeTools = new Map<string, string>();
    let terminalStatus: 'completed' | 'failed' | 'aborted' | undefined;
    let terminalError: string | undefined;
    let interruptDeliveriesInFlight = 0;
    let interruptAbortedPreSteerTurn = false;
    const interruptReplacementRef: {
      current: {
        promptText: string;
        startedAt: number;
        madeProgress: boolean;
        retried: boolean;
      } | null;
    } = { current: null };
    let retrySpuriousInterruptAbortPrompt: string | null = null;

    const activityStepId = input.messageId ?? managed.threadId;
    const turnSegmentPrefix = input.messageId ?? `${managed.threadId}-${newRecordId()}`;
    const normalizeActivityTool = (raw: string): string => {
      const stripped = raw
        .replace(/^mcp__(?:(?!__).)+__/i, '')
        .replace(/^cairn:/i, '')
        .trim();
      return stripped === '' ? raw : stripped;
    };
    const isHarnessInlineQuestionTool = (raw: string): boolean => {
      if (/^mcp__/i.test(raw)) return false;
      const normalized = normalizeActivityTool(raw).toLowerCase();
      return normalized === 'ask_question' || normalized === 'askuserquestion';
    };
    const publishActivity = (
      phase: StepActivity['phase'],
      tool?: string,
      resetLive = false,
    ): void => {
      if (suppressTextStream) return;
      const key = `${phase}:${tool ?? ''}`;
      if (!resetLive && lastActivityKey === key) return;
      lastActivityKey = key;
      this.deps.convHub?.publishActivity(managed.threadId, {
        stepId: activityStepId,
        phase,
        ...(tool !== undefined ? { tool } : {}),
        ...(resetLive ? { resetLive: true } : {}),
        at: Date.now(),
      });
    };
    const shouldSuppressNonUserFragment = (trimmed: string): boolean =>
      input.kind !== 'user' &&
      (!/[\p{L}\p{N}]/u.test(trimmed) ||
        classifyQuietNoop({ text: trimmed, isDirectUserTurn: false }).suppress);
    const sealInterimText = (createdAt: number, idSuffix: string): boolean => {
      if (suppressTextStream) return false;
      const trimmed = assistantText.trim();
      if (trimmed === '') return false;
      if (shouldSuppressNonUserFragment(trimmed)) {
        assistantText = '';
        sawToolCall = false;
        pendingParagraphBreak = false;
        lastActivityKey = null;
        publishActivity('awaiting_model', undefined, true);
        return false;
      }
      const sealedId = `chief-msg-${turnSegmentPrefix}-${idSuffix}`;
      const sealedText = normalizeTeamCoordinatorTaskLinks(
        this.deps.db,
        managed.teamId,
        trimmed,
        input.projectId ?? managed.projectId,
      );
      const sealedContent = [{ type: 'text', text: sealedText }];
      this.deps.db
        .insert(chiefMessage)
        .values({
          id: sealedId,
          threadId: managed.threadId,
          role: 'assistant',
          content: sealedContent,
          createdAt,
          projectId: input.projectId ?? null,
        })
        .onConflictDoNothing()
        .run();
      this.deps.convHub?.publishMessage(managed.threadId, {
        id: sealedId,
        role: 'assistant',
        content: sealedContent,
        createdAt,
        projectId: input.projectId ?? null,
      });
      sealedSegments.push(sealedText);
      maxSealedAt = maxSealedAt === null ? createdAt : Math.max(maxSealedAt, createdAt);
      minNextCreatedAt = Math.max(minNextCreatedAt, createdAt);
      assistantText = '';
      sawToolCall = false;
      pendingParagraphBreak = false;
      lastActivityKey = null;
      return true;
    };

    let turnStartAt = Date.now();
    const compactingAtTurnStart =
      managed.compactDue || managed.shadowCompactDue || managed.shadowCompaction !== null;
    let firstTokenAt: number | undefined;
    let firstTextAt: number | undefined;
    let recordedTtft = false;
    let turnUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const toolOrder: string[] = [];
    const toolCalls = new Map<
      string,
      {
        id: string;
        name: string;
        arguments: unknown;
        inputText: string;
        result: unknown;
        isError: boolean;
        startAt: number;
        endAt: number;
      }
    >();

    let resolveDone!: () => void;
    let done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const resetTurn = (): void => {
      assistantText = '';
      sealedSegments.length = 0;
      segmentIndex = 0;
      maxSealedAt = null;
      minNextCreatedAt = 0;
      sawToolCall = false;
      pendingParagraphBreak = false;
      lastActivityKey = null;
      activeTools.clear();
      terminalStatus = undefined;
      terminalError = undefined;
      interruptDeliveriesInFlight = 0;
      interruptAbortedPreSteerTurn = false;
      interruptReplacementRef.current = null;
      retrySpuriousInterruptAbortPrompt = null;
      turnStartAt = Date.now();
      firstTokenAt = undefined;
      firstTextAt = undefined;
      recordedTtft = false;
      turnUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      toolOrder.length = 0;
      toolCalls.clear();
      done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
    };

    const onRaw = (record: RawEvent): void => {
      const outputLimitReason = outputLimitStop(record);
      if (outputLimitReason !== undefined) {
        terminalStatus ??= 'failed';
        terminalError ??= outputLimitReason;
        resolveDone();
        void managed.live.abort().catch(() => undefined);
        return;
      }
      if (record.kind === 'frame' && record.agentPath.length === 0) {
        for (const event of record.body.events) {
          if (event.kind === 'text_delta') {
            if (interruptReplacementRef.current !== null) {
              interruptReplacementRef.current.madeProgress = true;
            }
            const now = Date.now();
            firstTokenAt ??= now;
            firstTextAt ??= now;
            if (sawToolCall && suppressTextStream) {
              assistantText = '';
              sawToolCall = false;
            }
            let delta = event.text;
            if (assistantText === '') {
              delta = delta.replace(/^(?:\r?\n)+/, '');
              if (delta === '') continue;
            } else if (pendingParagraphBreak) {
              const cleaned = delta.replace(/^(?:\r?\n)+/, '');
              if (cleaned === '') continue;
              delta = `\n\n${cleaned}`;
              pendingParagraphBreak = false;
            }
            publishActivity('responding');
            assistantText += delta;
            if (!suppressTextStream) {
              this.deps.convHub?.publishTextDelta(managed.threadId, delta);
            }
          } else if (event.kind === 'tool_call_started') {
            if (interruptReplacementRef.current !== null) {
              interruptReplacementRef.current.madeProgress = true;
            }
            if (isHarnessInlineQuestionTool(event.tool)) {
              if (assistantText.trim() !== '') {
                assistantText = assistantText.replace(/(?:\r?\n)+$/, '');
                pendingParagraphBreak = true;
              }
            } else {
              if (sealInterimText(Math.max(nowMs(), minNextCreatedAt), `seg-${segmentIndex}`)) {
                segmentIndex += 1;
              }
              pendingParagraphBreak = false;
            }
            sawToolCall = true;
            const toolName = normalizeActivityTool(event.tool);
            activeTools.set(event.callId, toolName);
            publishActivity('tool', toolName);
            const now = Date.now();
            const existing = toolCalls.get(event.callId);
            this.subdirAgentsTracker.recordToolCall(
              managed.threadId,
              managed.cwd,
              toolName,
              'input' in event ? Reflect.get(event, 'input') : undefined,
            );
            if (existing === undefined) {
              toolCalls.set(event.callId, {
                id: event.callId,
                name: toolName,
                arguments: 'input' in event ? (event as { input?: unknown }).input : undefined,
                inputText: '',
                result: undefined,
                isError: false,
                startAt: now,
                endAt: now,
              });
              toolOrder.push(event.callId);
            }
          } else if (event.kind === 'tool_call_input_delta') {
            const entry = toolCalls.get(event.callId);
            if (entry !== undefined && typeof event.delta === 'string') {
              entry.inputText += event.delta;
            }
          } else if (event.kind === 'tool_call_input') {
            const entry = toolCalls.get(event.callId);
            if (entry !== undefined) {
              entry.arguments = event.input;
              this.subdirAgentsTracker.recordToolCall(
                managed.threadId,
                managed.cwd,
                entry.name,
                event.input,
              );
            }
          } else if (event.kind === 'tool_call_ended') {
            sawToolCall = true;
            activeTools.delete(event.callId);
            const entry = toolCalls.get(event.callId);
            if (entry !== undefined) {
              entry.endAt = Math.max(entry.startAt, Date.now());
              entry.result =
                'content' in event && event.content !== undefined
                  ? event.content
                  : 'output' in event
                    ? (event as { output?: unknown }).output
                    : event.result;
              entry.isError =
                event.result === 'failed' ||
                ('exitCode' in event && typeof event.exitCode === 'number' && event.exitCode !== 0);
            }
            const remainingTool = [...activeTools.values()].at(-1);
            if (remainingTool !== undefined) {
              publishActivity('tool', remainingTool);
            } else {
              publishActivity('awaiting_model');
            }
          } else if (event.kind === 'reasoning') {
            if (interruptReplacementRef.current !== null) {
              interruptReplacementRef.current.madeProgress = true;
            }
            firstTokenAt ??= Date.now();
            publishActivity('thinking');
            if (!suppressTextStream && event.content.kind === 'text') {
              this.deps.convHub?.publishThinkingDelta(managed.threadId, event.content.text);
            }
          } else if (event.kind === 'usage') {
            const ttftMs =
              firstTokenAt !== undefined ? Math.max(0, firstTokenAt - turnStartAt) : null;
            if (ttftMs !== null) recordedTtft = true;
            const delta = this.recordCoordinatorUsage(managed, input, event.usage, ttftMs);
            if (delta !== null) {
              turnUsage = {
                input: turnUsage.input + delta.input,
                output: turnUsage.output + delta.output,
                cacheRead: turnUsage.cacheRead + delta.cacheRead,
                cacheWrite: turnUsage.cacheWrite + delta.cacheWrite,
              };
            }
          } else if (event.kind === 'turn_ended') {
            const trimmedAssistant = assistantText.trim();
            if (
              trimmedAssistant !== '' &&
              ((suppressTextStream && sawToolCall && /[；;：:，,、]\s*$/.test(trimmedAssistant)) ||
                (input.kind !== 'user' && !/[\p{L}\p{N}]/u.test(trimmedAssistant)))
            ) {
              assistantText = '';
            }
            if (event.outcome.kind === 'aborted' && !turnAbortController.signal.aborted) {
              if (interruptDeliveriesInFlight > 0) {
                interruptAbortedPreSteerTurn = true;
                activeTools.clear();
                continue;
              }
              if (
                interruptReplacementRef.current !== null &&
                !interruptReplacementRef.current.madeProgress &&
                !interruptReplacementRef.current.retried &&
                Date.now() - interruptReplacementRef.current.startedAt < 2_000
              ) {
                interruptReplacementRef.current.retried = true;
                retrySpuriousInterruptAbortPrompt = interruptReplacementRef.current.promptText;
                activeTools.clear();
                resolveDone();
                continue;
              }
            }
            if (event.outcome.kind === 'completed') {
              terminalStatus ??= 'completed';
            } else if (event.outcome.kind === 'aborted') {
              terminalStatus ??= 'aborted';
            } else {
              terminalStatus ??= 'failed';
              terminalError ??= `${event.outcome.failure}: ${event.outcome.reason}`;
            }
            resolveDone();
          } else if (event.kind === 'input_dropped') {
            terminalStatus ??= 'failed';
            terminalError ??= event.reason;
            resolveDone();
          }
        }
      } else if (record.kind === 'response') {
        if (record.body.kind === 'rejected') {
          terminalStatus ??= 'failed';
          terminalError ??= `${record.body.code}: ${record.body.reason}`;
          resolveDone();
        } else if (record.body.kind === 'exited' || record.body.kind === 'released') {
          terminalStatus ??= 'failed';
          terminalError ??= record.body.reason ?? `runtime ${record.body.kind}`;
          resolveDone();
        }
      }
    };

    let quotaFailure: ExtractedProviderFailure | undefined;
    const onFailure = (evidence: ExtractedProviderFailure): void => {
      if (isQuotaOrRateLimitError(evidence)) quotaFailure = evidence;
      if (
        isThinkingSignatureMismatchError(evidence.reason ?? undefined) ||
        isContextOverflowError(evidence.reason ?? undefined)
      ) {
        return;
      }
      if (this.deps.stateMachine) {
        recordCoordinatorProviderFailure({
          stateMachine: this.deps.stateMachine,
          provider,
          credentialFingerprint,
          evidence,
        });
      }
    };

    managed.rawEventListeners.add(onRaw);
    managed.providerFailureListeners.add(onFailure);

    const turnAbortController = new AbortController();
    managed.turnAbortControllerRef.current = turnAbortController;
    managed.inFlight = {
      messageId: input.messageId,
      abort: (reason) => {
        turnAbortController.abort(reason);
        if (terminalStatus === undefined) {
          terminalStatus = 'aborted';
          terminalError = reason;
          resolveDone();
        }
      },
      sealPreSteerText: (createdAt, steerId) => sealInterimText(createdAt, `steer-${steerId}`),
      unsuppressStream: () => {
        if (!suppressTextStream) return;
        suppressTextStream = false;
        assistantText = '';
        sawToolCall = false;
        pendingParagraphBreak = false;
        lastActivityKey = null;
      },
      maxSealedAt: () => maxSealedAt,
      noteMinNextCreatedAt: (at) => {
        minNextCreatedAt = Math.max(minNextCreatedAt, at);
      },
      refreshActivity: () => {
        lastActivityKey = null;
        const activeTool = [...activeTools.values()].at(-1);
        if (activeTool !== undefined) publishActivity('tool', activeTool);
        else publishActivity('awaiting_model');
      },
      beginInterruptDelivery: () => {
        interruptDeliveriesInFlight += 1;
      },
      endInterruptDelivery: (outcome) => {
        interruptDeliveriesInFlight = Math.max(0, interruptDeliveriesInFlight - 1);
        if (outcome.landed === 'prompted') {
          interruptAbortedPreSteerTurn = false;
          terminalStatus = undefined;
          terminalError = undefined;
          interruptReplacementRef.current = {
            promptText: outcome.promptText ?? '',
            startedAt: Date.now(),
            madeProgress: false,
            retried: false,
          };
        } else if (
          interruptDeliveriesInFlight === 0 &&
          interruptAbortedPreSteerTurn &&
          outcome.landed === 'rejected' &&
          !turnAbortController.signal.aborted
        ) {
          interruptAbortedPreSteerTurn = false;
          terminalStatus ??= 'failed';
          terminalError ??= 'interrupt steer delivery rejected after abort';
          resolveDone();
        }
      },
    };
    const activeOpening = this.openingTurns.get(managed.threadId);
    if (activeOpening !== undefined) {
      this.openingTurns.delete(managed.threadId);
      activeOpening.resolveDone();
    }
    const ownerMessageIds = input.ownerMessageIds ?? [];
    managed.turnPromptRef.current = input.prompt;
    managed.turnOwnerMessageIdsRef.current = ownerMessageIds;
    managed.turnIdRef.current = input.messageId ?? `${managed.threadId}-${newRecordId()}`;
    managed.turnProjectIdRef.current = input.projectId ?? managed.projectId ?? null;
    if (managed.turnLockFile !== undefined) {
      const restricted = restrictedTurnKind(this.deps.db, input.prompt);
      writeTurnLockFile(
        managed.turnLockFile,
        restricted !== null ? `locked:${restricted}` : 'open',
      );
    }

    try {
      const coldOpenSteerNotes: string[] = [];
      if (input.messageId !== undefined) {
        const coldSteers = this.deps.db
          .select()
          .from(coordinatorInput)
          .where(
            and(
              eq(coordinatorInput.threadId, managed.threadId),
              eq(coordinatorInput.stepId, input.messageId),
              eq(coordinatorInput.kind, 'steer'),
              eq(coordinatorInput.state, 'pending'),
            ),
          )
          .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
          .all();
        if (coldSteers.length > 0) {
          const mergedOwners = new Set(managed.turnOwnerMessageIdsRef.current);
          let hasNewOwners = false;
          for (const steerRow of coldSteers) {
            try {
              consumeCoordinatorInput(this.deps.db, inputRequestId(steerRow));
            } catch (error) {
              if (error instanceof HttpError && error.status === 409) continue;
              throw error;
            }
            coldOpenSteerNotes.push(steerRow.content);
            for (const oid of steerRow.ownerMessageIds ?? []) {
              mergedOwners.add(oid);
              hasNewOwners = true;
            }
          }
          if (hasNewOwners) {
            managed.turnOwnerMessageIdsRef.current = [...mergedOwners];
            managed.inFlight?.unsuppressStream?.();
            this.deps.hub?.publish(managed.teamId, () => ({ type: 'chief.updated' }));
          }
        }
      }
      const combinedPromptText =
        coldOpenSteerNotes.length > 0
          ? `${promptText}\n\n${coldOpenSteerNotes.join('\n\n')}`
          : promptText;
      const isHandoff = managed.pendingHandoff;
      managed.pendingHandoff = false;
      const initial = this.composeTurnPrompt(managed, combinedPromptText, {
        isHandoff,
        includeMemoryTail: true,
      });
      let nextPrompt = initial.text;
      const poolAtStart =
        managed.runtime === 'pi'
          ? null
          : this.selectAccount(managed.teamId, managed.runtime, managed.model);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt === 0 && poolAtStart?.kind === 'exhausted') {
          terminalStatus = 'failed';
          terminalError = coordinatorAccountsExhaustedMessage(poolAtStart);
          break;
        }
        publishActivity('awaiting_model');
        const outcome = await managed.live.prompt(nextPrompt);
        if (outcome.kind !== 'rejected' && input.messageId !== undefined) {
          const stepIdForSteer = input.messageId;
          queueMicrotask(() => {
            if (this.hasActiveTurn(managed.threadId)) {
              void this.deliverPendingSteers(managed.threadId, stepIdForSteer).catch(() => {});
            }
          });
        }
        if (attempt === 0 && initial.memoryCurrent !== null && outcome.kind !== 'rejected') {
          markSessionMemoryDelivered(managed.threadId, initial.memoryCurrent, this.deps.db);
        }
        if (outcome.kind === 'rejected') {
          terminalStatus = 'failed';
          terminalError = `${outcome.code}: ${outcome.reason}`;
          if (
            attempt === 0 &&
            (isThinkingSignatureMismatchError(terminalError) ||
              isContextOverflowError(terminalError))
          ) {
            // Fall through to self-healing below.
          } else if (this.deps.stateMachine) {
            recordCoordinatorProviderFailure({
              stateMachine: this.deps.stateMachine,
              provider,
              credentialFingerprint,
              evidence: { failure: outcome.code, reason: outcome.reason },
            });
          }
          resolveDone();
        }
        await done;
        await managed.live.waitForIdle();
        while (retrySpuriousInterruptAbortPrompt !== null && !turnAbortController.signal.aborted) {
          const resendPrompt = retrySpuriousInterruptAbortPrompt;
          retrySpuriousInterruptAbortPrompt = null;
          const retryDelayMs = this.deps.spuriousInterruptAbortRetryDelayMs ?? 150;
          if (retryDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
          }
          if (turnAbortController.signal.aborted) break;
          terminalStatus = undefined;
          terminalError = undefined;
          done = new Promise<void>((resolve) => {
            resolveDone = resolve;
          });
          if (interruptReplacementRef.current !== null) {
            interruptReplacementRef.current.startedAt = Date.now();
          }
          publishActivity('awaiting_model');
          const resendOutcome = await managed.live.prompt(resendPrompt);
          if (resendOutcome.kind === 'rejected') {
            terminalStatus = 'failed';
            terminalError = `${resendOutcome.code}: ${resendOutcome.reason}`;
            resolveDone();
          }
          await done;
          await managed.live.waitForIdle();
        }

        if (
          attempt === 0 &&
          terminalStatus === 'failed' &&
          sealedSegments.length === 0 &&
          assistantText.trim() === '' &&
          quotaFailure !== undefined &&
          managed.accountId !== undefined &&
          this.deps.hub !== undefined &&
          this.deps.user !== undefined
        ) {
          const settled = settleCoordinatorQuotaFailure(
            {
              db: this.deps.db,
              hub: this.deps.hub,
              machineHub: this.deps.machineHub,
              user: this.deps.user,
              ...(this.deps.logger !== undefined ? { logger: this.deps.logger } : {}),
            },
            {
              teamId: managed.teamId,
              runtime: managed.runtime,
              fromAccountId: managed.accountId,
              model: managed.model,
              resetsAt: quotaResetsAtOf(quotaFailure),
            },
          );
          if (settled.kind === 'switched') {
            await this.reopenFreshSession(managed);
            resetTurn();
            quotaFailure = undefined;
            nextPrompt = this.composeTurnPrompt(managed, combinedPromptText, {
              isHandoff: true,
              includeMemoryTail: false,
            }).text;
            continue;
          }
          terminalError = coordinatorAccountsExhaustedMessage(settled);
        }
        if (
          attempt === 0 &&
          terminalStatus === 'failed' &&
          sealedSegments.length === 0 &&
          assistantText.trim() === '' &&
          isContextOverflowError(terminalError)
        ) {
          const route = await this.compactAfterOverflow(managed);
          resetTurn();
          if (route === 'handoff') {
            nextPrompt = this.composeTurnPrompt(managed, combinedPromptText, {
              isHandoff: true,
              includeMemoryTail: false,
            }).text;
          }
          continue;
        }
        if (
          attempt === 0 &&
          terminalStatus === 'failed' &&
          sealedSegments.length === 0 &&
          assistantText.trim() === '' &&
          isThinkingSignatureMismatchError(terminalError)
        ) {
          this.deps.logger?.warn?.(
            {
              event: 'oar_coordinator_thinking_mismatch_handoff',
              sessionId: managed.sessionId,
              threadId: managed.threadId,
              previousRuntimeSessionId: managed.live.runtimeSessionId,
            },
            'Anthropic thinking signature mismatch on resumed session; opening fresh native session with bounded handoff',
          );
          if (input.messageId !== undefined) {
            emitLangfuseScore({
              traceId: otlpTraceIdOfStep({
                kind: 'chief',
                buildId: managed.threadId,
                stepId: input.messageId,
              }),
              name: 'turn_retry',
              value: 0,
              ...(terminalError !== undefined ? { comment: terminalError } : {}),
            });
          }
          await this.reopenFreshSession(managed);
          resetTurn();
          nextPrompt = this.composeTurnPrompt(managed, combinedPromptText, {
            isHandoff: true,
            includeMemoryTail: false,
          }).text;
          continue;
        }
        if (
          attempt === 0 &&
          terminalStatus === 'failed' &&
          sealedSegments.length === 0 &&
          assistantText.trim() === '' &&
          isAcpHistoryOnlySessionError(terminalError)
        ) {
          this.deps.logger?.warn?.(
            {
              event: 'oar_coordinator_history_only_handoff',
              sessionId: managed.sessionId,
              threadId: managed.threadId,
              previousRuntimeSessionId: managed.live.runtimeSessionId,
            },
            'ACP session became history-only after unconfirmed stop; opening fresh native session with bounded handoff',
          );
          await this.reopenFreshSession(managed);
          resetTurn();
          nextPrompt = this.composeTurnPrompt(managed, combinedPromptText, {
            isHandoff: true,
            includeMemoryTail: false,
          }).text;
          continue;
        }
        break;
      }

      const finalStatus = terminalStatus ?? 'completed';
      if (finalStatus === 'failed' && isAcpHistoryOnlySessionError(terminalError)) {
        await this.reopenFreshSession(managed).catch((error: unknown) => {
          this.deps.logger?.warn?.(
            {
              event: 'oar_coordinator_history_only_reset_failed',
              sessionId: managed.sessionId,
              threadId: managed.threadId,
              error,
            },
            'Failed to reset history-only coordinator session after failed turn',
          );
        });
      }
      const finalAssistantText = assistantText.trim();
      const measuredTtftMs =
        firstTokenAt !== undefined ? Math.max(0, firstTokenAt - turnStartAt) : null;
      if (!recordedTtft && measuredTtftMs !== null) {
        const usageStepId = input.messageId ?? `${managed.sessionId}:${managed.live.runEpoch}`;
        try {
          this.deps.db
            .update(chiefTurnUsage)
            .set({ ttftMs: sql`coalesce(${chiefTurnUsage.ttftMs}, ${measuredTtftMs})` })
            .where(
              and(
                eq(chiefTurnUsage.stepId, usageStepId),
                eq(chiefTurnUsage.threadId, managed.threadId),
              ),
            )
            .run();
        } catch {}
      }
      const ttftBucket = classifyTtftBucket({
        coldOpen: timing?.coldOpen ?? false,
        compacting: compactingAtTurnStart,
      });
      if (measuredTtftMs !== null) {
        this.ttftMetrics.record({ bucket: ttftBucket, ttftMs: measuredTtftMs });
      }
      this.deps.logger?.info?.(
        {
          event: 'oar_coordinator_turn_timing',
          threadId: managed.threadId,
          sessionId: managed.sessionId,
          kind: input.kind,
          runtime: managed.runtime,
          ...(managed.model !== undefined ? { model: managed.model } : {}),
          ...(managed.effort !== undefined ? { effort: managed.effort } : {}),
          coldOpen: timing?.coldOpen ?? false,
          ttftBucket,
          sessionOpenMs: timing?.sessionOpenMs ?? 0,
          ttftMs: measuredTtftMs,
          firstTextMs: firstTextAt !== undefined ? Math.max(0, firstTextAt - turnStartAt) : null,
          totalMs: Math.max(0, Date.now() - turnStartAt),
          toolCount: toolOrder.length,
          status: finalStatus,
        },
        'completed OAR coordinator turn',
      );
      if (input.messageId !== undefined) {
        try {
          const fullModel = (managed.model ?? managed.runtime).trim();
          const slash = fullModel.indexOf('/');
          const otelProvider =
            slash > 0 && slash < fullModel.length - 1 ? fullModel.slice(0, slash) : provider;
          const otelModel =
            slash > 0 && slash < fullModel.length - 1 ? fullModel.slice(slash + 1) : fullModel;
          const combinedOutput = [
            ...sealedSegments,
            ...(finalAssistantText !== '' ? [finalAssistantText] : []),
          ].join('\n\n');
          const records: CoordinatorTurnSpanRecord[] = [
            {
              kind: 'chat',
              input: nextPrompt,
              output: combinedOutput,
              at: turnStartAt,
              endAt: Math.max(turnStartAt, Date.now()),
              ...(firstTokenAt !== undefined ? { firstTokenAt } : {}),
              provider: otelProvider,
              model: otelModel,
              finishReason: finalStatus,
              usage: turnUsage,
              ...(terminalError !== undefined ? { errorMessage: terminalError } : {}),
            },
          ];
          for (const callId of toolOrder) {
            const entry = toolCalls.get(callId);
            if (entry === undefined) continue;
            let parsedArgs = entry.arguments;
            if (parsedArgs === undefined && entry.inputText !== '') {
              try {
                parsedArgs = JSON.parse(entry.inputText) as unknown;
              } catch {
                parsedArgs = entry.inputText;
              }
            }
            records.push({
              kind: 'tool',
              id: entry.id,
              name: entry.name,
              arguments: parsedArgs,
              result: entry.result,
              isError: entry.isError,
              startAt: entry.startAt,
              endAt: entry.endAt,
            });
          }
          emitCoordinatorTurnSpans(
            {
              threadId: managed.threadId,
              stepId: input.messageId,
              provider: otelProvider,
              model: otelModel,
            },
            records,
            this.deps.env,
          );
        } catch {}
      }
      if (
        finalStatus === 'completed' &&
        input.prompt !== COORDINATOR_MEMORY_FLUSH_PROMPT &&
        managed.shadowCompaction !== null
      ) {
        managed.shadowCompaction.incrementalTurns.push({
          prompt: promptText,
          assistantText: finalAssistantText,
          completedAt: nowMs(),
        });
      }
      return {
        sessionId: managed.sessionId,
        runtimeSessionId: managed.live.runtimeSessionId,
        runEpoch: managed.live.runEpoch,
        status: finalStatus,
        assistantText: finalAssistantText,
        ...(sealedSegments.length > 0 ? { sealedSegments: [...sealedSegments] } : {}),
        ...(minNextCreatedAt > 0 ? { minReplyCreatedAt: minNextCreatedAt } : {}),
        ...(terminalError !== undefined ? { error: terminalError } : {}),
      };
    } catch (error) {
      if (this.deps.stateMachine) {
        recordCoordinatorProviderFailure({
          stateMachine: this.deps.stateMachine,
          provider,
          credentialFingerprint,
          evidence: extractProviderFailureFromError(error),
        });
      }
      throw error;
    } finally {
      // Keep turnPromptRef.current latched until the next turn starts so late post-abort MCP calls still fail closed.
      if (managed.turnAbortControllerRef.current === turnAbortController) {
        managed.turnAbortControllerRef.current = null;
      }
      managed.rawEventListeners.delete(onRaw);
      managed.providerFailureListeners.delete(onFailure);
      managed.inFlight = null;
      if (managed.shadowCompaction?.state === 'ready' && !managed.processingQueue) {
        this.applyReadyShadowSwap(managed);
      } else if (
        managed.shadowCompactDue &&
        managed.shadowCompaction === null &&
        input.prompt !== COORDINATOR_MEMORY_FLUSH_PROMPT
      ) {
        this.scheduleBackgroundCompaction(managed);
      } else if (
        managed.queue.length === 0 &&
        !managed.processingQueue &&
        input.prompt !== COORDINATOR_MEMORY_FLUSH_PROMPT
      ) {
        if (managed.compactDue) {
          this.scheduleBackgroundCompaction(managed);
        } else {
          this.schedulePreTtlIdleCompaction(managed);
        }
      }
      void this.drainQueue(managed);
    }
  }

  private clearIdleCompactionTimer(managed: ManagedThreadSession): void {
    if (managed.idleCompactTimer !== null) {
      clearTimeout(managed.idleCompactTimer);
      managed.idleCompactTimer = null;
    }
  }

  private clearBackgroundCompactionTimer(managed: ManagedThreadSession): void {
    if (managed.backgroundCompactTimer !== null) {
      clearTimeout(managed.backgroundCompactTimer);
      managed.backgroundCompactTimer = null;
    }
  }

  private scheduleBackgroundCompaction(managed: ManagedThreadSession): void {
    this.clearBackgroundCompactionTimer(managed);
    const timer = setTimeout(() => {
      managed.backgroundCompactTimer = null;
      if (
        this.threads.get(managed.threadId) !== managed ||
        (!managed.shadowCompactDue && !managed.compactDue) ||
        managed.shadowCompaction !== null
      ) {
        return;
      }
      managed.shadowCompactDue = false;
      managed.compactDue = false;
      this.startShadowCompaction(managed, 'context_threshold');
    }, 0);
    timer.unref?.();
    managed.backgroundCompactTimer = timer;
  }

  private resolveModelCacheTtlMs(managed: ManagedThreadSession): number | null {
    const model = managed.model ?? managed.runtime;
    const slash = model.indexOf('/');
    const providerId = slash > 0 ? model.slice(0, slash) : '';
    const api = providerId.startsWith('anthropic') ? 'anthropic-messages' : undefined;
    return cacheTtlMsFor(resolveCacheRetentionTier(this.deps.env), model, {
      total: managed.lastTurnCacheWrite ?? 0,
      oneHour: managed.lastTurnCacheWrite1h ?? 0,
      ...(api !== undefined ? { api } : {}),
    });
  }

  private schedulePreTtlIdleCompaction(managed: ManagedThreadSession): void {
    this.clearIdleCompactionTimer(managed);
    const decision = evaluatePreTtlIdleCompaction({
      ttlMs: this.resolveModelCacheTtlMs(managed),
      contextTokens: managed.lastContextTokens,
      cacheRead: managed.lastTurnCacheRead,
      ...(this.deps.preTtlIdleLeadMs !== undefined ? { leadMs: this.deps.preTtlIdleLeadMs } : {}),
    });
    if (!decision.eligible || decision.delayMs === null) return;
    const delayMs = this.deps.preTtlIdleDelayOverrideMs ?? decision.delayMs;
    const timer = setTimeout(() => {
      managed.idleCompactTimer = null;
      if (
        this.threads.get(managed.threadId) !== managed ||
        managed.inFlight !== null ||
        managed.processingQueue ||
        managed.queue.length > 0
      ) {
        return;
      }
      void this.compactThread(managed.threadId, 'idle_pre_ttl').catch((error: unknown) => {
        this.deps.logger?.warn(
          {
            event: 'oar_coordinator_idle_pre_ttl_compaction_failed',
            threadId: managed.threadId,
            error,
          },
          'Wave 3 pre-TTL idle compaction failed; continuing on the current session',
        );
      });
    }, delayMs);
    timer.unref?.();
    managed.idleCompactTimer = timer;
  }

  private async reopenFreshSession(managed: ManagedThreadSession): Promise<void> {
    this.clearIdleCompactionTimer(managed);
    this.clearBackgroundCompactionTimer(managed);
    await managed.live.dispose().catch((error: unknown) => {
      this.deps.logger?.warn?.(
        { event: 'oar_coordinator_dispose_failed', threadId: managed.threadId, error },
        'Failed to dispose coordinator session before a fresh-session handoff',
      );
    });
    clearSessionMemoryPrefix(managed.threadId, this.deps.db);
    this.freezeMemoryPrefix(managed.threadId, managed.teamId, managed.projectId);
    const appendSystemPrompt = await this.loadAppendSystemPrompt({
      teamId: managed.teamId,
      threadId: managed.threadId,
      projectId: managed.projectId,
      runtime: managed.runtime,
      cwd: managed.cwd,
    });
    if (managed.runtime === 'pi') {
      managed.env = {
        ...syncCoordinatorPiAgentDir({
          db: this.deps.db,
          box: this.deps.box,
          ...(this.deps.dataDir !== undefined ? { dataDir: this.deps.dataDir } : {}),
          teamId: managed.teamId,
          allowedProviderIds: coordinatorPiProviderIds(
            this.deps.db,
            managed.teamId,
            providerIdOfModel(managed.model),
          ),
        }),
        ...(managed.turnLockFile !== undefined
          ? { [CAIRN_TURN_LOCK_ENV]: managed.turnLockFile }
          : {}),
      };
    }
    let account: ReturnType<OarCoordinatorSupervisor['selectAccount']> | undefined;
    if (managed.runtime !== 'pi') {
      account = this.selectAccount(managed.teamId, managed.runtime, managed.model);
      if (account.kind === 'selected') {
        managed.accountId = account.account.id;
        managed.accountEnv = account.env;
        this.recordSessionAccount(managed.sessionId, account.account.id);
      }
    }
    managed.credentialFingerprint = this.sessionFingerprints(
      managed.teamId,
      account,
    ).credentialFingerprint;
    try {
      managed.live = await openCoordinatorOarSession({
        sessionId: managed.sessionId,
        runtime: managed.runtime,
        registry: this.registry,
        store: this.deps.store,
        lifecycleStore: this.lifecycleStore,
        cwd: managed.cwd,
        ...(managed.model !== undefined ? { model: managed.model } : {}),
        ...(managed.effort !== undefined ? { effort: managed.effort } : {}),
        ...(managed.env !== undefined ? { env: managed.env } : {}),
        ...(managed.accountEnv !== undefined ? { accountEnv: managed.accountEnv } : {}),
        ...(appendSystemPrompt !== null ? { appendSystemPrompt } : {}),
        mcpServers: managed.mcpMount.mcpServers,
        ...(this.deps.keepaliveTtlMs !== undefined
          ? { keepaliveTtlMs: this.deps.keepaliveTtlMs }
          : {}),
        forceFreshNativeSession: true,
        onRawEvent: (record) => {
          for (const fn of managed.rawEventListeners) fn(record);
        },
        onProviderFailure: (evidence) => {
          for (const fn of managed.providerFailureListeners) fn(evidence);
        },
      });
    } catch (error) {
      await this.disposeManagedSession(managed.threadId, managed).catch(() => undefined);
      throw error;
    }
    managed.pendingSystemPreamble = systemPreambleOf(managed.live, appendSystemPrompt);
    managed.compactDue = false;
  }

  shadowCompactionState(threadId: string): ShadowCompactionInspection | null {
    const managed = this.threads.get(threadId);
    if (!managed) return null;
    const slot = managed.shadowCompaction;
    return {
      state: slot === null ? 'idle' : slot.state,
      incrementalTurns: slot === null ? 0 : slot.incrementalTurns.length,
      processingQueue: managed.processingQueue,
    };
  }

  private applyReadyShadowSwap(managed: ManagedThreadSession): boolean {
    const slot = managed.shadowCompaction;
    if (slot === null || slot.state !== 'ready' || slot.prepared === null) {
      return false;
    }
    if (this.threads.get(managed.threadId) !== managed || managed.inFlight !== null) {
      return false;
    }
    const prepared = slot.prepared;
    const oldLive = managed.live;
    managed.live = prepared.live;
    managed.sessionId = prepared.live.sessionId;
    managed.pendingSystemPreamble = prepared.pendingSystemPreamble;
    managed.credentialFingerprint = prepared.credentialFingerprint;
    if (prepared.accountId !== undefined) managed.accountId = prepared.accountId;
    if (prepared.accountEnv !== undefined) managed.accountEnv = prepared.accountEnv;
    if (prepared.env !== undefined) managed.env = prepared.env;
    managed.compactDue = false;
    managed.shadowCompactDue = false;
    managed.lastContextTokens = undefined;
    managed.lastTurnCacheRead = 0;
    managed.lastTurnCacheWrite = 0;
    managed.lastTurnCacheWrite1h = 0;
    managed.pendingHandoff = true;
    managed.pendingShadowIncrementalTurns = [...slot.incrementalTurns];
    managed.shadowCompaction = null;
    const ts = nowMs();
    this.deps.db
      .update(chiefThread)
      .set({ sessionId: managed.sessionId, sessionOpenedAt: ts, updatedAt: ts })
      .where(eq(chiefThread.id, managed.threadId))
      .run();
    this.recordCompactionAndSchedule(managed, slot.trigger);
    this.noteCompaction(managed, {
      route: prepared.route,
      trigger: slot.trigger,
      flush: prepared.flush,
    });
    void oldLive.dispose().catch((error: unknown) => {
      this.deps.logger?.warn?.(
        { event: 'oar_coordinator_shadow_dispose_old_failed', threadId: managed.threadId, error },
        'Failed to dispose previous coordinator session after shadow compaction swap',
      );
    });
    return true;
  }

  private startShadowCompaction(
    managed: ManagedThreadSession,
    trigger: 'context_threshold' | 'idle_pre_ttl',
  ): void {
    if (this.threads.get(managed.threadId) !== managed) return;
    if (managed.shadowCompaction !== null) return;
    const abortController = new AbortController();
    const timeoutMs = this.deps.shadowCompactionTimeoutMs ?? DEFAULT_SHADOW_COMPACTION_TIMEOUT_MS;
    const slot: ShadowCompactionSlot<LiveCoordinatorSession> = {
      state: 'preparing',
      trigger,
      startedAt: nowMs(),
      incrementalTurns: [],
      abortController,
      promise: Promise.resolve(),
      prepared: null,
    };
    managed.shadowCompaction = slot;

    const run = async (): Promise<void> => {
      const flushSessionRef: { current: LiveCoordinatorSession | null } = { current: null };
      const prewarmedLiveRef: { current: LiveCoordinatorSession | null } = { current: null };
      try {
        const prepared = await runWithShadowTimeout(
          (async () => {
            const flushResult = await (async (): Promise<'done' | 'failed'> => {
              try {
                const flushCreated = await this.deps.store.createSessionIfAbsent({
                  teamId: managed.teamId,
                  kind: 'coordinator',
                  runtime: managed.runtime,
                  parentChiefThreadId: managed.threadId,
                  dispatchClientMessageId: `${managed.threadId}:shadow-flush:${nowMs()}`,
                });
                flushSessionRef.current = await openCoordinatorOarSession({
                  sessionId: flushCreated.session.id,
                  runtime: managed.runtime,
                  registry: this.registry,
                  store: this.deps.store,
                  lifecycleStore: this.lifecycleStore,
                  cwd: managed.cwd,
                  ...(managed.model !== undefined ? { model: managed.model } : {}),
                  ...(managed.effort !== undefined ? { effort: managed.effort } : {}),
                  ...(managed.env !== undefined ? { env: managed.env } : {}),
                  ...(managed.accountEnv !== undefined ? { accountEnv: managed.accountEnv } : {}),
                  mcpServers: managed.mcpMount.mcpServers,
                  forceFreshNativeSession: true,
                });
                const handoff = buildColdStartHandoff(
                  this.deps.db,
                  managed.teamId,
                  managed.threadId,
                );
                const flushPrompt = withHandoff(handoff, COORDINATOR_MEMORY_FLUSH_PROMPT);
                const outcome = await flushSessionRef.current.prompt(flushPrompt);
                if (outcome.kind !== 'rejected') {
                  const ts = nowMs();
                  this.deps.db
                    .update(chiefThread)
                    .set({ memoryFlushedAt: ts, updatedAt: ts })
                    .where(eq(chiefThread.id, managed.threadId))
                    .run();
                  if (
                    flushSessionRef.current.harness.compaction.route === 'native' &&
                    flushSessionRef.current.compact
                  ) {
                    await flushSessionRef.current.compact().catch(() => {});
                  }
                  return 'done';
                }
                return 'failed';
              } catch (error) {
                if (abortController.signal.aborted) throw error;
                this.deps.logger?.warn(
                  {
                    event: 'oar_coordinator_shadow_memory_flush_failed',
                    threadId: managed.threadId,
                    error,
                  },
                  'shadow MEMORY.md flush failed; continuing shadow session prewarm',
                );
                return 'failed';
              } finally {
                if (flushSessionRef.current !== null) {
                  const toClose = flushSessionRef.current;
                  flushSessionRef.current = null;
                  await toClose.dispose().catch(() => {});
                }
              }
            })();

            if (abortController.signal.aborted || this.threads.get(managed.threadId) !== managed) {
              throw new Error('shadow compaction aborted');
            }

            clearSessionMemoryPrefix(managed.threadId, this.deps.db);
            this.freezeMemoryPrefix(managed.threadId, managed.teamId, managed.projectId);
            const appendSystemPrompt = await this.loadAppendSystemPrompt({
              teamId: managed.teamId,
              threadId: managed.threadId,
              projectId: managed.projectId,
              runtime: managed.runtime,
              cwd: managed.cwd,
            });
            let nextEnv = managed.env;
            if (managed.runtime === 'pi') {
              nextEnv = {
                ...syncCoordinatorPiAgentDir({
                  db: this.deps.db,
                  box: this.deps.box,
                  ...(this.deps.dataDir !== undefined ? { dataDir: this.deps.dataDir } : {}),
                  teamId: managed.teamId,
                  allowedProviderIds: coordinatorPiProviderIds(
                    this.deps.db,
                    managed.teamId,
                    providerIdOfModel(managed.model),
                  ),
                }),
                ...(managed.turnLockFile !== undefined
                  ? { [CAIRN_TURN_LOCK_ENV]: managed.turnLockFile }
                  : {}),
              };
            }
            let account: ReturnType<OarCoordinatorSupervisor['selectAccount']> | undefined;
            let nextAccountId = managed.accountId;
            let nextAccountEnv = managed.accountEnv;
            if (managed.runtime !== 'pi') {
              account = this.selectAccount(managed.teamId, managed.runtime, managed.model);
              if (account.kind === 'selected') {
                nextAccountId = account.account.id;
                nextAccountEnv = account.env;
                this.recordSessionAccount(managed.sessionId, account.account.id);
              }
            }
            const nextCredentialFingerprint = this.sessionFingerprints(
              managed.teamId,
              account,
            ).credentialFingerprint;

            managed.shadowEpochSeq += 1;
            const shadowCreated = await this.deps.store.createSessionIfAbsent({
              teamId: managed.teamId,
              kind: 'coordinator',
              runtime: managed.runtime,
              parentChiefThreadId: managed.threadId,
              dispatchClientMessageId: `${managed.threadId}:shadow:${managed.shadowEpochSeq}:${nowMs()}`,
            });
            prewarmedLiveRef.current = await openCoordinatorOarSession({
              sessionId: shadowCreated.session.id,
              runtime: managed.runtime,
              registry: this.registry,
              store: this.deps.store,
              lifecycleStore: this.lifecycleStore,
              cwd: managed.cwd,
              ...(managed.model !== undefined ? { model: managed.model } : {}),
              ...(managed.effort !== undefined ? { effort: managed.effort } : {}),
              ...(nextEnv !== undefined ? { env: nextEnv } : {}),
              ...(nextAccountEnv !== undefined ? { accountEnv: nextAccountEnv } : {}),
              ...(appendSystemPrompt !== null ? { appendSystemPrompt } : {}),
              mcpServers: managed.mcpMount.mcpServers,
              ...(this.deps.keepaliveTtlMs !== undefined
                ? { keepaliveTtlMs: this.deps.keepaliveTtlMs }
                : {}),
              forceFreshNativeSession: true,
              onRawEvent: (record) => {
                for (const fn of managed.rawEventListeners) fn(record);
              },
              onProviderFailure: (evidence) => {
                for (const fn of managed.providerFailureListeners) fn(evidence);
              },
            });

            return {
              live: prewarmedLiveRef.current,
              pendingSystemPreamble: systemPreambleOf(prewarmedLiveRef.current, appendSystemPrompt),
              credentialFingerprint: nextCredentialFingerprint,
              ...(nextAccountId !== undefined ? { accountId: nextAccountId } : {}),
              ...(nextAccountEnv !== undefined ? { accountEnv: nextAccountEnv } : {}),
              ...(nextEnv !== undefined ? { env: nextEnv } : {}),
              flush: flushResult,
              route: 'handoff' as const,
            };
          })(),
          timeoutMs,
          abortController.signal,
        );

        if (
          abortController.signal.aborted ||
          this.threads.get(managed.threadId) !== managed ||
          managed.shadowCompaction !== slot
        ) {
          await prepared.live.dispose().catch(() => {});
          return;
        }

        prewarmedLiveRef.current = null;
        slot.prepared = prepared;
        slot.state = 'ready';
        if (managed.inFlight === null && !managed.processingQueue) {
          this.applyReadyShadowSwap(managed);
        }
      } catch (error) {
        if (flushSessionRef.current !== null) {
          await flushSessionRef.current.dispose().catch(() => {});
        }
        if (prewarmedLiveRef.current !== null) {
          await prewarmedLiveRef.current.dispose().catch(() => {});
        }
        if (managed.shadowCompaction === slot) {
          managed.shadowCompaction = null;
        }
        this.deps.logger?.warn(
          {
            event: 'oar_coordinator_shadow_compaction_aborted',
            threadId: managed.threadId,
            trigger,
            error,
          },
          'shadow compaction aborted; main session continues unaffected',
        );
      }
    };

    slot.promise = run();
  }

  private async compactAfterOverflow(
    managed: ManagedThreadSession,
  ): Promise<CoordinatorCompactionRecord['route']> {
    abortShadowCompactionSlot(managed.shadowCompaction, (live) => live.dispose());
    managed.shadowCompaction = null;
    if (managed.live.harness.compaction.route === 'native' && managed.live.compact) {
      const outcome = await managed.live.compact().catch((error: unknown) => ({
        kind: 'failed',
        reason: String(error),
      }));
      if (outcome.kind !== 'completed') {
        this.deps.logger?.warn(
          { event: 'oar_coordinator_native_compact_failed', threadId: managed.threadId, outcome },
          'native compaction did not complete; continuing in a fresh session with a handoff',
        );
      }
      if (outcome.kind === 'completed') {
        managed.compactDue = false;
        this.noteCompaction(managed, {
          route: 'native',
          trigger: 'context_overflow',
          flush: 'skipped_overflow',
        });
        return 'native';
      }
    }
    await this.reopenFreshSession(managed);
    this.recordCompactionAndSchedule(managed, 'context_overflow');
    this.noteCompaction(managed, {
      route: 'handoff',
      trigger: 'context_overflow',
      flush: 'skipped_overflow',
    });
    return 'handoff';
  }

  private recordCompactionAndSchedule(managed: ManagedThreadSession, reason: string): void {
    const markerId = recordCompactionMarker(
      { db: this.deps.db, hub: this.deps.convHub },
      {
        threadId: managed.threadId,
        firstKept: `${managed.sessionId}:epoch-${managed.live.runEpoch}`,
        entries: 1,
        reason,
        summaryChars: 0,
      },
    );
    if (markerId !== null && this.deps.user !== undefined) {
      scheduleCompactionSummary(
        {
          db: this.deps.db,
          box: this.deps.box,
          logger: this.deps.logger,
        },
        {
          teamId: managed.teamId,
          userId: this.deps.user.id,
          threadId: managed.threadId,
        },
        markerId,
      );
    }
  }

  private noteCompaction(managed: ManagedThreadSession, record: CoordinatorCompactionRecord): void {
    managed.compactions.push(record);
    this.deps.logger?.info?.(
      {
        event: 'oar_coordinator_compaction',
        sessionId: managed.sessionId,
        threadId: managed.threadId,
        runtime: managed.runtime,
        ...record,
      },
      'compacted OAR coordinator context',
    );
  }

  async compactThread(
    threadId: string,
    trigger: 'context_threshold' | 'idle_pre_ttl',
  ): Promise<CoordinatorCompactionRecord> {
    const managed = this.threads.get(threadId);
    if (!managed) throw notFound(`coordinator session for thread ${threadId}`);
    if (managed.inFlight !== null || managed.processingQueue) {
      throw new HttpError(409, 'chief thread turn in flight (回合中不压缩)');
    }
    managed.processingQueue = true;
    try {
      const record = await this.compactIdleThread(managed, trigger);
      if (this.threads.get(threadId) === managed) {
        this.noteCompaction(managed, record);
      }
      return record;
    } finally {
      managed.processingQueue = false;
      void this.drainQueue(managed);
    }
  }

  private async runPreCompactionMemoryFlush(
    managed: ManagedThreadSession,
  ): Promise<'done' | 'failed'> {
    const flushed = await this.executeTurn(managed, {
      teamId: managed.teamId,
      threadId: managed.threadId,
      kind: 'automation_wake',
      prompt: COORDINATOR_MEMORY_FLUSH_PROMPT,
      suppressTextStream: true,
    }).catch((error: unknown) => {
      this.deps.logger?.warn(
        { event: 'oar_coordinator_memory_flush_failed', threadId: managed.threadId, error },
        'MEMORY.md flush turn failed before compaction',
      );
      return null;
    });
    if (flushed?.status === 'completed') {
      const ts = nowMs();
      this.deps.db
        .update(chiefThread)
        .set({ memoryFlushedAt: ts, updatedAt: ts })
        .where(eq(chiefThread.id, managed.threadId))
        .run();
      return 'done';
    }
    return 'failed';
  }

  private async compactIdleThread(
    managed: ManagedThreadSession,
    trigger: 'context_threshold' | 'idle_pre_ttl',
  ): Promise<CoordinatorCompactionRecord> {
    this.clearIdleCompactionTimer(managed);
    this.clearBackgroundCompactionTimer(managed);
    const flush = await this.runPreCompactionMemoryFlush(managed);
    if (this.threads.get(managed.threadId) !== managed) {
      return { route: 'handoff', trigger, flush };
    }
    if (managed.live.harness.compaction.route === 'native' && managed.live.compact) {
      const outcome = await managed.live.compact();
      if (this.threads.get(managed.threadId) !== managed) {
        return { route: 'native', trigger, flush };
      }
      if (outcome.kind === 'completed') {
        managed.compactDue = false;
        managed.lastContextTokens = undefined;
        managed.lastTurnCacheRead = 0;
        managed.lastTurnCacheWrite = 0;
        managed.lastTurnCacheWrite1h = 0;
        this.recordCompactionAndSchedule(managed, trigger);
        return { route: 'native', trigger, flush };
      }
    }
    await this.reopenFreshSession(managed);
    managed.lastContextTokens = undefined;
    managed.lastTurnCacheRead = 0;
    managed.lastTurnCacheWrite = 0;
    managed.lastTurnCacheWrite1h = 0;
    managed.pendingHandoff = true;
    this.recordCompactionAndSchedule(managed, trigger);
    return {
      route: 'handoff',
      trigger,
      flush,
    };
  }

  async contextBreakdown(threadId: string): Promise<ContextBreakdown | null> {
    const managed = this.threads.get(threadId);
    if (!managed?.live.contextBreakdown) return null;
    return managed.live.contextBreakdown();
  }

  async switchModelOrEffort(
    threadId: string,
    opts: {
      readonly runtime?: CoordinatorHarnessRuntime;
      readonly provider?: string;
      readonly model?: string;
      readonly effort?: string;
    },
  ): Promise<{
    readonly ok: boolean;
    readonly mode: 'hot_switch' | 'cold_reopen' | 'unchanged';
    readonly reason?: string;
  }> {
    const managed = this.threads.get(threadId);
    if (!managed) return { ok: true, mode: 'unchanged' };
    if (managed.inFlight !== null || managed.processingQueue) {
      throw new HttpError(409, 'chief thread turn in flight');
    }
    if (opts.runtime !== undefined && opts.runtime !== managed.runtime) {
      await this.disposeThreadSession(threadId);
      return { ok: true, mode: 'cold_reopen' };
    }
    managed.processingQueue = true;
    try {
      let hotSwitched = false;
      let needsColdReopen = false;
      const wireModel =
        opts.model !== undefined
          ? canonicalHarnessWireModel(managed.runtime, opts.model, opts.provider)
          : undefined;
      if (wireModel !== undefined) {
        const acpAgentChanged =
          managed.runtime === 'acp' &&
          parseAcpWireModel(managed.model)?.agentId !== parseAcpWireModel(wireModel)?.agentId;
        if (acpAgentChanged) {
          needsColdReopen = true;
        } else if (managed.live.setModel) {
          const outcome = await managed.live.setModel(wireModel);
          if (outcome.kind === 'accepted') {
            managed.model = wireModel;
            hotSwitched = true;
          } else {
            needsColdReopen = true;
          }
        } else {
          needsColdReopen = true;
        }
      }
      if (opts.effort !== undefined && !needsColdReopen) {
        if (managed.live.setEffort) {
          const outcome = await managed.live.setEffort(opts.effort);
          if (outcome.kind === 'accepted') {
            managed.effort = opts.effort;
            hotSwitched = true;
          } else {
            needsColdReopen = true;
          }
        } else {
          needsColdReopen = true;
        }
      }
      if (needsColdReopen) {
        if (wireModel !== undefined) managed.model = wireModel;
        if (opts.effort !== undefined) managed.effort = opts.effort;
        await this.reopenFreshSession(managed);
        managed.pendingHandoff = true;
        return { ok: true, mode: 'cold_reopen' };
      }
      return { ok: true, mode: hotSwitched ? 'hot_switch' : 'unchanged' };
    } finally {
      managed.processingQueue = false;
      void this.drainQueue(managed);
    }
  }

  async askSideQuestion(
    threadId: string,
    question: string,
    model?: string,
  ): Promise<SideQuestionResult> {
    const managed = this.threads.get(threadId);
    if (!managed?.live.runtimeImpl || !managed.live.installation) {
      return { kind: 'failed', reason: 'no_live_coordinator_session' };
    }
    return askSideQuestion(managed.live.runtimeImpl, managed.live.installation, {
      sessionId: managed.live.runtimeSessionId,
      cwd: managed.cwd,
      question,
      ...(model !== undefined ? { model } : {}),
    });
  }

  harnessReport(threadId: string): CoordinatorHarnessReport | null {
    const managed = this.threads.get(threadId);
    if (!managed) return null;
    return {
      runtime: managed.runtime,
      droppedOptions: managed.live.harness.droppedOptions,
      degradations: managed.live.harness.degradations,
      compactions: [...managed.compactions],
    };
  }

  private async drainQueue(managed: ManagedThreadSession): Promise<void> {
    if (this.threads.get(managed.threadId) !== managed) return;
    if (managed.processingQueue || managed.inFlight !== null) return;
    managed.processingQueue = true;
    let drained = false;
    try {
      while (
        this.threads.get(managed.threadId) === managed &&
        managed.queue.length > 0 &&
        managed.inFlight === null
      ) {
        this.applyReadyShadowSwap(managed);
        const next = managed.queue.shift();
        if (!next) break;
        drained = true;
        try {
          const result = await this.executeTurn(managed, next.input);
          next.resolve(result);
        } catch (error) {
          next.reject(error);
        }
      }
    } finally {
      managed.processingQueue = false;
      if (
        drained &&
        this.threads.get(managed.threadId) === managed &&
        managed.inFlight === null &&
        managed.queue.length === 0
      ) {
        if (managed.compactDue) {
          this.scheduleBackgroundCompaction(managed);
        } else {
          this.schedulePreTtlIdleCompaction(managed);
        }
      }
    }
  }

  /** Stop the active Coordinator turn on `threadId` and flush the stream. */
  async stopTurn(threadId: string, _messageId?: string): Promise<{ delegated: boolean }> {
    const managed = this.threads.get(threadId);
    if (!managed || managed.inFlight === null) {
      const opening = this.openingTurns.get(threadId);
      if (opening !== undefined) {
        opening.aborted = true;
        opening.reason = 'Stopped by owner';
        await opening.done;
        promoteOrphanedPendingSteers(this.deps.db, threadId);
        const hasPendingDbInput =
          this.deps.db
            .select({ id: coordinatorInput.id })
            .from(coordinatorInput)
            .where(
              and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'pending')),
            )
            .limit(1)
            .get() !== undefined;
        if (hasPendingDbInput) {
          wakeCoordinator(threadId);
        } else if (!this.hasActiveTurn(threadId)) {
          settleChiefActiveRun(this.deps.db, threadId);
          const teamId = this.deps.db
            .select({ teamId: chiefThread.teamId })
            .from(chiefThread)
            .where(eq(chiefThread.id, threadId))
            .get()?.teamId;
          if (teamId !== undefined) {
            this.deps.hub?.publish(teamId, () => ({ type: 'chief.updated' }));
          }
        }
        return { delegated: true };
      }
      throw new HttpError(409, 'no chief turn in flight (Coordinator 当前没有在回复)');
    }
    const queued = managed.queue.splice(0);
    this.threads.delete(threadId);
    managed.inFlight.abort('Stopped by owner');
    await this.disposeManagedSession(threadId, managed);

    if (queued.length > 0) {
      void (async () => {
        for (const next of queued) {
          try {
            const result = await this.runTurn(next.input);
            next.resolve(result);
          } catch (error) {
            next.reject(error);
          }
        }
      })();
    }

    promoteOrphanedPendingSteers(this.deps.db, threadId);
    const hasPendingDbInput =
      this.deps.db
        .select({ id: coordinatorInput.id })
        .from(coordinatorInput)
        .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'pending')))
        .limit(1)
        .get() !== undefined;
    if (hasPendingDbInput) {
      wakeCoordinator(threadId);
    } else if (queued.length === 0 && !this.hasActiveTurn(threadId)) {
      settleChiefActiveRun(this.deps.db, threadId);
      this.deps.hub?.publish(managed.teamId, () => ({ type: 'chief.updated' }));
    }

    return { delegated: true };
  }

  /** Deliver pending steer inputs into the currently running OAR Coordinator turn. */
  async deliverPendingSteers(threadId: string, stepId: string): Promise<{ steered: boolean }> {
    const managed = this.threads.get(threadId);
    if (!managed || managed.inFlight === null) return { steered: false };
    const delivery = managed.steerDeliveries.then(async () => {
      const stillRunning = () =>
        this.threads.get(threadId) === managed &&
        managed.inFlight !== null &&
        managed.inFlight.messageId === stepId;
      if (!stillRunning()) return { steered: false };
      const rows = this.deps.db
        .select()
        .from(coordinatorInput)
        .where(
          and(
            eq(coordinatorInput.threadId, threadId),
            eq(coordinatorInput.stepId, stepId),
            eq(coordinatorInput.kind, 'steer'),
            eq(coordinatorInput.state, 'pending'),
          ),
        )
        .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
        .all();
      let steered = false;
      for (const row of rows) {
        if (!stillRunning()) break;
        const current = this.deps.db
          .select({ state: coordinatorInput.state })
          .from(coordinatorInput)
          .where(eq(coordinatorInput.id, row.id))
          .get();
        if (current?.state !== 'pending') continue;
        managed.inFlight?.beginInterruptDelivery?.();
        let landed: 'prompted' | 'queued' | 'steered' | 'rejected' = 'rejected';
        let deliveredRejected = false;
        try {
          const result = await managed.live.deliver(
            row.content,
            buildInterruptDeliverOptions({
              inputId: runtimeInputIdForClientMessage(row.id),
            }),
          );
          landed = result.landed;
          deliveredRejected = result.landed === 'rejected';
        } finally {
          managed.inFlight?.endInterruptDelivery?.({
            landed,
            promptText: row.content,
          });
        }
        if (deliveredRejected) continue;
        try {
          consumeCoordinatorInput(this.deps.db, inputRequestId(row));
        } catch (error) {
          if (error instanceof HttpError && error.status === 409) continue;
          throw error;
        }
        steered = true;
        if (!stillRunning()) break;
        const ownerIds = row.ownerMessageIds ?? [];
        if (ownerIds.length > 0) {
          managed.inFlight?.unsuppressStream?.();
          const merged = new Set(managed.turnOwnerMessageIdsRef.current);
          for (const id of ownerIds) merged.add(id);
          managed.turnOwnerMessageIdsRef.current = [...merged];
        }
        const earliestOwner =
          ownerIds.length > 0
            ? this.deps.db
                .select({ id: chiefMessage.id, createdAt: chiefMessage.createdAt })
                .from(chiefMessage)
                .where(and(eq(chiefMessage.threadId, threadId), inArray(chiefMessage.id, ownerIds)))
                .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
                .get()
            : undefined;
        const earliestOwnerAt = earliestOwner?.createdAt ?? row.createdAt;
        const priorRow =
          ownerIds.length > 0
            ? this.deps.db
                .select({ createdAt: chiefMessage.createdAt })
                .from(chiefMessage)
                .where(
                  and(
                    eq(chiefMessage.threadId, threadId),
                    notInArray(chiefMessage.id, ownerIds),
                    lt(chiefMessage.createdAt, earliestOwnerAt + 1),
                  ),
                )
                .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
                .limit(1)
                .get()
            : undefined;
        const priorAt = priorRow?.createdAt;
        const priorSealedAt = managed.inFlight?.maxSealedAt?.() ?? null;
        const baseSealAt =
          priorAt !== undefined
            ? Math.max(priorAt, earliestOwnerAt - 1)
            : Math.max(1, earliestOwnerAt - 1);
        const sealAt = priorSealedAt !== null ? Math.max(baseSealAt, priorSealedAt) : baseSealAt;
        const bumpedOwners = ownerIds.length > 0 && sealAt >= earliestOwnerAt;
        if (bumpedOwners) {
          const bumpedAt = sealAt + 1;
          this.deps.db
            .update(chiefMessage)
            .set({ createdAt: bumpedAt })
            .where(and(eq(chiefMessage.threadId, threadId), inArray(chiefMessage.id, ownerIds)))
            .run();
          managed.inFlight?.noteMinNextCreatedAt?.(bumpedAt + 1);
        }
        const sealedNow = managed.inFlight?.sealPreSteerText?.(sealAt, row.id) === true;
        if (bumpedOwners && !sealedNow) {
          const updatedOwners = this.deps.db
            .select({
              id: chiefMessage.id,
              role: chiefMessage.role,
              content: chiefMessage.content,
              createdAt: chiefMessage.createdAt,
              projectId: chiefMessage.projectId,
              clientMessageId: chiefMessage.clientMessageId,
              origin: chiefMessage.origin,
            })
            .from(chiefMessage)
            .where(and(eq(chiefMessage.threadId, threadId), inArray(chiefMessage.id, ownerIds)))
            .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
            .all();
          for (const ownerRow of updatedOwners) {
            this.deps.convHub?.publishMessage(threadId, ownerRow);
          }
        }
      }
      if (steered) {
        if (stillRunning()) managed.inFlight?.refreshActivity?.();
        this.deps.hub?.publish(managed.teamId, () => ({ type: 'chief.updated' }));
      }
      return { steered };
    });
    managed.steerDeliveries = delivery.then(
      () => undefined,
      () => undefined,
    );
    return delivery;
  }

  /**
   * Withdraw a runtime-queued input on a live Coordinator OAR session via OAR S3
   * `Session.withdraw(inputId)`. Returns `{ withdrawn: false }` when the thread has no
   * live session or the underlying runtime does not support native withdrawal.
   */
  async withdrawQueuedInput(
    threadId: string,
    inputId: string,
  ): Promise<{ withdrawn: boolean; reason?: string }> {
    const managed = this.threads.get(threadId);
    if (!managed?.live.withdraw) {
      return { withdrawn: false, reason: 'runtime_withdraw_unsupported' };
    }
    const outcome = await managed.live.withdraw(runtimeInputIdForClientMessage(inputId));
    return outcome.kind === 'accepted'
      ? { withdrawn: true }
      : { withdrawn: false, reason: outcome.reason };
  }

  async lastModelRequest(threadId: string): Promise<ModelRequest | null> {
    const managed = this.threads.get(threadId);
    if (!managed?.live.lastModelRequest) return null;
    try {
      return await managed.live.lastModelRequest();
    } catch {
      return null;
    }
  }

  async answerNativeQuestion(
    threadId: string,
    requestId: string,
    answer: UserQuestionAnswer,
  ): Promise<AnswerQuestionOutcome> {
    const managed = this.threads.get(threadId);
    if (!managed?.live.answerQuestion) {
      return {
        kind: 'rejected',
        requestId,
        code: 'unsupported',
        reason: 'live coordinator session does not support host-answered user questions',
      };
    }
    return managed.live.answerQuestion(requestId, answer);
  }

  async forkThreadSession(
    threadId: string,
    options?: { readonly through?: string },
  ): Promise<OarSessionForkResult> {
    const managed = this.threads.get(threadId);
    if (!managed) {
      return {
        ok: false,
        code: 'fork_unsupported',
        reason: 'no live coordinator session for thread',
      };
    }
    return managed.live.forkSession(options);
  }

  async disposeThreadSession(threadId: string): Promise<void> {
    this.reanchorTracker.reset(threadId);
    this.subdirAgentsTracker.clearThread(threadId);
    clearSessionMemoryPrefix(threadId, this.deps.db);
    const managed = this.threads.get(threadId);
    if (!managed) return;
    this.threads.delete(threadId);
    await this.disposeManagedSession(threadId, managed);
  }

  private disposeManagedSession(threadId: string, managed: ManagedThreadSession): Promise<void> {
    managed.inFlight?.abort('Session disposed');
    abortShadowCompactionSlot(managed.shadowCompaction, (live) => live.dispose());
    managed.shadowCompaction = null;
    this.clearIdleCompactionTimer(managed);
    this.clearBackgroundCompactionTimer(managed);
    this.reanchorTracker.reset(threadId);
    clearSessionMemoryPrefix(threadId, this.deps.db);
    if (this.threads.get(threadId) === managed) {
      this.threads.delete(threadId);
    }
    const prev = this.pendingDisposals.get(threadId) ?? Promise.resolve();
    const task = prev
      .catch(() => {})
      .then(async () => {
        try {
          await managed.live.dispose();
        } finally {
          await managed.mcpMount.close();
          if (managed.turnLockFile !== undefined) {
            removeTurnLockFile(managed.turnLockFile);
          }
        }
      })
      .finally(() => {
        if (this.pendingDisposals.get(threadId) === task) {
          this.pendingDisposals.delete(threadId);
        }
      });
    this.pendingDisposals.set(threadId, task);
    return task;
  }

  async disposeAll(): Promise<void> {
    this.disposingAll = true;
    try {
      if (this.openingSessions.size > 0) {
        await Promise.allSettled([...this.openingSessions.values()]);
      }
      for (const threadId of [...this.threads.keys()]) {
        await this.disposeThreadSession(threadId);
      }
    } finally {
      this.disposingAll = false;
    }
  }

  private recordCoordinatorUsage(
    managed: ManagedThreadSession,
    input: CoordinatorTurnInput,
    usagePayload: unknown,
    ttftMs: number | null = null,
  ): {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cacheWrite1h: number;
  } | null {
    if (!usagePayload || typeof usagePayload !== 'object') return null;
    const payload = usagePayload as {
      tokens?: {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
        cacheWrite1h?: number;
      };
      context?: { tokens?: number | null; contextWindow?: number | null };
    };
    const rawTokens = payload.tokens;
    const totCr = typeof rawTokens?.cacheRead === 'number' ? rawTokens.cacheRead : 0;
    const totCw = typeof rawTokens?.cacheWrite === 'number' ? rawTokens.cacheWrite : 0;
    const { input: totIn, output: totOut } = uncachedTokenTotals({
      input: typeof rawTokens?.input === 'number' ? rawTokens.input : 0,
      output: typeof rawTokens?.output === 'number' ? rawTokens.output : 0,
      cacheRead: totCr,
      cacheWrite: totCw,
    });
    const totCw1h = typeof rawTokens?.cacheWrite1h === 'number' ? rawTokens.cacheWrite1h : 0;

    const prev = managed.lastUsageTotals ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
    };
    const deltaIn = totIn >= prev.input ? totIn - prev.input : totIn;
    const deltaOut = totOut >= prev.output ? totOut - prev.output : totOut;
    const deltaCr = totCr >= prev.cacheRead ? totCr - prev.cacheRead : totCr;
    const deltaCw = totCw >= prev.cacheWrite ? totCw - prev.cacheWrite : totCw;
    const deltaCw1h = totCw1h >= prev.cacheWrite1h ? totCw1h - prev.cacheWrite1h : totCw1h;
    if (rawTokens) {
      managed.lastUsageTotals = {
        input: totIn,
        output: totOut,
        cacheRead: totCr,
        cacheWrite: totCw,
        cacheWrite1h: totCw1h,
      };
    }

    const model = managed.model ?? managed.runtime;
    const ctxTokens =
      typeof payload.context?.tokens === 'number' ? payload.context.tokens : undefined;
    const ctxWindow =
      typeof payload.context?.contextWindow === 'number' ? payload.context.contextWindow : null;
    if (ctxTokens !== undefined) {
      managed.lastContextTokens = ctxTokens;
    }
    if (rawTokens) {
      managed.lastTurnCacheRead = deltaCr;
      managed.lastTurnCacheWrite = deltaCw;
      managed.lastTurnCacheWrite1h = deltaCw1h;
    }
    const compactAt =
      ctxWindow !== null && ctxWindow > 0 ? compactionWindow(ctxWindow, model).backgroundAt : null;
    const shadowAt =
      ctxWindow !== null && ctxWindow > 0 && compactAt !== null
        ? shadowCompactionThreshold(ctxWindow, compactAt)
        : compactAt;
    if (ctxTokens !== undefined && compactAt !== null && ctxTokens >= compactAt) {
      managed.compactDue = true;
    } else if (ctxTokens !== undefined && shadowAt !== null && ctxTokens >= shadowAt) {
      managed.shadowCompactDue = true;
    }
    const stepId = input.messageId ?? `${managed.sessionId}:${managed.live.runEpoch}`;
    const hasTokenDelta = deltaIn !== 0 || deltaOut !== 0 || deltaCr !== 0 || deltaCw !== 0;

    try {
      if (hasTokenDelta) {
        upsertTokenUsageWithCost(this.deps.db, {
          buildId: managed.threadId,
          teamId: managed.teamId,
          model,
          delta: {
            input: deltaIn,
            output: deltaOut,
            cacheRead: deltaCr,
            cacheWrite: deltaCw,
          },
        });
      }
      if (hasTokenDelta || ctxTokens !== undefined) {
        const now = nowMs();
        this.deps.db
          .insert(chiefTurnUsage)
          .values({
            stepId,
            threadId: managed.threadId,
            model,
            input: deltaIn,
            output: deltaOut,
            cacheRead: deltaCr,
            cacheWrite: deltaCw,
            cacheWrite1h: deltaCw1h,
            ttftMs,
            contextTokens: ctxTokens ?? null,
            contextWindow: ctxWindow,
            compactAt,
            createdAt: now,
            firstReportAt: now,
          })
          .onConflictDoUpdate({
            target: [chiefTurnUsage.stepId, chiefTurnUsage.model],
            set: {
              input: sql`${chiefTurnUsage.input} + ${deltaIn}`,
              output: sql`${chiefTurnUsage.output} + ${deltaOut}`,
              cacheRead: sql`${chiefTurnUsage.cacheRead} + ${deltaCr}`,
              cacheWrite: sql`${chiefTurnUsage.cacheWrite} + ${deltaCw}`,
              cacheWrite1h: sql`${chiefTurnUsage.cacheWrite1h} + ${deltaCw1h}`,
              ...(ttftMs !== null
                ? { ttftMs: sql`coalesce(${chiefTurnUsage.ttftMs}, ${ttftMs})` }
                : {}),
              createdAt: now,
              ...(ctxTokens !== undefined
                ? { contextTokens: ctxTokens, contextWindow: ctxWindow, compactAt }
                : {}),
            },
          })
          .run();
      }
    } catch (error) {
      this.deps.logger?.warn?.(
        { event: 'oar_coordinator_usage_record_failed', threadId: managed.threadId, error },
        'failed to record OAR coordinator usage',
      );
    }
    return {
      input: deltaIn,
      output: deltaOut,
      cacheRead: deltaCr,
      cacheWrite: deltaCw,
      cacheWrite1h: deltaCw1h,
    };
  }
}

export interface NoToolsOarTurnOptions {
  readonly prompt: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly appendSystemPrompt?: string;
  readonly runtime?: CoordinatorHarnessRuntime;
  readonly registry?: CoordinatorRuntimeRegistry;
  readonly runtimeOverride?: Runtime;
  readonly env?: Record<string, string>;
}

export interface NoToolsOarTurnResult {
  readonly assistantText: string;
  readonly runtimeSessionId: string;
  readonly status: 'completed' | 'failed' | 'aborted';
  readonly error?: string;
}

/**
 * Stateless, no-tools OAR turn helper for background coordinator turns.
 * Opens a fresh OAR session with `mcpServers: []`, runs one prompt, collects the
 * assistant text, and disposes the session cleanly.
 */
export async function runNoToolsOarTurn(
  options: NoToolsOarTurnOptions,
): Promise<NoToolsOarTurnResult> {
  const registry = options.registry ?? createCoordinatorRuntimeRegistry();
  const runtime = options.runtimeOverride ?? registry.get(options.runtime ?? 'pi');
  const client = createOarRuntimeClient(runtime, 'coordinator-no-tools');
  const installation = await client.probeInstallation();
  if (installation.kind !== 'available') {
    throw new Error(`No-tools OAR runtime is unavailable: ${installation.kind}`);
  }
  const inlineAppend =
    options.appendSystemPrompt !== undefined &&
    runtime.refusedSessionOptions?.appendSystemPrompt !== undefined;
  const sessionOptions = {
    cwd: options.cwd ?? process.cwd(),
    mcpServers: [] as McpServer[],
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(!inlineAppend && options.appendSystemPrompt !== undefined
      ? { appendSystemPrompt: options.appendSystemPrompt }
      : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  };
  const promptText = inlineAppend
    ? `${options.appendSystemPrompt}\n\n${options.prompt}`
    : options.prompt;
  const oarSession = await client.openSession(installation, sessionOptions);
  let assistantText = '';
  let sawToolCall = false;
  let status: 'completed' | 'failed' | 'aborted' = 'completed';
  let error: string | undefined;

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const unsubscribe = oarSession.rawEvents(
    (record) => {
      const failure = extractProviderFailureFromRawEvent(record);
      if (failure && error === undefined) {
        error = `${failure.failure}: ${failure.reason ?? 'turn failed'}`;
      }
      if (record.kind === 'frame' && record.agentPath.length === 0) {
        for (const event of record.body.events) {
          if (event.kind === 'text_delta') {
            if (sawToolCall) {
              assistantText = '';
              sawToolCall = false;
            }
            assistantText += event.text;
          } else if (event.kind === 'tool_call_started' || event.kind === 'tool_call_ended') {
            sawToolCall = true;
          } else if (event.kind === 'turn_ended') {
            if (event.outcome.kind === 'completed') {
              status = 'completed';
            } else if (event.outcome.kind === 'aborted') {
              status = 'aborted';
            } else {
              status = 'failed';
              error ??= `${event.outcome.failure}: ${event.outcome.reason}`;
            }
            resolveDone();
          } else if (event.kind === 'input_dropped') {
            status = 'failed';
            error ??= event.reason;
            resolveDone();
          }
        }
      } else if (record.kind === 'response') {
        if (record.body.kind === 'rejected') {
          status = 'failed';
          error ??= `${record.body.code}: ${record.body.reason}`;
          resolveDone();
        } else if (record.body.kind === 'exited' || record.body.kind === 'released') {
          status = 'failed';
          error ??= record.body.reason ?? `runtime ${record.body.kind}`;
          resolveDone();
        }
      }
    },
    { sessionId: oarSession.id, afterSeq: -1 },
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (error === undefined) {
          status = 'aborted';
          error = `no-tools turn timed out after ${options.timeoutMs}ms`;
        }
        resolveDone();
      }, options.timeoutMs);
      timer.unref?.();
    }
    const outcome = await oarSession.prompt(promptText);
    if (outcome.kind === 'rejected') {
      status = 'failed';
      error = `${outcome.code}: ${outcome.reason}`;
      resolveDone();
    }
    await done;
    return {
      assistantText,
      runtimeSessionId: oarSession.id,
      status,
      ...(error !== undefined ? { error } : {}),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    unsubscribe();
    await oarSession.dispose();
  }
}
