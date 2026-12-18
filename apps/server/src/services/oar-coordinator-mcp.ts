import { fileURLToPath } from 'node:url';
import {
  buildCredentialFreeMcpServers,
  buildHostToolsBridgeMcpServer,
  CAIRN_BUILTIN_SKILL_RESOURCES,
  CAIRN_MCP_SERVER_NAME,
  type CredentialFreeMcpServerSpec,
  type HostResourceDefinition,
  type HostToolDefinition,
  type HostToolsBridge,
  type McpServer,
  startHostToolsBridge,
} from '@cairn/oar-runtime';
import {
  ASK_USER_TOOL_INPUT_SCHEMA,
  askUserQuestionSchema,
  chiefIdFormat,
  derivePlaceholderTitle,
  type GitIdentity,
  imPlatformOfTranscriptRow,
  isChiefConversationId,
  latestGitReceipt,
  localCommitIdentity,
  PLACEHOLDER_TITLE_FALLBACK,
  parseAttachmentTokenLines,
  type RouteOverride,
  renderForwardedWorkerPrompt,
  renderTaskText,
  type SecretBox,
  SLICE1_ACTIONS,
  type TaskRequest,
  type TodoRecord,
  type UserRecord,
} from '@cairn/shared';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import { BUNDLED_FORM } from '../bundle-form.js';
import type { Db } from '../db/client.js';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine,
  oarSessionFollowup,
  project,
  session,
  todo,
  user,
} from '../db/schema.js';
import { HttpError, notFound, parseWith, taskArchived } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { proposalCardId } from './action-proposals.js';
import { executeAction } from './action-registry.js';
import { attachOarCoordinatorFile } from './agent-attachments.js';
import { beginAgentBrowserActivity, pinAgentBrowserComputer } from './agent-browser-computer.js';
import { attachmentIdsInUserText } from './attachment-authorization.js';
import { executeAutomationsTool } from './automations-tool.js';
import { stopActiveStepsForArchive, stopOarWorker } from './build-stop.js';
import { restoreChiefWatchForWorkerSession } from './chief/wakes.js';
import { addChiefWatch, safeTaskLink } from './chief.js';
import { ASK_PARKED_REASON } from './chief-question-store.js';
import {
  ASK_PARK_MS,
  announceQuestion,
  createOrGetQuestion,
  holdForQuestion,
} from './chief-questions.js';
import { parseChiefTrigger, upsertChiefMessage } from './chief-store.js';
import type { MachineWakePort } from './chief-turns.js';
import {
  type ConnectorBrokerDeps,
  connectorToolDefsForTeam,
  executeConnectorToolCall,
} from './connector-broker.js';
import {
  coordinatorAttachmentTool,
  isOwnerChiefMessageRow,
  ownerAuthorizedAttachmentIdsInText,
} from './coordinator-attachment-tool.js';
import { searchCoordinatorHistory } from './coordinator-history-search.js';
import { liveCoordinatorInputs } from './coordinator-inputs.js';
import {
  linkedTaskRefForSession,
  listCoordinatorTasks,
  resolveTaskSessionId,
  TASK_LIST_MAX_LIMIT,
  TASK_LIST_SECTIONS,
  undispatchedTaskView,
} from './coordinator-task-list.js';
import {
  describeDispatchOutcome,
  describeInspectStatus,
  describeSteerOutcome,
  describeStopOutcome,
  sanitizeDisplayMachineName,
} from './coordinator-tool-summary.js';
import { type ConversationStreamHub, TeamStreamHub } from './events.js';
import { machineRowDisplayName } from './machine-display.js';
import {
  callMachineTool,
  coordinatorMachineToolName,
  machineToolMounts,
  resolveMachineToolMachine,
} from './machine-tool-calls.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { connectorSlugs } from './mcp-servers.js';
import { readMemoryDocument } from './memory-files.js';
import { executeMemorySearchTool, executeMemoryWriteTool } from './memory-tools-vnext.js';
import { oarQuestionAnswerText } from './oar-control-plane-hooks.js';
import type { OarStreamStore } from './oar-stream-store.js';
import {
  dispatchOarWorker,
  isLiveOarInputStatus,
  type OarWorkerDispatchDeps,
  relayOarWorkerInput,
} from './oar-worker-dispatch.js';
import { ensureResearchProject } from './projects.js';
import type { VapidKeys } from './push.js';
import { refuseRestrictedTurnTool, turnForcesOutboundApproval } from './report-turn.js';
import {
  createLocalSkill,
  FOREGROUND_SKILL_CREATOR_ID,
  listSkillFiles,
  readSkillFile,
  scanLocalSkills,
} from './skills.js';
import { startOarSessionShip } from './task-ship.js';
import { getTodo } from './todo-read.js';
import { createAutonomousTodo, setTodoArchived } from './todos.js';
import { listLiveModelCatalog, resolveTopModelRef, validateLiveModelRef } from './top-models.js';
import { turnProvenance } from './turn-provenance.js';

// A release has no workspace packages on disk: build.mjs bundles the bridge next to dist/index.mjs. From source it is the
// package's own bin.
export function resolveCairnOarMcpBridgeScript(): string {
  return fileURLToPath(
    BUNDLED_FORM
      ? new URL('./cairn-oar-mcp-bridge.mjs', import.meta.url)
      : new URL('../../../../packages/oar-runtime/bin/cairn-oar-mcp-bridge.mjs', import.meta.url),
  );
}

export interface MemorySearchInput {
  readonly teamId: string;
  /** `read` returns one file's full content and version from the same read. */
  readonly action?: 'search' | 'read';
  readonly query?: string;
  readonly path?: string;
  readonly cursor?: string;
  readonly projectId?: string | null;
  readonly limit?: number;
}

export interface MemoryWriteInput {
  readonly teamId: string;
  readonly action: 'create' | 'update' | 'delete' | 'write';
  readonly path?: string;
  readonly title?: string;
  readonly content?: string;
  readonly projectId?: string | null;
  /** The `version` returned by the read that the write is based on. */
  readonly baseVersion?: string;
}

export interface AutomationsInput {
  readonly teamId: string;
  readonly action: 'list' | 'create' | 'update' | 'pause' | 'resume' | 'delete';
  readonly id?: string;
  readonly name?: string;
  readonly cron?: string;
  readonly prompt?: string;
  readonly topic?: string;
  readonly runAt?: number;
  readonly precheck?: string;
  readonly enabled?: boolean;
}

export type MemorySearchHandler = (input: MemorySearchInput) => Promise<unknown> | unknown;
export type MemoryWriteHandler = (input: MemoryWriteInput) => Promise<unknown> | unknown;
export type AutomationsHandler = (input: AutomationsInput) => Promise<unknown> | unknown;

export interface CoordinatorMcpDeps {
  readonly db: Db;
  readonly store: OarStreamStore;
  readonly machineHub: Pick<
    MachineWakeHub,
    'connectionId' | 'isConnected' | 'onDisconnect' | 'sendToMachine'
  >;
  readonly secretBox: SecretBox;
  readonly githubAppIdentity?: GitIdentity | null | undefined;
  readonly convHub?: ConversationStreamHub;
  readonly hub?: TeamStreamHub;
  readonly user?: UserRecord;
  readonly dataDir?: string;
  readonly skillsDir?: string;
  readonly agentId?: string;
  readonly teamId: string;
  readonly sessionId: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly attachmentsDir: string;
  readonly reposDir?: string;
  readonly logger?: Pick<Logger, 'warn'>;
  /** Injectable adapter ports (W28-A / W28-B wire into these on merge). */
  readonly memorySearch?: MemorySearchHandler;
  readonly memoryWrite?: MemoryWriteHandler;
  readonly automations?: AutomationsHandler;
  /** Optional server-proxied external HTTP MCP servers (credential-free stdio/loopback entries). */
  readonly externalMcpServers?: readonly CredentialFreeMcpServerSpec[];
  /** Optional connector-broker wiring to expose external MCP connectors on the single `cairn` bridge. */
  readonly connectorBroker?: {
    readonly deps: ConnectorBrokerDeps;
    readonly mcpGrant?: readonly string[];
    readonly assertTurnClaim?: () => void;
  };
  readonly turnPrompt?: () => string | null;
  readonly turnOwnerMessageIds?: () => readonly string[];
  readonly turnId?: () => string | null;
  readonly turnProjectId?: () => string | null | undefined;
  readonly turnAbortSignal?: () => AbortSignal | undefined;
  readonly askUserParkMs?: number;
  readonly vapidKeys?: VapidKeys | null;
}

export const COORDINATOR_CORE_TOOL_NAMES = [
  'ask_user',
  'dispatch_task',
  'steer_task',
  'ship_task',
  'stop_task',
  'inspect_task',
  'list_tasks',
  'archive_todos',
  'unarchive_todos',
  'list_models',
  'memory_search',
  'memory_write',
  'automations',
  'attach_file',
  'attachment',
  'create_skill',
] as const;

export const COORDINATOR_ALWAYS_LOAD_TOOL_NAMES: ReadonlySet<string> = new Set([
  'ask_user',
  'dispatch_task',
  'steer_task',
  'ship_task',
  'stop_task',
  'inspect_task',
  'list_tasks',
  'search_history',
  'memory_search',
  'memory_write',
  'automations',
  'attach_file',
  'attachment',
]);

export type CoordinatorCoreToolName = (typeof COORDINATOR_CORE_TOOL_NAMES)[number];

function str(raw: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = raw[key];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function num(raw: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = raw[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function bool(raw: Readonly<Record<string, unknown>>, key: string): boolean | undefined {
  const value = raw[key];
  return typeof value === 'boolean' ? value : undefined;
}

const TODO_ID_PARAM_DESCRIPTION =
  "Task todoId, from list_tasks or a (todo:<id>) link; give it instead of sessionId to target the task's latest Worker session.";

function sessionOrTodo(raw: Readonly<Record<string, unknown>>): {
  sessionId?: string;
  todoId?: string;
} {
  const sessionId = str(raw, 'sessionId');
  const todoId = str(raw, 'todoId');
  return {
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(todoId !== undefined ? { todoId } : {}),
  };
}

function defaultMemorySearch(deps: CoordinatorMcpDeps): MemorySearchHandler {
  return (input) => {
    if (deps.dataDir === undefined) {
      return { items: [], total: 0, deferred: true };
    }
    return executeMemorySearchTool(
      {
        db: deps.db,
        dataDir: deps.dataDir,
        teamId: input.teamId,
        projectId: input.projectId === undefined ? (deps.projectId ?? null) : input.projectId,
        ...(deps.agentId !== undefined ? { agentId: deps.agentId } : {}),
      },
      {
        action: input.action ?? 'search',
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.projectId !== undefined ? { scope: { projectId: input.projectId } } : {}),
      },
    );
  };
}

function defaultMemoryWrite(deps: CoordinatorMcpDeps): MemoryWriteHandler {
  return (input) => {
    if (deps.dataDir === undefined) {
      return {
        ok: false,
        deferred: true,
        message: `memory_write (${input.action}) requires the Markdown memory adapter`,
      };
    }
    const projectId = input.projectId === undefined ? (deps.projectId ?? null) : input.projectId;
    const toolDeps = {
      db: deps.db,
      dataDir: deps.dataDir,
      teamId: input.teamId,
      projectId,
      ...(deps.agentId !== undefined ? { agentId: deps.agentId } : {}),
    };
    const relPath = input.path ?? 'MEMORY.md';
    const scope = { teamId: input.teamId, projectId };
    const current = readMemoryDocument(deps.dataDir, scope, relPath);
    if (input.action === 'delete') {
      return executeMemoryWriteTool(toolDeps, {
        op: 'delete',
        path: relPath,
        actor: 'coordinator',
        projectId,
        ...(input.baseVersion !== undefined ? { baseVersion: input.baseVersion } : {}),
      });
    }
    if (input.action === 'create' || (current === null && input.baseVersion === undefined)) {
      return executeMemoryWriteTool(toolDeps, {
        op: 'create_file',
        path: relPath,
        text: input.content ?? '',
        actor: 'coordinator',
        projectId,
      });
    }
    return executeMemoryWriteTool(toolDeps, {
      op: 'replace',
      path: relPath,
      text: input.content ?? '',
      ...(input.baseVersion !== undefined ? { baseVersion: input.baseVersion } : {}),
      actor: 'coordinator',
      projectId,
    });
  };
}

function resolveCoordinatorUser(deps: Pick<CoordinatorMcpDeps, 'db' | 'user'>): UserRecord {
  return (
    deps.user ??
    deps.db.select().from(user).limit(1).get() ??
    ({ id: 'system', name: 'Coordinator', email: 'coordinator@local' } as unknown as UserRecord)
  );
}

function defaultAutomations(deps: CoordinatorMcpDeps): AutomationsHandler {
  return (input) => {
    const hub = deps.hub ?? new TeamStreamHub();
    const resolvedUser = resolveCoordinatorUser(deps);
    const ctx = {
      teamId: input.teamId,
      createdBy: deps.threadId ? `coordinator:${deps.threadId}` : `coordinator:${deps.sessionId}`,
      ...(deps.threadId ? { currentThreadId: deps.threadId } : {}),
    };
    const toolDeps = { db: deps.db, hub, user: resolvedUser };
    if (input.action === 'list') {
      return executeAutomationsTool(toolDeps, { action: 'list' }, ctx);
    }
    if (input.action === 'pause' || input.action === 'resume' || input.action === 'delete') {
      return executeAutomationsTool(toolDeps, { action: input.action, id: input.id }, ctx);
    }
    const trigger = input.cron
      ? { kind: 'cron', cron: input.cron }
      : input.runAt !== undefined
        ? { kind: 'once', at: input.runAt }
        : { kind: 'event', ...(input.topic !== undefined ? { topic: input.topic } : {}) };
    if (input.action === 'create') {
      return executeAutomationsTool(
        toolDeps,
        {
          action: 'create',
          prompt: input.prompt ?? '',
          target: deps.threadId ? { currentThread: true } : { threadId: deps.sessionId },
          trigger,
          ...(input.precheck !== undefined ? { precheck: { command: input.precheck } } : {}),
        },
        ctx,
      );
    }
    return executeAutomationsTool(
      toolDeps,
      {
        action: 'update',
        id: input.id,
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(input.cron !== undefined || input.runAt !== undefined || input.topic !== undefined
          ? { trigger }
          : {}),
        ...(input.precheck !== undefined ? { precheck: { command: input.precheck } } : {}),
      },
      ctx,
    );
  };
}

function findTeamProjectByIdOrName(db: Db, teamId: string, requested: string) {
  const trimmed = requested.trim();
  if (trimmed === '') return undefined;
  const byId = db
    .select()
    .from(project)
    .where(and(eq(project.id, trimmed), eq(project.teamId, teamId), isNull(project.archivedAt)))
    .get();
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  const rows = db
    .select()
    .from(project)
    .where(and(eq(project.teamId, teamId), isNull(project.archivedAt)))
    .orderBy(asc(project.id))
    .all();
  return rows.find((row) => row.name.trim().toLowerCase() === lower);
}

function resolveDispatchProject(
  db: Db,
  teamId: string,
  requestedProjectId: string | null | undefined,
) {
  if (requestedProjectId) {
    const matched = findTeamProjectByIdOrName(db, teamId, requestedProjectId);
    if (matched) return matched;
  }
  const existing = db
    .select()
    .from(project)
    .where(and(eq(project.teamId, teamId), isNull(project.archivedAt)))
    .orderBy(asc(project.id))
    .get();
  if (existing) return existing;
  try {
    return ensureResearchProject(db, teamId);
  } catch {
    return undefined;
  }
}

function extractChiefMessageText(content: unknown, fallback: string): string {
  if (typeof content === 'string') {
    return content.trim().length > 0 ? content : fallback;
  }
  if (Array.isArray(content)) {
    const joined = content
      .flatMap((part) =>
        part !== null &&
        typeof part === 'object' &&
        'text' in part &&
        typeof (part as { text?: unknown }).text === 'string'
          ? [(part as { text: string }).text]
          : [],
      )
      .join('\n')
      .trim();
    return joined.length > 0 ? joined : fallback;
  }
  if (
    content !== null &&
    typeof content === 'object' &&
    'text' in content &&
    typeof (content as { text?: unknown }).text === 'string'
  ) {
    const text = (content as { text: string }).text;
    return text.trim().length > 0 ? text : fallback;
  }
  return fallback;
}

function resolveDispatchTodoOrigin(
  deps: CoordinatorMcpDeps,
  fallbackText: string,
): {
  readonly turnOrigin: 'typed' | 'woken';
  readonly request?: TaskRequest;
} {
  const threadId = deps.threadId;
  if (!threadId) return { turnOrigin: 'typed' };

  const pickLatest = <
    T extends {
      readonly ownerMessageIds: readonly string[];
      readonly createdAt: number;
    },
  >(
    items: readonly T[],
  ): T | undefined => {
    let best: T | undefined;
    for (const item of items) {
      if (!best || item.createdAt >= best.createdAt) {
        best = item;
      }
    }
    return best;
  };

  const live = liveCoordinatorInputs(deps.db, threadId);
  let matchedInput:
    | {
        readonly ownerMessageIds: readonly string[];
        readonly createdAt: number;
      }
    | undefined;

  if (live.length > 0) {
    const activeWithOwner = live
      .filter((entry) => entry.active && entry.input.ownerMessageIds.length > 0)
      .map((entry) => entry.input);
    matchedInput =
      pickLatest(activeWithOwner) ??
      pickLatest(
        live.filter((entry) => entry.input.ownerMessageIds.length > 0).map((entry) => entry.input),
      );
  } else {
    const rows = deps.db
      .select({
        ownerMessageIds: coordinatorInput.ownerMessageIds,
        content: coordinatorInput.content,
        createdAt: coordinatorInput.createdAt,
        state: coordinatorInput.state,
      })
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    matchedInput = pickLatest(
      rows.filter(
        (row) =>
          (row.state === 'pending' || row.state === 'consumed') &&
          row.ownerMessageIds.length > 0 &&
          (turnProvenance(row.content)?.startsWith('im:') ?? false),
      ),
    );
  }

  if (!matchedInput || matchedInput.ownerMessageIds.length === 0) {
    return { turnOrigin: 'typed' };
  }

  const ownerMessageIds = [...matchedInput.ownerMessageIds];
  const transcriptRows = deps.db
    .select({
      id: chiefMessage.id,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .where(inArray(chiefMessage.id, ownerMessageIds))
    .all();
  const transcriptById = new Map(transcriptRows.map((row) => [row.id, row]));

  const request: TaskRequest = {
    segments: ownerMessageIds.map((messageId) => {
      const row = transcriptById.get(messageId);
      return {
        author: 'owner',
        sourceRef: null,
        text: extractChiefMessageText(row?.content, fallbackText),
        source: {
          kind: 'chat',
          threadId,
          messageId,
          span: 'whole',
        },
      };
    }),
    siblings: [],
    difficulty: null,
    titleSource: 'coordinator',
    titleSourceRef: null,
  };

  const isImOrigin = ownerMessageIds.every((id) => imPlatformOfTranscriptRow(id) !== null);
  return {
    turnOrigin: isImOrigin ? 'woken' : 'typed',
    request,
  };
}

function currentTurnOwnerMessageIds(deps: CoordinatorMcpDeps, threadId: string): readonly string[] {
  if (deps.turnOwnerMessageIds !== undefined) {
    return deps.turnOwnerMessageIds();
  }
  const live = liveCoordinatorInputs(deps.db, threadId);
  if (live.length === 0) return [];
  const activeEntries = live.filter((entry) => entry.active);
  if (activeEntries.length > 0) {
    const ids = new Set<string>();
    for (const entry of activeEntries) {
      for (const id of entry.input.ownerMessageIds) ids.add(id);
    }
    return [...ids];
  }
  let best: (typeof live)[number]['input'] | undefined;
  for (const entry of live) {
    if (entry.input.ownerMessageIds.length === 0) continue;
    if (!best || entry.input.createdAt >= best.createdAt) best = entry.input;
  }
  return best?.ownerMessageIds ?? [];
}

function attachmentTokenByIdInOwnerText(text: string, teamId: string): Map<string, string> {
  const tokens = new Map<string, string>();
  const prefix = `${teamId}/`;
  for (const ref of parseAttachmentTokenLines(text)) {
    if (!ref.key.startsWith(prefix) || ref.attachmentId === '' || tokens.has(ref.attachmentId)) {
      continue;
    }
    tokens.set(ref.attachmentId, ref.line.trim());
  }
  const inlineMarkdownRe =
    /!?\[[^\]\n]*\]\(attachment:([A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9]{1,10})?)?)\)/g;
  for (const match of text.matchAll(inlineMarkdownRe)) {
    const raw = match[1];
    if (!raw) continue;
    const ids = attachmentIdsInUserText(match[0], teamId);
    const id = ids[0];
    if (id && !tokens.has(id)) tokens.set(id, match[0]);
  }
  for (const id of attachmentIdsInUserText(text, teamId)) {
    if (!tokens.has(id)) tokens.set(id, `attachment:${id}`);
  }
  return tokens;
}

function resolveSteerOwnerAttachments(
  deps: CoordinatorMcpDeps,
  text: string,
): { readonly text: string; readonly grantAttachmentIds: readonly string[] } {
  const threadId = deps.threadId;
  if (!threadId) return { text, grantAttachmentIds: [] };
  const granted = new Set<string>(
    ownerAuthorizedAttachmentIdsInText(deps.db, deps.teamId, threadId, text),
  );
  const ownerIds = currentTurnOwnerMessageIds(deps, threadId);
  const missingTokens: string[] = [];
  if (ownerIds.length > 0) {
    const thread = deps.db
      .select({ id: chiefThread.id })
      .from(chiefThread)
      .where(and(eq(chiefThread.id, threadId), eq(chiefThread.teamId, deps.teamId)))
      .get();
    if (thread !== undefined) {
      const rows = deps.db
        .select({
          id: chiefMessage.id,
          content: chiefMessage.content,
          origin: chiefMessage.origin,
          sentByAgent: chiefMessage.sentByAgent,
        })
        .from(chiefMessage)
        .where(
          and(
            eq(chiefMessage.threadId, threadId),
            eq(chiefMessage.role, 'user'),
            inArray(chiefMessage.id, [...ownerIds]),
          ),
        )
        .all();
      const rowById = new Map(rows.map((row) => [row.id, row]));
      for (const messageId of ownerIds) {
        const row = rowById.get(messageId);
        if (row === undefined || !isOwnerChiefMessageRow(row)) continue;
        const msgText = extractChiefMessageText(row.content, '');
        for (const [id, token] of attachmentTokenByIdInOwnerText(msgText, deps.teamId)) {
          if (granted.has(id)) continue;
          granted.add(id);
          missingTokens.push(token);
        }
      }
    }
  }
  const relayedText =
    missingTokens.length > 0
      ? `${text}\n\n[Owner attachments from this message]\n${missingTokens.join('\n')}`
      : text;
  return { text: relayedText, grantAttachmentIds: [...granted] };
}

function normalizeRetryTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function supersedePriorFailedTodos(
  deps: Pick<CoordinatorMcpDeps, 'db' | 'teamId' | 'hub' | 'user'>,
  args: {
    readonly newTodoId: string;
    readonly projectId: string;
    readonly title: string;
    readonly explicitSourceTodoId?: string | null | undefined;
  },
): string[] {
  const candidates = deps.db
    .select()
    .from(todo)
    .where(
      and(
        eq(todo.teamId, deps.teamId),
        eq(todo.projectId, args.projectId),
        eq(todo.phase, 'failed'),
        isNull(todo.archivedAt),
        isNull(todo.supersededBy),
      ),
    )
    .all();
  const normalizedTitle = normalizeRetryTitle(args.title);
  const matched = candidates.filter((candidate) => {
    if (candidate.id === args.newTodoId) return false;
    if (args.explicitSourceTodoId && candidate.id === args.explicitSourceTodoId) return true;
    return normalizedTitle.length > 0 && normalizeRetryTitle(candidate.title) === normalizedTitle;
  });
  if (matched.length === 0) return [];

  const resolvedUser = resolveCoordinatorUser(deps as CoordinatorMcpDeps);
  const supersededIds: string[] = [];
  for (const prior of matched) {
    deps.db
      .update(todo)
      .set({
        supersededBy: args.newTodoId,
        v: prior.v + 1,
      })
      .where(eq(todo.id, prior.id))
      .run();
    supersededIds.push(prior.id);
    const updatedPrior = getTodo({ db: deps.db, user: resolvedUser }, prior.id);
    if (updatedPrior) deps.hub?.publishTodoDoc(deps.teamId, updatedPrior);
  }
  return supersededIds;
}

function linkWorkerTodoAndWatch(
  deps: CoordinatorMcpDeps,
  args: {
    readonly workerSessionId: string;
    readonly prompt: string;
    readonly title: string | undefined;
    readonly projectId: string | null | undefined;
    readonly parked?: boolean | undefined;
    readonly origin?: ReturnType<typeof resolveDispatchTodoOrigin> | undefined;
    readonly supersedesTodoId?: string | undefined;
    readonly targetTodoId?: string | undefined;
    readonly routeOverrideUpdate?: RouteOverride | undefined;
  },
): TodoRecord | null {
  const existing = deps.db
    .select({ id: todo.id })
    .from(todo)
    .where(and(eq(todo.teamId, deps.teamId), eq(todo.latestBuildId, args.workerSessionId)))
    .get();
  if (existing) return getTodo({ db: deps.db }, existing.id);

  const resolvedUser = resolveCoordinatorUser(deps);
  if (args.targetTodoId !== undefined) {
    const target = getTodo({ db: deps.db, user: resolvedUser }, args.targetTodoId);
    if (!target || target.teamId !== deps.teamId) return null;
    const projectRow = resolveDispatchProject(deps.db, deps.teamId, target.projectId);
    const now = nowMs();
    deps.db
      .update(todo)
      .set({
        latestBuildId: args.workerSessionId,
        phase: args.parked ? 'queued' : 'building',
        phaseAt: now,
        ...(args.parked ? {} : { lastRunAt: now }),
        ...(args.routeOverrideUpdate !== undefined
          ? { routeOverride: args.routeOverrideUpdate }
          : {}),
        v: target.v + 1,
      })
      .where(eq(todo.id, target.id))
      .run();
    const linked = getTodo({ db: deps.db, user: resolvedUser }, target.id) ?? target;
    deps.hub?.publishTodoDoc(deps.teamId, linked);

    if (deps.threadId && deps.hub && deps.user) {
      const threadRow = deps.db
        .select({ id: chiefThread.id })
        .from(chiefThread)
        .where(
          and(
            eq(chiefThread.id, deps.threadId),
            eq(chiefThread.teamId, deps.teamId),
            isNull(chiefThread.archivedAt),
          ),
        )
        .get();
      if (threadRow) {
        addChiefWatch(
          { db: deps.db, hub: deps.hub, user: deps.user, convHub: deps.convHub },
          {
            teamId: deps.teamId,
            todo: linked,
            projectName: projectRow?.name ?? '',
            threadId: deps.threadId,
          },
        );
      }
    }
    return linked;
  }

  const projectRow = resolveDispatchProject(deps.db, deps.teamId, args.projectId ?? deps.projectId);
  if (!projectRow) return null;

  const hub = deps.hub ?? new TeamStreamHub();
  const title = args.title ?? (derivePlaceholderTitle(args.prompt) || PLACEHOLDER_TITLE_FALLBACK);
  const origin = args.origin ?? resolveDispatchTodoOrigin(deps, args.prompt);
  const created = createAutonomousTodo(
    { db: deps.db, hub, user: resolvedUser },
    {
      teamId: deps.teamId,
      projectId: projectRow.id,
      title,
      spec: args.prompt,
      createdBy: deps.user?.id ?? null,
      ownerId: deps.user?.id ?? null,
      turnOrigin: origin.turnOrigin,
      ...(origin.request !== undefined ? { request: origin.request } : {}),
      output: projectRow.repoKind === null ? 'info' : 'code',
      publish: false,
      ...(deps.threadId?.startsWith('chief-')
        ? { orchestration: { threadId: deps.threadId } }
        : {}),
    },
  );
  const now = nowMs();
  deps.db
    .update(todo)
    .set({
      latestBuildId: args.workerSessionId,
      phase: args.parked ? 'queued' : 'building',
      phaseAt: now,
      ...(args.parked ? {} : { lastRunAt: now }),
      ...(args.routeOverrideUpdate !== undefined
        ? { routeOverride: args.routeOverrideUpdate }
        : {}),
      v: created.v + 1,
    })
    .where(eq(todo.id, created.id))
    .run();
  const supersededIds = supersedePriorFailedTodos(deps, {
    newTodoId: created.id,
    projectId: projectRow.id,
    title,
    explicitSourceTodoId: args.supersedesTodoId ?? null,
  });
  if (supersededIds.length > 0) {
    deps.db
      .update(todo)
      .set({ sourceTodo: supersededIds[0] })
      .where(and(eq(todo.id, created.id), isNull(todo.sourceTodo)))
      .run();
  }
  const linked = getTodo({ db: deps.db, user: resolvedUser }, created.id) ?? created;
  deps.hub?.publishTodoDoc(deps.teamId, linked);

  if (deps.threadId && deps.hub && deps.user) {
    const threadRow = deps.db
      .select({ id: chiefThread.id })
      .from(chiefThread)
      .where(
        and(
          eq(chiefThread.id, deps.threadId),
          eq(chiefThread.teamId, deps.teamId),
          isNull(chiefThread.archivedAt),
        ),
      )
      .get();
    if (threadRow) {
      addChiefWatch(
        { db: deps.db, hub: deps.hub, user: deps.user, convHub: deps.convHub },
        {
          teamId: deps.teamId,
          todo: linked,
          projectName: projectRow.name,
          threadId: deps.threadId,
        },
      );
    }
  }
  return linked;
}

function recordTodoWithoutStarting(
  deps: CoordinatorMcpDeps,
  args: { prompt: string; title: string | undefined; projectId: string | undefined },
) {
  const rawProjectId = args.projectId ?? deps.projectId ?? undefined;
  const projectRow =
    rawProjectId !== undefined
      ? findTeamProjectByIdOrName(deps.db, deps.teamId, rawProjectId)
      : resolveDispatchProject(deps.db, deps.teamId, undefined);
  if (rawProjectId !== undefined && !projectRow) throw notFound(`project ${rawProjectId}`);
  if (!projectRow) {
    throw new HttpError(
      400,
      'start: false needs a project: pass projectId (name or ID) so the task can be saved under it.',
    );
  }
  const resolvedUser = resolveCoordinatorUser(deps);
  const hub = deps.hub ?? new TeamStreamHub();
  const origin = resolveDispatchTodoOrigin(deps, args.prompt);
  const title = args.title ?? (derivePlaceholderTitle(args.prompt) || PLACEHOLDER_TITLE_FALLBACK);
  const created = createAutonomousTodo(
    { db: deps.db, hub, user: resolvedUser },
    {
      teamId: deps.teamId,
      projectId: projectRow.id,
      title,
      spec: args.prompt,
      createdBy: deps.user?.id ?? null,
      ownerId: deps.user?.id ?? null,
      turnOrigin: origin.turnOrigin,
      ...(origin.request !== undefined ? { request: origin.request } : {}),
      output: projectRow.repoKind === null ? 'info' : 'code',
      publish: false,
      ...(deps.threadId?.startsWith('chief-')
        ? { orchestration: { threadId: deps.threadId } }
        : {}),
    },
  );
  const link = safeTaskLink(created);
  return {
    ok: true,
    started: false,
    id: created.id,
    todoId: created.id,
    seqNum: created.seqNum,
    title: created.title,
    link,
    projectId: created.projectId,
    summary: `Saved ${link} under Up next in ${projectRow.name}; no Worker was started. Call dispatch_task with todoId "${created.id}" when the owner wants it run.`,
  };
}

function objectSchemaWithMachine(
  inputSchema: Readonly<Record<string, unknown>>,
): HostToolDefinition['inputSchema'] {
  const properties =
    typeof inputSchema.properties === 'object' && inputSchema.properties !== null
      ? { ...(inputSchema.properties as Record<string, unknown>) }
      : {};
  const required = Array.isArray(inputSchema.required)
    ? inputSchema.required.filter((entry): entry is string => typeof entry === 'string')
    : [];
  return {
    ...inputSchema,
    type: 'object',
    properties: {
      machine: { type: 'string', description: 'machine name or id' },
      ...properties,
    },
    required: [...new Set(['machine', ...required])],
  } as HostToolDefinition['inputSchema'];
}

const COORDINATOR_ACTION_COPY: Record<string, string> = {
  archive_project: 'Archive a project. It stays readable and can be unarchived.',
  unarchive_project: 'Unarchive a project so it can be changed again.',
  delete_project:
    'Ask the owner to approve deleting a project. This call deletes nothing: the server parks an approval card and deletes only when the owner approves it there, and the delete cannot be undone. Tell the owner you are waiting for that approval and end the turn.',
  delete_todos:
    'Ask the owner to approve deleting todos permanently. This call deletes nothing: the server parks an approval card and deletes only when the owner approves it there. Tell the owner you are waiting for that approval and end the turn.',
};

function coordinatorActionInputSchema(name: string): HostToolDefinition['inputSchema'] {
  if (name === 'delete_todos') {
    return {
      type: 'object',
      properties: {
        todoIds: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 50,
        },
      },
      required: ['todoIds'],
      additionalProperties: false,
    };
  }
  return {
    type: 'object',
    properties: {
      projectId: { type: 'string', description: 'Project id' },
    },
    required: ['projectId'],
    additionalProperties: false,
  };
}

function coordinatorActionTools(deps: CoordinatorMcpDeps): HostToolDefinition[] {
  return SLICE1_ACTIONS.flatMap((entry) => {
    const name = entry.toolName;
    if (name === undefined || !entry.surfaces.includes('coordinator')) return [];
    const description = COORDINATOR_ACTION_COPY[name];
    if (description === undefined) throw new Error(`no Coordinator MCP copy for ${name}`);
    return [
      {
        name,
        description,
        inputSchema: coordinatorActionInputSchema(name),
        invoke: async (args) => {
          if (deps.reposDir === undefined) {
            throw new Error('Coordinator action tools require reposDir');
          }
          const machineHub =
            'wake' in deps.machineHub && typeof deps.machineHub.wake === 'function'
              ? (deps.machineHub as MachineWakePort)
              : undefined;
          const result = executeAction(
            {
              db: deps.db,
              reposDir: deps.reposDir,
              ...(deps.hub !== undefined ? { hub: deps.hub } : {}),
              ...(machineHub !== undefined ? { machineHub } : {}),
              ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
            },
            {
              id: entry.id,
              input: args,
              actor: 'coordinator',
              surface: 'coordinator',
              teamId: deps.teamId,
              ...(deps.threadId !== null && deps.threadId !== undefined
                ? { threadId: deps.threadId }
                : {}),
              scopeProjectId: deps.projectId ?? null,
            },
          );
          if (result.status === 'pending' && result.created && deps.threadId != null) {
            announceQuestion(
              {
                db: deps.db,
                ...(deps.hub !== undefined ? { hub: deps.hub } : {}),
                ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
                ...(deps.user !== undefined ? { user: deps.user } : {}),
              },
              deps.threadId,
              proposalCardId(result.proposalId),
            );
          }
          return result.status === 'pending'
            ? {
                ...result,
                note: 'No change was executed. The approval card is parked for the owner; the server executes it only after the owner approves there. Tell the owner you are waiting for approval and end the turn.',
              }
            : result;
        },
      },
    ];
  });
}

function resolveCoordinatorBrowserActivityTitle(deps: CoordinatorMcpDeps): string | null {
  const prompt = deps.turnPrompt?.() ?? null;
  if (prompt !== null) {
    const body = prompt
      .replace(/^\[(?:worker_completion|ask_user_followup|automation_wake)\]\r?\n/, '')
      .trim();
    const derived = derivePlaceholderTitle(body);
    if (derived !== '') return derived;
  }
  if (deps.threadId) {
    const row = deps.db
      .select({ title: chiefThread.title })
      .from(chiefThread)
      .where(and(eq(chiefThread.id, deps.threadId), eq(chiefThread.teamId, deps.teamId)))
      .get();
    if (row?.title) return row.title;
  }
  return PLACEHOLDER_TITLE_FALLBACK;
}

function searchHistoryTool(deps: CoordinatorMcpDeps): HostToolDefinition {
  return {
    name: 'search_history',
    alwaysLoad: true,
    description:
      'Search what the owner and you said earlier in this team\'s Coordinator chats, newest and best match first. Use it when the owner refers to something said before ("我之前跟你说的…", "like I told you") that is not in the conversation you can see. Returns short quotes with their time; if nothing matches, say you have no record and do not guess.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'A few keywords in the words the owner would have used, Chinese or English.',
        },
        limit: { type: 'number', description: 'How many quotes to return, 1 to 10. Default 5.' },
      },
      required: ['query'],
    },
    invoke: async (args) =>
      searchCoordinatorHistory(deps.db, {
        teamId: deps.teamId,
        threadId: deps.threadId ?? null,
        query: str(args, 'query') ?? '',
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      }),
  };
}

function machineToolHostTools(deps: CoordinatorMcpDeps): HostToolDefinition[] {
  return machineToolMounts(deps.db, deps.teamId).map(({ tool, machines }) => {
    const machineNames = [...new Set(machines.map((machineRow) => machineRow.name))]
      .sort((a, b) => a.localeCompare(b))
      .join(', ');
    return {
      name: coordinatorMachineToolName(tool.name),
      description: `ONLY when the owner explicitly asks to view or operate a computer/browser. NEVER use for project repo, code, GitHub issue/PR/release, or CI lookups (use dispatch_task). ${tool.description ?? `Run ${tool.name} on a machine.`} Machines: ${machineNames}. Call list_tasks to see which are online now.`,
      inputSchema: objectSchemaWithMachine(tool.inputSchema),
      invoke: async (args) => {
        const machineName = args.machine;
        if (typeof machineName !== 'string' || machineName.trim() === '') {
          throw new HttpError(400, `${coordinatorMachineToolName(tool.name)} requires machine`);
        }
        const toolArgs = { ...args };
        delete toolArgs.machine;
        const target = resolveMachineToolMachine(deps.db, deps.teamId, machineName);
        const chiefId =
          deps.user !== undefined ? chiefIdFormat(deps.user.id, deps.teamId) : undefined;
        const isBrowser = tool.name.startsWith('browser_');
        const scopePrefix = isBrowser ? 'browser' : 'desktop';
        const scopeKey =
          chiefId !== undefined
            ? `${scopePrefix}:${chiefId}`
            : `${scopePrefix}:session-${deps.sessionId}`;
        let endBrowserActivity: (() => void) | undefined;
        if (isBrowser && target !== undefined) {
          if (deps.user !== undefined) {
            pinAgentBrowserComputer(deps.db, deps.teamId, chiefId ?? '', target.id);
          }
          endBrowserActivity = beginAgentBrowserActivity({
            db: deps.db,
            hub: deps.hub,
            teamId: deps.teamId,
            scopeKey,
            machineId: target.id,
            title: resolveCoordinatorBrowserActivityTitle(deps),
            todoId: null,
            threadId: deps.threadId ?? null,
          });
        }
        try {
          const outcome = await callMachineTool(
            { db: deps.db, machineHub: deps.machineHub },
            {
              teamId: deps.teamId,
              machine: machineName,
              tool: tool.name,
              args: toolArgs,
              scopeKey,
            },
          );
          return outcome;
        } finally {
          endBrowserActivity?.();
        }
      },
    };
  });
}

export function buildCoordinatorSkillResources(
  skillsDir: string | undefined,
): HostResourceDefinition[] {
  const builtin = CAIRN_BUILTIN_SKILL_RESOURCES;
  if (!skillsDir) return [...builtin];
  let skills: ReturnType<typeof scanLocalSkills> = [];
  try {
    skills = scanLocalSkills(skillsDir);
  } catch {
    skills = [];
  }
  const teamResources: HostResourceDefinition[] = [];
  for (const sk of skills) {
    let files: string[] = [];
    try {
      files = listSkillFiles(sk.dir);
    } catch {
      continue;
    }
    for (const f of files) {
      let content: string | null = null;
      try {
        content = readSkillFile(sk.dir, f);
      } catch {
        content = null;
      }
      if (content === null) continue;
      const uri = `skill://${sk.id}/${f}`;
      teamResources.push({
        uri,
        name: f === 'SKILL.md' ? sk.id : uri,
        ...(f === 'SKILL.md' && sk.description ? { description: sk.description } : {}),
        mimeType: 'text/markdown',
        text: content,
      });
    }
  }
  const seenUris = new Set(builtin.map((r) => r.uri));
  const merged = [...builtin];
  for (const r of teamResources) {
    if (!seenUris.has(r.uri)) {
      merged.push(r);
      seenUris.add(r.uri);
    }
  }
  return merged;
}

export function coordinatorToolNames(db: Db, teamId: string): string[] {
  return [
    ...COORDINATOR_CORE_TOOL_NAMES,
    ...machineToolMounts(db, teamId).map(({ tool }) => coordinatorMachineToolName(tool.name)),
  ];
}

function resolveTeamTodoRow(db: Db, teamId: string, ref: string) {
  const trimmed = ref.trim();
  const byId = db
    .select()
    .from(todo)
    .where(and(eq(todo.id, trimmed), eq(todo.teamId, teamId)))
    .get();
  if (byId) return byId;
  const seqMatch = /^#?(\d+)$/.exec(trimmed);
  if (!seqMatch) return undefined;
  const seqNum = Number.parseInt(seqMatch[1] ?? '', 10);
  if (!Number.isFinite(seqNum)) return undefined;
  return db
    .select()
    .from(todo)
    .where(and(eq(todo.seqNum, seqNum), eq(todo.teamId, teamId)))
    .get();
}

function normalizeTodoRefs(args: Readonly<Record<string, unknown>>, toolName: string): string[] {
  const rawIds = Array.isArray(args.todoIds) ? args.todoIds : [];
  const uniqueIds = [
    ...new Set(rawIds.filter((v): v is string => typeof v === 'string' && v.trim() !== '')),
  ].slice(0, 50);
  if (uniqueIds.length === 0) {
    throw new HttpError(400, `${toolName} requires at least one todo id`);
  }
  return uniqueIds;
}

/**
 * Build the Coordinator core MCP tool definitions plus the machine tools reported by runners.
 */
export function buildCoordinatorMcpTools(deps: CoordinatorMcpDeps): HostToolDefinition[] {
  const dispatchDeps: OarWorkerDispatchDeps = {
    db: deps.db,
    machineHub: deps.machineHub,
    store: deps.store,
    teamId: deps.teamId,
    secretBox: deps.secretBox,
    commitIdentity:
      deps.githubAppIdentity ?? localCommitIdentity(deps.user?.displayName ?? 'Cairn'),
    ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
    ...(deps.hub !== undefined ? { hub: deps.hub } : {}),
    ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
  };

  const machineNameOf = (id: string | null | undefined): string | null => {
    if (!id) return null;
    const row = deps.db
      .select({ name: machine.name, capabilities: machine.capabilities })
      .from(machine)
      .where(and(eq(machine.id, id), eq(machine.teamId, deps.teamId)))
      .get();
    return row === undefined ? null : machineRowDisplayName(row);
  };

  const turnDispatches: { turnId: string | null; calls: Map<string, Promise<unknown>> } = {
    turnId: null,
    calls: new Map(),
  };
  const dispatchOncePerTurn = (
    args: Readonly<Record<string, unknown>>,
    run: () => unknown,
  ): unknown => {
    const turnId = deps.turnId?.() ?? null;
    if (turnId === null) return run();
    if (turnDispatches.turnId !== turnId) {
      turnDispatches.turnId = turnId;
      turnDispatches.calls = new Map();
    }
    const key = JSON.stringify(
      ['prompt', 'briefing', 'projectId', 'todoId', 'model', 'machineId', 'accountId']
        .map((name) => str(args, name) ?? null)
        .concat(args.start === false ? ['record'] : []),
    );
    const earlier = turnDispatches.calls.get(key);
    if (earlier !== undefined) return earlier;
    const pending = Promise.resolve(run());
    turnDispatches.calls.set(key, pending);
    pending.catch(() => {
      if (turnDispatches.calls.get(key) === pending) turnDispatches.calls.delete(key);
    });
    return pending;
  };

  const reopenSteeredTodo = (sessionId: string): void => {
    const linked = deps.db
      .select()
      .from(todo)
      .where(and(eq(todo.teamId, deps.teamId), eq(todo.latestBuildId, sessionId)))
      .get();
    if (!linked) return;
    if (
      linked.phase === 'done' ||
      linked.phase === 'waiting_merge' ||
      linked.phase === 'stopped' ||
      linked.phase === 'failed'
    ) {
      const at = Date.now();
      deps.db
        .update(todo)
        .set({ phase: 'building', phaseAt: at, v: linked.v + 1 })
        .where(eq(todo.id, linked.id))
        .run();
      deps.hub?.publish(deps.teamId, () => ({ type: 'todo.updated', todoId: linked.id }));
    }
  };

  const addChiefWatchForResumedTodo = (sessionRow: typeof session.$inferSelect): void => {
    reopenSteeredTodo(sessionRow.id);
    restoreChiefWatchForWorkerSession(
      { db: deps.db },
      { teamId: deps.teamId, sessionId: sessionRow.id, threadId: deps.threadId },
    );
  };

  const memorySearch = deps.memorySearch ?? defaultMemorySearch(deps);
  const memoryWrite = deps.memoryWrite ?? defaultMemoryWrite(deps);
  const automations = deps.automations ?? defaultAutomations(deps);

  const coreTools: HostToolDefinition[] = [
    {
      name: 'dispatch_task',
      description:
        'Delegate a repository, coding, prototyping, or verification task asynchronously to an isolated Worker on an online Runner. Returns immediately once dispatched; end your turn so Cairn can wake you when the Worker completes.',
      inputSchema: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description:
              'Short specific task title naming the concrete issue or work (never a generic verb like "排查并修复").',
          },
          briefing: {
            type: 'string',
            description:
              'Optional concise factual clues from chat or memory not already in the owner’s message (1–3 short lines max; never pre-diagnose code, never write a step-by-step plan, and never repeat generic coding rules).',
          },
          prompt: {
            type: 'string',
            description:
              'Task goal (ONLY used outside a user chat turn, e.g. automation wake). During a user chat turn, ALWAYS omit prompt — the server forwards the owner’s verbatim message and attachments directly with a quote marker.',
          },
          projectId: {
            type: 'string',
            description:
              'Optional Project ID or name (e.g. "release-notes", "cairn"). When the user names a project, pass its name or ID directly.',
          },
          machineId: {
            type: 'string',
            description:
              'Optional Runner machine ID or name (e.g. "tw-dev-trial"). Omit to use the default online Runner.',
          },
          model: {
            type: 'string',
            description:
              'Optional model override (`provider/modelId`) when the owner names a model in chat, Memory, or Project Instructions; call `list_models` first if unsure of the exact model ID, or omit to use the 1st available model in 常用模型.',
          },
          accountId: {
            type: 'string',
            description:
              'Optional runner account ID to pin this task to (for multi-account isolation under the same provider). Omit to use the runner active account.',
          },
          helperPolicy: {
            type: 'string',
            enum: ['inherit', 'none'],
            description:
              'Optional task-level helper policy: omit (defaults to inherit, Worker inspects the code and decides based on task difficulty) for normal tasks; set to "none" ONLY for obviously trivial 1-step micro-tasks (typo, 1-line copy tweak, simple Q&A/lookup).',
          },
          todoId: {
            type: 'string',
            description:
              'Optional existing todo ID to dispatch in place (e.g. from an orchestration request `todo:<id>`). Reuses that todo instead of creating a duplicate, and inherits its projectId and pinned machineId/model unless explicitly overridden.',
          },
          supersedesTodoId: {
            type: 'string',
            description: 'Optional prior failed todo ID that this dispatch retries and supersedes.',
          },
          start: {
            type: 'boolean',
            description:
              'Default true. Pass false only when the owner asks to record the task for later without running it now (e.g. "先记下来，先别开始"): the task is saved under Up next with no Worker. Start it later with dispatch_task and its todoId.',
          },
          clientMessageId: { type: 'string' },
        },
        required: [],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const rawPrompt = str(args, 'prompt');
        const rawBriefing = str(args, 'briefing');
        const title = str(args, 'title');
        const targetTodoId = str(args, 'todoId');
        const targetTodo =
          targetTodoId !== undefined
            ? getTodo({ db: deps.db, user: resolveCoordinatorUser(deps) }, targetTodoId)
            : null;
        if (targetTodoId !== undefined) {
          if (!targetTodo || targetTodo.teamId !== deps.teamId) {
            throw notFound(`todo ${targetTodoId}`);
          }
          if (targetTodo.archivedAt != null) {
            throw taskArchived();
          }
        }
        if (args.start === false) {
          if (targetTodo !== null) {
            throw new HttpError(
              400,
              'start: false records a new task; this todo already exists. Call dispatch_task with its todoId and no start flag to run it.',
            );
          }
          const recordPrompt = rawPrompt ?? rawBriefing;
          if (recordPrompt === undefined) {
            throw new HttpError(400, 'start: false needs a prompt or briefing to record.');
          }
          return recordTodoWithoutStarting(deps, {
            prompt: recordPrompt,
            title,
            projectId: str(args, 'projectId'),
          });
        }
        const rawProjectId =
          str(args, 'projectId') ?? targetTodo?.projectId ?? deps.projectId ?? undefined;
        const resolvedProject =
          rawProjectId !== undefined
            ? findTeamProjectByIdOrName(deps.db, deps.teamId, rawProjectId)
            : undefined;
        const projectId = resolvedProject?.id ?? rawProjectId;
        const explicitMachineId = str(args, 'machineId');
        const machineId = explicitMachineId ?? targetTodo?.routeOverride?.machineId;
        const modelArg = str(args, 'model');
        const accountId = str(args, 'accountId');
        const rawHelperPolicy = str(args, 'helperPolicy');
        const helperPolicy =
          rawHelperPolicy === 'inherit' || rawHelperPolicy === 'none' ? rawHelperPolicy : undefined;
        const supersedesTodoId = str(args, 'supersedesTodoId');
        const clientMessageId = str(args, 'clientMessageId');
        const parsedModel =
          modelArg !== undefined
            ? resolveTopModelRef(deps.db, deps.teamId, modelArg, {
                ...(machineId !== undefined ? { machineId } : {}),
              })
            : null;
        if (modelArg !== undefined && parsedModel === null) {
          const slash = modelArg.trim().indexOf('/');
          const hint =
            slash > 0
              ? validateLiveModelRef(
                  deps.db,
                  deps.teamId,
                  {
                    provider: modelArg.trim().slice(0, slash).trim(),
                    modelId: modelArg
                      .trim()
                      .slice(slash + 1)
                      .trim(),
                  },
                  { ...(machineId !== undefined ? { machineId } : {}) },
                )
              : {
                  validModels: listLiveModelCatalog(deps.db, deps.teamId, {
                    ...(machineId !== undefined ? { machineId } : {}),
                  }).models,
                };
          const preview = hint.validModels.slice(0, 25);
          const suffix =
            preview.length > 0
              ? ` Valid models: ${preview.join(', ')}${hint.validModels.length > preview.length ? ` (+${hint.validModels.length - preview.length} more)` : ''}. Call list_models to inspect the live catalog.`
              : ' No live models are currently advertised for this provider. Call list_models to inspect available models.';
          throw new HttpError(400, `Unknown or invalid model: ${modelArg}.${suffix}`);
        }
        const inheritedModel =
          parsedModel === null && targetTodo?.routeOverride?.model !== undefined
            ? {
                provider: targetTodo.routeOverride.model.provider,
                modelId: targetTodo.routeOverride.model.modelId,
              }
            : null;
        if (inheritedModel !== null) {
          const inheritedCatalog = listLiveModelCatalog(deps.db, deps.teamId, {
            provider: inheritedModel.provider,
            ...(machineId !== undefined ? { machineId } : {}),
          });
          if (inheritedCatalog.models.length > 0) {
            const checked = validateLiveModelRef(deps.db, deps.teamId, inheritedModel, {
              ...(machineId !== undefined ? { machineId } : {}),
            });
            if (!checked.ok) {
              const preview = checked.validModels.slice(0, 25);
              const suffix =
                preview.length > 0
                  ? ` Valid models: ${preview.join(', ')}. Pass an explicit valid model to override it.`
                  : ' Call list_models to inspect available models.';
              throw new HttpError(
                400,
                `Task's saved model (${inheritedModel.provider}/${inheritedModel.modelId}) is not in the live catalog.${suffix}`,
              );
            }
          }
        }
        const effectiveRouteModel = parsedModel ?? inheritedModel;
        const requiredCapabilities = targetTodo?.routeOverride?.requiredCapabilities;
        const startedAt = nowMs();
        const originFallback = rawPrompt ?? rawBriefing ?? targetTodo?.spec ?? title ?? '';
        const origin = resolveDispatchTodoOrigin(deps, originFallback);
        const finalOrigin =
          origin.request !== undefined && rawBriefing !== undefined
            ? { ...origin, request: { ...origin.request, briefing: rawBriefing } }
            : origin;

        let workerPrompt: string;
        let storedPrompt: string;
        if (finalOrigin.request !== undefined) {
          workerPrompt = renderForwardedWorkerPrompt(finalOrigin.request);
          storedPrompt = renderTaskText(finalOrigin.request);
        } else if (rawPrompt !== undefined) {
          workerPrompt =
            rawBriefing !== undefined
              ? `${rawPrompt}\n\n[Briefing from the Coordinator: factual clues and inputs already gathered, not the owner's words and not a plan; verify against the repository before acting]\n${rawBriefing}\n[End of Coordinator briefing]`
              : rawPrompt;
          storedPrompt = rawPrompt;
        } else {
          const direct = rawBriefing ?? (targetTodo?.spec?.trim() ? targetTodo.spec : undefined);
          if (!direct) throw new HttpError(400, 'dispatch_task requires prompt');
          workerPrompt = direct;
          storedPrompt = direct;
        }

        const ownerAttachmentTexts = [
          ...(finalOrigin.request?.segments
            .filter((seg) => seg.author === 'owner')
            .map((seg) => seg.text) ?? []),
          ...(targetTodo?.spec ? [targetTodo.spec] : []),
        ];
        const threadOwnerAttachmentIds = ownerAuthorizedAttachmentIdsInText(
          deps.db,
          deps.teamId,
          deps.threadId,
          workerPrompt,
        );

        const dispatched = await dispatchOarWorker(dispatchDeps, {
          prompt: workerPrompt,
          parentChiefThreadId: deps.threadId ?? null,
          ...(projectId !== undefined ? { projectId } : {}),
          ...(machineId !== undefined ? { machineId } : {}),
          ...(accountId !== undefined ? { accountId } : {}),
          ...(clientMessageId !== undefined ? { clientMessageId } : {}),
          ...(effectiveRouteModel !== null ? { routeOverrideModel: effectiveRouteModel } : {}),
          ...(requiredCapabilities !== undefined ? { requiredCapabilities } : {}),
          ...(helperPolicy !== undefined ? { helperPolicy } : {}),
          // The Coordinator's prompt is model-authored: it never authorizes attachments.
          grantPromptAttachments: false,
          ...(ownerAttachmentTexts.length > 0
            ? { grantAttachmentTexts: ownerAttachmentTexts }
            : {}),
          ...(threadOwnerAttachmentIds.length > 0
            ? { grantAttachmentIds: threadOwnerAttachmentIds }
            : {}),
        });
        const routeOverrideUpdate: RouteOverride | undefined =
          explicitMachineId !== undefined || parsedModel !== null
            ? {
                ...(targetTodo?.routeOverride ?? {}),
                ...(explicitMachineId !== undefined && dispatched.machineId !== null
                  ? { machineId: dispatched.machineId }
                  : {}),
                ...(parsedModel !== null
                  ? {
                      model: {
                        provider: parsedModel.provider,
                        modelId: parsedModel.modelId,
                        thinkingLevel: null,
                      },
                    }
                  : {}),
              }
            : undefined;
        const linkedTodo = linkWorkerTodoAndWatch(deps, {
          workerSessionId: dispatched.workerSessionId,
          prompt: storedPrompt,
          title,
          projectId,
          parked: dispatched.status === 'parked_offline' || dispatched.status === 'rate_limited',
          origin: finalOrigin,
          ...(supersedesTodoId !== undefined ? { supersedesTodoId } : {}),
          ...(targetTodoId !== undefined ? { targetTodoId } : {}),
          ...(routeOverrideUpdate !== undefined ? { routeOverrideUpdate } : {}),
        });
        const todoResult =
          linkedTodo !== null
            ? {
                id: linkedTodo.id,
                todoId: linkedTodo.id,
                seqNum: linkedTodo.seqNum,
                title: linkedTodo.title,
                link: safeTaskLink(linkedTodo),
                projectId: linkedTodo.projectId,
                record: { projectId: linkedTodo.projectId },
              }
            : {};
        if (linkedTodo !== null && deps.threadId?.startsWith('chief-')) {
          const threadRow = deps.db
            .select({ id: chiefThread.id })
            .from(chiefThread)
            .where(and(eq(chiefThread.id, deps.threadId), eq(chiefThread.teamId, deps.teamId)))
            .get();
          if (threadRow) {
            const storedCall = upsertChiefMessage(deps.db, {
              id: `dispatch-call-${dispatched.workerSessionId}`,
              threadId: deps.threadId,
              projectId: linkedTodo.projectId,
              role: 'assistant',
              content: {
                kind: 'toolcall',
                call: {
                  id: `dispatch-${dispatched.workerSessionId}`,
                  name: 'dispatch_task',
                  arguments: {
                    title: linkedTodo.title,
                    prompt: storedPrompt,
                    ...(rawBriefing !== undefined ? { briefing: rawBriefing } : {}),
                    projectId: linkedTodo.projectId,
                    ...(machineId !== undefined ? { machineId } : {}),
                  },
                  result: {
                    ...todoResult,
                    workerSessionId: dispatched.workerSessionId,
                  },
                  startedAt,
                  endedAt: nowMs(),
                },
              },
              createdAt: nowMs(),
            });
            deps.convHub?.publishMessage(deps.threadId, storedCall);
          }
        }
        const resolvedMachineName = sanitizeDisplayMachineName(
          machineNameOf(dispatched.machineId ?? machineId),
        );
        const plain = describeDispatchOutcome({
          status: dispatched.status,
          machineName: resolvedMachineName,
          ...(dispatched.modelFallback !== undefined
            ? { modelFallback: dispatched.modelFallback }
            : {}),
        });
        return {
          ...dispatched,
          ...todoResult,
          ...(resolvedMachineName !== null ? { machineName: resolvedMachineName } : {}),
          ...(parsedModel !== null
            ? { model: `${parsedModel.provider}/${parsedModel.modelId}` }
            : {}),
          asyncDispatch: true,
          summary: plain.summary,
          note: plain.note,
        };
      },
    },
    {
      name: 'steer_task',
      description:
        'Deliver live steer/queue input to a running OAR Worker or send a follow-up resume message to a finished Worker.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          todoId: { type: 'string', description: TODO_ID_PARAM_DESCRIPTION },
          text: {
            type: 'string',
            description:
              'Instruction or owner follow-up text. When forwarding owner attachments/screenshots from this conversation, include their `attachment:...` token(s) so the Worker can read them.',
          },
          clientMessageId: { type: 'string' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const text = str(args, 'text');
        if (!text) throw new HttpError(400, 'steer_task requires text');
        const target = sessionOrTodo(args);
        const targetSessionId = resolveTaskSessionId(deps.db, deps.teamId, target, 'steer_task');
        const row = deps.db
          .select()
          .from(session)
          .where(and(eq(session.id, targetSessionId), eq(session.teamId, deps.teamId)))
          .get();
        if (!row) throw notFound(`OAR session ${targetSessionId}`);
        const clientMessageId = str(args, 'clientMessageId');

        if (row.status === 'stopping') {
          throw new HttpError(409, 'Worker is stopping');
        }
        const steerForward = resolveSteerOwnerAttachments(deps, text);
        const inputClientMessageId = clientMessageId ?? `steer-followup-${row.id}-${newRecordId()}`;
        const liveBefore = isLiveOarInputStatus(row.status);
        await relayOarWorkerInput(
          dispatchDeps,
          targetSessionId,
          { text: steerForward.text, clientMessageId: inputClientMessageId },
          {
            origin: 'coordinator',
            ...(steerForward.grantAttachmentIds.length > 0
              ? { grantAttachmentIds: steerForward.grantAttachmentIds }
              : {}),
          },
        );
        const freshRow = deps.db
          .select()
          .from(session)
          .where(and(eq(session.id, targetSessionId), eq(session.teamId, deps.teamId)))
          .get();
        const followupRow = deps.db
          .select()
          .from(oarSessionFollowup)
          .where(
            and(
              eq(oarSessionFollowup.sessionId, targetSessionId),
              eq(oarSessionFollowup.clientMessageId, inputClientMessageId),
            ),
          )
          .get();
        reopenSteeredTodo(targetSessionId);
        const linkedTask = linkedTaskRefForSession(
          deps.db,
          deps.teamId,
          targetSessionId,
          target.todoId,
        );
        const machineId = freshRow?.machineId ?? row.machineId;
        if (
          liveBefore &&
          followupRow?.state === 'relayed' &&
          followupRow.targetEpoch === row.runEpoch
        ) {
          return {
            ok: true,
            mode: 'live_steer',
            sessionId: targetSessionId,
            ...(linkedTask ?? {}),
            summary: describeSteerOutcome({
              mode: 'live_steer',
              machineName: machineNameOf(machineId),
            }),
          };
        }
        if (
          freshRow !== undefined &&
          followupRow?.state === 'resuming' &&
          followupRow.targetEpoch === freshRow.runEpoch
        ) {
          addChiefWatchForResumedTodo(freshRow);
          return {
            ok: true,
            mode: 'followup_resume',
            sessionId: row.id,
            ...(linkedTask ?? {}),
            runEpoch: freshRow.runEpoch,
            ...(machineId !== null ? { machineId } : {}),
            summary: describeSteerOutcome({
              mode: 'followup_resume',
              machineName: machineNameOf(machineId),
            }),
          };
        }
        return {
          ok: true,
          mode: 'followup_queued',
          sessionId: row.id,
          ...(linkedTask ?? {}),
          ...(machineId !== null ? { machineId } : {}),
          summary: describeSteerOutcome({
            mode: 'followup_queued',
            machineName: machineNameOf(machineId),
          }),
        };
      },
    },
    {
      name: 'ship_task',
      description:
        'Merge/ship a finished project task Worker session into its target branch (atomic local merge into baseBranch for local repos, or push/PR for GitHub repos). Use this whenever the owner asks to merge/ship a completed task.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
        },
        required: ['sessionId'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const targetSessionId = str(args, 'sessionId');
        if (!targetSessionId) throw new HttpError(400, 'ship_task requires sessionId');
        const result = await startOarSessionShip(dispatchDeps, targetSessionId);
        reopenSteeredTodo(targetSessionId);
        restoreChiefWatchForWorkerSession(
          { db: deps.db },
          { teamId: deps.teamId, sessionId: targetSessionId, threadId: deps.threadId },
        );
        const linkedTask = linkedTaskRefForSession(deps.db, deps.teamId, targetSessionId);
        return {
          ok: true,
          shipId: result.shipId,
          sessionId: targetSessionId,
          ...(linkedTask ?? {}),
          summary: `Started ship/merge turn (${result.shipId}) for ${linkedTask?.link ?? `worker session ${targetSessionId}`}; end your turn to wait for completion.`,
        };
      },
    },
    {
      name: 'stop_task',
      description: 'Stop/cancel a running OAR Worker session cleanly.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          todoId: { type: 'string', description: TODO_ID_PARAM_DESCRIPTION },
          reason: { type: 'string' },
        },
        additionalProperties: false,
      },
      invoke: async (args) => {
        const target = sessionOrTodo(args);
        const targetSessionId = resolveTaskSessionId(deps.db, deps.teamId, target, 'stop_task');
        const row = deps.db
          .select()
          .from(session)
          .where(and(eq(session.id, targetSessionId), eq(session.teamId, deps.teamId)))
          .get();
        if (!row) throw notFound(`OAR session ${targetSessionId}`);
        const reason = str(args, 'reason') ?? 'Stopped by Coordinator';
        const stopped = stopOarWorker(
          { db: deps.db, machineHub: deps.machineHub, convHub: deps.convHub },
          row,
          reason,
        );
        const linkedTask = linkedTaskRefForSession(deps.db, deps.teamId, row.id, target.todoId);
        return {
          ok: true,
          sessionId: row.id,
          ...(linkedTask ?? {}),
          delivered: stopped.delivered,
          status: stopped.status,
          summary: describeStopOutcome({
            status: stopped.status,
            delivered: stopped.delivered,
          }),
        };
      },
    },
    {
      name: 'inspect_task',
      description:
        'Read-only inspection of an OAR Worker status, stream tail, and trace metadata. With a todoId for a task that was never dispatched, it returns the recorded request instead.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          todoId: { type: 'string', description: TODO_ID_PARAM_DESCRIPTION },
          limit: { type: 'number' },
          afterSeq: { type: 'number' },
        },
        additionalProperties: false,
      },
      invoke: async (args) => {
        const target = sessionOrTodo(args);
        if (target.sessionId === undefined && target.todoId !== undefined) {
          const undispatched = undispatchedTaskView(deps.db, deps.teamId, target.todoId);
          if (undispatched !== null) return undispatched;
        }
        const targetSessionId = resolveTaskSessionId(deps.db, deps.teamId, target, 'inspect_task');
        const row = deps.db
          .select()
          .from(session)
          .where(and(eq(session.id, targetSessionId), eq(session.teamId, deps.teamId)))
          .get();
        if (!row) throw notFound(`OAR session ${targetSessionId}`);
        const limit = num(args, 'limit') ?? 50;
        const afterSeq = num(args, 'afterSeq');
        const stream = await deps.store.read({
          sessionId: row.id,
          viewKind: 'worker',
          limit: Math.min(Math.max(1, Math.trunc(limit)), 500),
          ...(afterSeq !== undefined ? { afterSeq: Math.trunc(afterSeq) } : {}),
        });
        const metadata = deps.store.readSessionMetadata(row.id);
        const linkedTask = linkedTaskRefForSession(deps.db, deps.teamId, row.id, target.todoId);
        return {
          ...(linkedTask ?? {}),
          summary: describeInspectStatus({
            status: row.status,
            machineName: machineNameOf(row.machineId),
          }),
          session: {
            id: row.id,
            kind: row.kind,
            runtime: row.runtime,
            status: row.status,
            machineId: row.machineId,
            runEpoch: row.runEpoch,
            nextGlobalSeq: row.nextGlobalSeq,
            updatedAt: row.updatedAt,
          },
          metadata,
          gitReceipt: latestGitReceipt(deps.store.readAll(row.id)),
          records: stream.records,
          latestGlobalSeq: stream.latestGlobalSeq,
        };
      },
    },
    {
      name: 'list_tasks',
      description:
        'Read-only list of this team\'s tasks with their todoId, sessionId, link ([title](todo:<id>) for citing the task in replies), status group, computer (online or offline) and last activity, newest first. Use it to find the task the owner refers to ("that login task"), to review what is failing or waiting, and before dispatching work that may already exist. It also lists the team\'s computers and which are online now, so call it before a machine_* tool or when the owner asks what is running. Without filters it returns open tasks plus tasks resolved in the last 24 hours. It returns no logs: call inspect_task with the todoId or sessionId for details.',
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'array',
            items: { type: 'string', enum: [...TASK_LIST_SECTIONS] },
            description:
              'Status groups to include: working (queued or running), needs_input (waiting for the owner), failed, up_next (recorded, not started), resolved (done, stopped or closed).',
          },
          query: {
            type: 'string',
            description: 'Words from the task title or request, in any language.',
          },
          sinceHours: {
            type: 'number',
            description: 'Only tasks with activity in the last N hours.',
          },
          projectId: { type: 'string' },
          limit: {
            type: 'number',
            description: `Maximum tasks to return (default 10, at most ${TASK_LIST_MAX_LIMIT}).`,
          },
          cursor: {
            type: 'string',
            description: 'The nextCursor value from the previous call, to read the next page.',
          },
        },
        additionalProperties: false,
      },
      invoke: async (args) => {
        const rawStatus = args.status;
        const status =
          rawStatus === undefined
            ? undefined
            : (Array.isArray(rawStatus) ? rawStatus : [rawStatus]).filter(
                (value): value is (typeof TASK_LIST_SECTIONS)[number] =>
                  typeof value === 'string' &&
                  (TASK_LIST_SECTIONS as readonly string[]).includes(value),
              );
        const query = str(args, 'query');
        const sinceHours = num(args, 'sinceHours');
        const limit = num(args, 'limit');
        const cursor = str(args, 'cursor');
        const projectId = str(args, 'projectId') ?? deps.projectId ?? undefined;
        return listCoordinatorTasks(
          { db: deps.db, store: deps.store },
          {
            teamId: deps.teamId,
            ...(status !== undefined ? { status } : {}),
            ...(query !== undefined ? { query } : {}),
            ...(sinceHours !== undefined ? { sinceHours } : {}),
            ...(projectId !== undefined ? { projectId } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
          },
        );
      },
    },
    {
      name: 'archive_todos',
      description:
        'Archive todos: stop their active OAR worker sessions, pause their schedules, and move them out of active task lists. Reversible with unarchive_todos.',
      inputSchema: {
        type: 'object',
        properties: {
          todoIds: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 50,
          },
          supersededBy: { type: 'string' },
        },
        required: ['todoIds'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const uniqueIds = normalizeTodoRefs(args, 'archive_todos');
        const supersededByRef = str(args, 'supersededBy');
        const replacement = supersededByRef
          ? resolveTeamTodoRow(deps.db, deps.teamId, supersededByRef)
          : undefined;
        const baseArchiveDeps = {
          db: deps.db,
          hub: deps.hub ?? new TeamStreamHub(),
          ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
          user:
            deps.user ??
            ({
              id: 'system',
              displayName: 'Coordinator',
              email: 'coordinator@local',
            } as unknown as UserRecord),
        };
        const archived: Array<{ id: string; title: string; link: string }> = [];
        const missing: string[] = [];
        for (const ref of uniqueIds) {
          const row = resolveTeamTodoRow(deps.db, deps.teamId, ref);
          if (!row) {
            missing.push(ref);
            continue;
          }
          const updated = setTodoArchived(baseArchiveDeps, row.id, true);
          stopActiveStepsForArchive({ ...baseArchiveDeps, machineHub: deps.machineHub }, row.id, {
            actor: 'coordinator',
            reason: 'archived by Coordinator',
          });
          if (replacement !== undefined && replacement.id !== row.id) {
            deps.db
              .update(todo)
              .set({ supersededBy: replacement.id })
              .where(eq(todo.id, row.id))
              .run();
          }
          const finalTitle = updated?.title ?? row.title;
          archived.push({
            id: row.id,
            title: finalTitle,
            link: safeTaskLink({ ...row, title: finalTitle }),
          });
        }
        return { ok: true, archived, missing };
      },
    },
    {
      name: 'unarchive_todos',
      description: 'Restore previously archived todos back into active task lists.',
      inputSchema: {
        type: 'object',
        properties: {
          todoIds: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 50,
          },
        },
        required: ['todoIds'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const uniqueIds = normalizeTodoRefs(args, 'unarchive_todos');
        const archiveDeps = {
          db: deps.db,
          hub: deps.hub ?? new TeamStreamHub(),
          user:
            deps.user ??
            ({
              id: 'system',
              displayName: 'Coordinator',
              email: 'coordinator@local',
            } as unknown as UserRecord),
        };
        const unarchived: Array<{ id: string; title: string; link: string }> = [];
        const missing: string[] = [];
        for (const ref of uniqueIds) {
          const row = resolveTeamTodoRow(deps.db, deps.teamId, ref);
          if (!row) {
            missing.push(ref);
            continue;
          }
          const updated = setTodoArchived(archiveDeps, row.id, false);
          const finalTitle = updated?.title ?? row.title;
          unarchived.push({
            id: row.id,
            title: finalTitle,
            link: safeTaskLink({ ...row, title: finalTitle }),
          });
        }
        return { ok: true, unarchived, missing };
      },
    },
    {
      name: 'list_models',
      description:
        'Read-only live model catalog across all configured providers, online runners, and OAR harnesses. Call this before passing a custom `model` to `dispatch_task` to get exact valid `provider/modelId` strings instead of guessing.',
      inputSchema: {
        type: 'object',
        properties: {
          provider: {
            type: 'string',
            description:
              'Optional provider or runtime filter (e.g. "devin", "claude-code", "codex", "codebuddy", "antigravity").',
          },
          machineId: {
            type: 'string',
            description: 'Optional runner machine ID or name to filter machine-local catalogs.',
          },
          runnableOnly: {
            type: 'boolean',
            description: 'If true, only include sources currently runnable on an online runner.',
          },
        },
        additionalProperties: false,
      },
      invoke: async (args) => {
        const providerFilter = str(args, 'provider');
        const machineFilter = str(args, 'machineId');
        const runnableOnly = bool(args, 'runnableOnly');
        return listLiveModelCatalog(deps.db, deps.teamId, {
          ...(providerFilter !== undefined ? { provider: providerFilter } : {}),
          ...(machineFilter !== undefined ? { machineId: machineFilter } : {}),
          ...(runnableOnly !== undefined ? { runnableOnly } : {}),
        });
      },
    },
    {
      name: 'memory_search',
      description:
        'Search team or project Markdown memory. With action "read", pass a path to get that file\'s content and version from the same read; follow nextCursor until null for the full file. Every page is bound to the first page\'s version: if the file changes between pages the read is refused, so start the read again. Use that version as memory_write baseVersion.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['search', 'read'] },
          query: { type: 'string' },
          path: { type: 'string' },
          cursor: { type: 'string' },
          projectId: { type: 'string' },
          limit: { type: 'number' },
        },
        required: [],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const action = str(args, 'action') === 'read' ? 'read' : 'search';
        const query = typeof args.query === 'string' ? args.query : undefined;
        const path = str(args, 'path');
        const cursor = str(args, 'cursor');
        const projectId = str(args, 'projectId') ?? deps.projectId ?? null;
        const limit = num(args, 'limit');
        return memorySearch({
          teamId: deps.teamId,
          action,
          projectId,
          ...(query !== undefined ? { query } : {}),
          ...(path !== undefined ? { path } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
      },
    },
    {
      name: 'memory_write',
      description:
        'Atomically write, update, or delete team/project Markdown memory. Before updating an existing file, read it with memory_search action "read" and pass that response\'s version as baseVersion; write content from the same response, never from an older copy. A stale base is refused; read the file again and redo the change.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create', 'update', 'delete', 'write'] },
          path: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string' },
          projectId: { type: 'string' },
          baseVersion: { type: 'string' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const action = str(args, 'action') as MemoryWriteInput['action'] | undefined;
        if (!action) throw new HttpError(400, 'memory_write requires action');
        const path = str(args, 'path');
        const title = str(args, 'title');
        const content = typeof args.content === 'string' ? args.content : undefined;
        const projectId = str(args, 'projectId') ?? deps.projectId ?? null;
        const baseVersion = str(args, 'baseVersion');
        return memoryWrite({
          teamId: deps.teamId,
          action,
          projectId,
          ...(path !== undefined ? { path } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(content !== undefined ? { content } : {}),
          ...(baseVersion !== undefined ? { baseVersion } : {}),
        });
      },
    },
    {
      name: 'automations',
      description:
        'List, create, update, pause, resume, or delete team schedules and automations (cron, one-time runAt, or event triggers).',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'create', 'update', 'pause', 'resume', 'delete'],
          },
          id: { type: 'string' },
          name: { type: 'string' },
          cron: { type: 'string' },
          prompt: { type: 'string' },
          topic: { type: 'string' },
          runAt: { type: 'number' },
          precheck: { type: 'string' },
          enabled: { type: 'boolean' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const action = str(args, 'action') as AutomationsInput['action'] | undefined;
        if (!action) throw new HttpError(400, 'automations requires action');
        const id = str(args, 'id');
        const name = str(args, 'name');
        const cron = str(args, 'cron');
        const prompt = str(args, 'prompt');
        const topic = str(args, 'topic');
        const runAt = num(args, 'runAt');
        const precheck = str(args, 'precheck');
        const enabled = bool(args, 'enabled');
        return automations({
          teamId: deps.teamId,
          action,
          ...(id !== undefined ? { id } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(cron !== undefined ? { cron } : {}),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(topic !== undefined ? { topic } : {}),
          ...(runAt !== undefined ? { runAt } : {}),
          ...(precheck !== undefined ? { precheck } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
        });
      },
    },
    {
      name: 'attach_file',
      description:
        'Attach a file to the Coordinator thread, recording a thread-scoped Artifact version with SHA-256 dedupe. Provide raw UTF-8 `content` (preferred for .html interactive prototypes, .md, .svg, .json, or text) or `contentBase64` (for binary files). `.html` files render inline in the conversation as sandboxed interactive cards.',
      inputSchema: {
        type: 'object',
        properties: {
          fileName: { type: 'string' },
          content: {
            type: 'string',
            description:
              'UTF-8 text content (preferred for .html prototypes, .md, .svg, .json, etc.). Provide either content or contentBase64.',
          },
          contentBase64: {
            type: 'string',
            description:
              'Base64-encoded bytes (for binary files like PNG/PDF). Provide either content or contentBase64.',
          },
          caption: { type: 'string' },
          threadId: { type: 'string' },
        },
        required: ['fileName'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const fileName = str(args, 'fileName');
        const rawContent = typeof args.content === 'string' ? args.content : undefined;
        const contentBase64 =
          typeof args.contentBase64 === 'string'
            ? args.contentBase64
            : rawContent !== undefined
              ? Buffer.from(rawContent, 'utf8').toString('base64')
              : undefined;
        if (!fileName || contentBase64 === undefined) {
          throw new HttpError(400, 'attach_file requires fileName and content or contentBase64');
        }
        const caption = str(args, 'caption');
        const requestedThreadId = str(args, 'threadId');
        const threadId = requestedThreadId ?? deps.threadId ?? deps.sessionId;
        const threadRow = threadId.startsWith('chief-')
          ? deps.db
              .select({ id: chiefThread.id, projectId: chiefThread.projectId })
              .from(chiefThread)
              .where(and(eq(chiefThread.id, threadId), eq(chiefThread.teamId, deps.teamId)))
              .get()
          : undefined;
        if (requestedThreadId !== undefined) {
          const anyThread = deps.db
            .select({ id: chiefThread.id })
            .from(chiefThread)
            .where(eq(chiefThread.id, requestedThreadId))
            .get();
          if (anyThread !== undefined && threadRow === undefined) {
            throw notFound(`thread ${requestedThreadId}`);
          }
          if (requestedThreadId.startsWith('chief-') && threadRow === undefined) {
            throw notFound(`thread ${requestedThreadId}`);
          }
        }
        const attached = attachOarCoordinatorFile(
          {
            db: deps.db,
            attachmentsDir: deps.attachmentsDir,
          },
          {
            sessionId: deps.sessionId,
            threadId,
            fileName,
            contentBase64,
            ...(caption !== undefined ? { caption } : {}),
          },
        );
        if (threadRow !== undefined) {
          const storedAttachment = upsertChiefMessage(deps.db, {
            id: `attach-${attached.id}`,
            threadId,
            projectId: deps.projectId ?? threadRow.projectId ?? null,
            role: 'assistant',
            content: attached.token,
            createdAt: nowMs(),
          });
          deps.convHub?.publishMessage(threadId, storedAttachment);
        }
        return {
          ...attached,
          shownInline: threadRow !== undefined,
          note: 'Attached and rendered inline in the conversation. Do NOT paste raw HTML or repeat the attachment token in your reply text; briefly summarize the deliverable instead.',
        };
      },
    },
    coordinatorAttachmentTool(deps),
    {
      name: 'ask_user',
      description:
        'Ask the owner structured questions; rendered as a Needs You card above the composer. Keep question text concise plain/inline prose only—never embed ![...](attachment:...) tokens, images, or HTML prototypes inside ask_user (call attach_file first so Cairn renders .html prototypes inline above the card).',
      inputSchema: ASK_USER_TOOL_INPUT_SCHEMA,
      invoke: async (args) => {
        const questions = parseWith(
          askUserQuestionSchema.array().min(1).max(4),
          args.questions,
          'questions',
        );
        const threadId = deps.threadId;
        if (!threadId || !isChiefConversationId(threadId)) {
          throw new HttpError(400, 'ask_user requires a Coordinator thread');
        }
        const requestId = str(args, 'requestId') ?? `ask-${newRecordId()}`;
        const ownerIds = [...(deps.turnOwnerMessageIds?.() ?? [])];
        const turnId = deps.turnId?.() ?? null;
        const askedFor = ownerIds.length > 0 ? ownerIds : turnId !== null ? [turnId] : [];
        const rawProjectId = deps.turnProjectId?.();
        const projectId = rawProjectId !== undefined ? rawProjectId : (deps.projectId ?? null);
        const questionDeps = {
          db: deps.db,
          ...(deps.hub !== undefined ? { hub: deps.hub } : {}),
          ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
          ...(deps.user !== undefined ? { user: deps.user } : {}),
          ...(deps.vapidKeys !== undefined ? { vapidKeys: deps.vapidKeys } : {}),
        };
        createOrGetQuestion(questionDeps, {
          threadId,
          requestId,
          questions,
          askedFor,
          projectId,
        });
        const parkMs = deps.askUserParkMs ?? ASK_PARK_MS;
        const signal = deps.turnAbortSignal?.();
        const held = await holdForQuestion(questionDeps, {
          threadId,
          requestId,
          holdMs: parkMs + 1_000,
          parkMs,
          ...(signal !== undefined ? { signal } : {}),
        });
        if (signal?.aborted) {
          return {
            requestId,
            cancelled: true,
            reason: typeof signal.reason === 'string' ? signal.reason : 'Turn aborted',
          };
        }
        if (held === null) {
          return { requestId, cancelled: true, reason: 'Question hold timed out' };
        }
        if (held.status === 'cancelled') {
          if (held.cancelReason === ASK_PARKED_REASON) {
            return { requestId, parked: true, reason: held.cancelReason };
          }
          return {
            requestId,
            cancelled: true,
            ...(held.cancelReason !== undefined ? { reason: held.cancelReason } : {}),
          };
        }
        return {
          requestId,
          status: 'answered',
          answer: oarQuestionAnswerText(held),
          answers: held.answers ?? [],
        };
      },
    },
    {
      name: 'create_skill',
      description:
        'Create a local reusable skill (SKILL.md) when the owner explicitly asks for one. Only works on an owner-requested trusted user turn.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Skill id / directory name' },
          description: { type: 'string', description: 'One-line skill description' },
          content: {
            type: 'string',
            description: 'Full SKILL.md content including YAML frontmatter',
          },
        },
        required: ['name', 'description', 'content'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const prompt = deps.turnPrompt?.() ?? null;
        // refuse wake/background/automation turns, untrusted turns, and missing owner context
        const trigger = prompt === null ? null : parseChiefTrigger(prompt);
        const untrusted = prompt !== null && turnForcesOutboundApproval(deps.db, prompt);
        if (trigger !== 'user' || untrusted || !deps.user) {
          throw new HttpError(
            403,
            'create_skill is only allowed on an owner-requested trusted user turn',
          );
        }
        const skillsDir = deps.skillsDir;
        if (!skillsDir) {
          throw new HttpError(500, 'create_skill is not configured: skillsDir is missing');
        }
        const name = str(args, 'name');
        const description = str(args, 'description');
        const content = str(args, 'content');
        if (!name || !description || !content) {
          throw new HttpError(400, 'create_skill requires name, description, and content');
        }
        const record = createLocalSkill(
          {
            db: deps.db,
            skillsDir,
            teamId: deps.teamId,
            actor: { type: 'member', id: deps.user.id },
          },
          {
            name,
            description,
            files: [{ path: 'SKILL.md', content }],
          },
        );
        return {
          ok: true,
          skillId: record.id,
          name: record.name,
          uri: `skill://${record.id}/SKILL.md`,
          creator: FOREGROUND_SKILL_CREATOR_ID,
        };
      },
    },
  ];

  const connectorTools: HostToolDefinition[] = [];
  if (deps.connectorBroker !== undefined) {
    const broker = deps.connectorBroker;
    const connectorDefs = connectorToolDefsForTeam(deps.db, deps.teamId);
    for (const def of connectorDefs) {
      const rawParams = def.parameters;
      const inputSchema = (
        rawParams !== null &&
        rawParams !== undefined &&
        typeof rawParams === 'object' &&
        !Array.isArray(rawParams)
          ? rawParams
          : { type: 'object', properties: {} }
      ) as HostToolDefinition['inputSchema'];
      connectorTools.push({
        name: def.name,
        description: def.description,
        inputSchema,
        alwaysLoad: false,
        invoke: (args) => {
          const prompt = deps.turnPrompt?.() ?? null;
          const untrustedTurn = prompt !== null && turnForcesOutboundApproval(deps.db, prompt);
          return executeConnectorToolCall(
            broker.deps,
            {
              teamId: deps.teamId,
              threadId: deps.threadId ?? deps.sessionId,
              scopeProjectId: deps.projectId ?? null,
              untrustedTurn,
              mcpGrant: broker.mcpGrant ?? connectorSlugs(deps.db, deps.teamId),
              ...(broker.assertTurnClaim !== undefined
                ? { assertTurnClaim: broker.assertTurnClaim }
                : {}),
            },
            def.name,
            args,
          );
        },
      });
    }
  }

  const guardTool = (tool: HostToolDefinition): HostToolDefinition => ({
    ...tool,
    invoke: async (args) => {
      const prompt = deps.turnPrompt?.() ?? null;
      if (prompt !== null) {
        refuseRestrictedTurnTool(deps.db, prompt, tool.name, args);
      }
      return tool.invoke(args);
    },
  });

  const tieredCore = coreTools.map((tool) => ({
    ...tool,
    alwaysLoad: COORDINATOR_ALWAYS_LOAD_TOOL_NAMES.has(tool.name),
  }));
  const deferredMachine = machineToolHostTools(deps).map((tool) => ({
    ...tool,
    alwaysLoad: false,
  }));
  return [
    ...tieredCore,
    ...coordinatorActionTools(deps),
    searchHistoryTool(deps),
    ...deferredMachine,
    ...connectorTools,
  ]
    .map((tool) =>
      tool.name === 'dispatch_task'
        ? {
            ...tool,
            invoke: (args: Record<string, unknown>) =>
              dispatchOncePerTurn(args, () => tool.invoke(args)),
          }
        : tool,
    )
    .map(guardTool);
}

export interface CoordinatorMcpMount {
  readonly bridge: HostToolsBridge;
  readonly mcpServers: McpServer[];
  readonly tools: readonly HostToolDefinition[];
  refreshTools(): Promise<readonly HostToolDefinition[]>;
  close(): Promise<void>;
}

/**
 * Start the `0600` Unix socket HostTools bridge via `@cairn/oar-runtime` and build
 * the credential-free `cairn-oar-mcp-bridge` MCP server list for the Coordinator session.
 */
export async function mountCoordinatorMcpServers(
  deps: CoordinatorMcpDeps & {
    readonly socketDirectory: string;
    readonly serverName?: string;
    readonly runnerCommand?: string;
    readonly runnerArgs?: readonly string[];
  },
): Promise<CoordinatorMcpMount> {
  let tools = buildCoordinatorMcpTools(deps);
  const serverName = deps.serverName ?? CAIRN_MCP_SERVER_NAME;
  const bridge = await startHostToolsBridge({
    directory: deps.socketDirectory,
    sessionId: deps.sessionId,
    tools,
    serverName,
    resources: () => buildCoordinatorSkillResources(deps.skillsDir),
  });

  try {
    const externalServers = buildCredentialFreeMcpServers(deps.externalMcpServers ?? []);
    const bridgeScript = resolveCairnOarMcpBridgeScript();
    const bridgeEntry = buildHostToolsBridgeMcpServer({
      runnerCommand: deps.runnerCommand ?? process.execPath,
      runnerArgs: deps.runnerArgs ?? [bridgeScript, 'mcp-bridge'],
      socketPath: bridge.socketPath,
      name: serverName,
    });

    return {
      bridge,
      get tools() {
        return tools;
      },
      mcpServers: [bridgeEntry, ...externalServers],
      async refreshTools() {
        const nextTools = buildCoordinatorMcpTools(deps);
        await bridge.setTools(nextTools);
        tools = nextTools;
        return nextTools;
      },
      close: () => bridge.close(),
    };
  } catch (error) {
    await bridge.close().catch(() => {});
    throw error;
  }
}
