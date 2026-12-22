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
  askUserAnswersText,
  askUserQuestionSchema,
  derivePlaceholderTitle,
  type GitIdentity,
  imPlatformOfTranscriptRow,
  isChiefConversationId,
  latestGitReceipt,
  neutralizeIssueAttachmentTokens,
  PLACEHOLDER_TITLE_FALLBACK,
  parseAttachmentTokenLines,
  type RouteOverride,
  renderForwardedWorkerPrompt,
  renderTaskText,
  type SecretBox,
  SLICE1_ACTIONS,
  type TaskDecision,
  type TaskRequest,
  type TaskSegment,
  type TodoRecord,
  type UserRecord,
} from '@cairn/shared';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import { BUNDLED_FORM } from '../../bundle-form.js';
import type { Db } from '../../db/client.js';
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
} from '../../db/schema.js';
import { HttpError, notFound, parseWith, taskArchived } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { proposalCardId } from '../actions/action-proposals.js';
import { executeAction } from '../actions/action-registry.js';
import { attachmentIdsInUserText } from '../conversations/attachment-authorization.js';
import {
  type ConnectorBrokerDeps,
  connectorToolDefsForTeam,
  executeConnectorToolCall,
} from '../integrations/connector-broker.js';
import { connectorSlugs } from '../integrations/mcp-servers.js';
import { listSkillFiles, readSkillFile, scanLocalSkills } from '../integrations/skills.js';
import { machineRowDisplayName } from '../machines/machine-display.js';
import { listMachinesHealth } from '../machines/machine-health.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import { readMemoryDocument } from '../memory/memory-files.js';
import { executeMemorySearchTool, executeMemoryWriteTool } from '../memory/memory-tools-vnext.js';
import type { VapidKeys } from '../notifications/push.js';
import {
  type DispatchOrigin,
  hasSubstantiveSegmentContent,
  inheritTodoRequestState,
} from '../oar/dispatch-request-lineage.js';
import {
  oarQuestionAnswerText,
  oarQuestionOwnerAnswerTexts,
} from '../oar/oar-control-plane-hooks.js';
import type { OarStreamStore } from '../oar/oar-stream-store.js';
import {
  dispatchOarWorker,
  isLiveOarInputStatus,
  type OarWorkerDispatchDeps,
  relayOarWorkerInput,
} from '../oar/oar-worker-dispatch.js';
import { quotaWaitDispatchPorts } from '../oar/oar-worker-dispatch-context.js';
import { turnProvenance } from '../oar/turn-provenance.js';
import { assertProjectWritable } from '../projects/project-writable.js';
import { ensureResearchProject } from '../projects/projects.js';
import {
  listLiveModelCatalog,
  resolveTopModelRef,
  validateLiveModelRef,
} from '../providers/top-models.js';
import { executeAutomationsTool } from '../schedules/automations-tool.js';
import { type ConversationStreamHub, TeamStreamHub } from '../system/events.js';
import { stopActiveStepsForArchive, stopOarWorker } from '../tasks/build-stop.js';
import { isEndedOarSessionStatus } from '../tasks/queued-send.js';
import { endMergeOfStoppedSession, startOarSessionShip } from '../tasks/task-ship.js';
import { getTodo, getTodoRow } from '../tasks/todo-read.js';
import { createAutonomousTodo, setTodoArchived, setTodoPhase } from '../tasks/todos.js';
import {
  coordinatorAttachmentTool,
  isOwnerChiefMessageRow,
  isThreadAuthorizedAttachment,
  ownerAuthorizedAttachmentIdsInText,
} from './coordinator-attachment-tool.js';
import { searchCoordinatorHistory } from './coordinator-history-search.js';
import { liveCoordinatorInputs } from './coordinator-inputs.js';
import { ASK_PARKED_REASON, askQuestionContentOf } from './coordinator-question-store.js';
import {
  ASK_PARK_MS,
  announceQuestion,
  createOrGetQuestion,
  holdForQuestion,
} from './coordinator-questions.js';
import { upsertChiefMessage } from './coordinator-store.js';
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
import type { MachineWakePort } from './coordinator-turns.js';
import { invokeCoordinatorUpdateProject } from './coordinator-update-project.js';
import { refuseRestrictedTurnTool, turnForcesOutboundApproval } from './report-turn.js';
import { addChiefWatch, safeTaskLink } from './service.js';
import { findThread, readThread } from './thread-search-index.js';
import { restoreChiefWatchForWorkerSession } from './wakes.js';

// A release has no workspace packages on disk: build.mjs bundles the bridge next to dist/index.mjs. From source it is the
// package's own bin.
export function resolveCairnOarMcpBridgeScript(): string {
  return fileURLToPath(
    BUNDLED_FORM
      ? new URL('./cairn-oar-mcp-bridge.mjs', import.meta.url)
      : new URL(
          '../../../../../packages/oar-runtime/bin/cairn-oar-mcp-bridge.mjs',
          import.meta.url,
        ),
  );
}

export interface MemorySearchInput {
  readonly teamId: string;
  readonly action?: 'search' | 'read' | 'list' | 'versions';
  readonly query?: string;
  readonly path?: string;
  readonly cursor?: string;
  readonly projectId?: string | null;
  readonly limit?: number;
}

export interface MemoryWriteInput {
  readonly teamId: string;
  readonly action: 'create' | 'update' | 'delete' | 'write' | 'append' | 'patch';
  readonly path?: string;
  readonly title?: string;
  readonly content?: string;
  readonly oldText?: string;
  readonly newText?: string;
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
  'list_machines',
  'update_project',
  'memory_search',
  'memory_write',
  'automations',
  'attachment',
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
  'find_thread',
  'read_thread',
  'memory_search',
  'memory_write',
  'automations',
  'attachment',
]);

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
    if (input.action === 'append') {
      const text = input.content ?? input.newText;
      if (relPath === 'MEMORY.md') {
        return executeMemoryWriteTool(toolDeps, {
          op: 'append_index',
          ...(text !== undefined ? { text } : {}),
          ...(input.baseVersion !== undefined ? { baseVersion: input.baseVersion } : {}),
          actor: 'coordinator',
          projectId,
        });
      }
      if (current === null && input.baseVersion === undefined) {
        return executeMemoryWriteTool(toolDeps, {
          op: 'create_file',
          path: relPath,
          text: text ?? '',
          actor: 'coordinator',
          projectId,
        });
      }
      return executeMemoryWriteTool(toolDeps, {
        op: 'append',
        path: relPath,
        ...(text !== undefined ? { text } : {}),
        ...(input.baseVersion !== undefined
          ? { baseVersion: input.baseVersion }
          : current !== null
            ? { baseVersion: current.sha256 }
            : {}),
        actor: 'coordinator',
        projectId,
      });
    }
    if (input.action === 'patch' || (input.action === 'update' && input.oldText !== undefined)) {
      return executeMemoryWriteTool(toolDeps, {
        op: 'replace',
        path: relPath,
        ...(input.oldText !== undefined ? { oldText: input.oldText } : {}),
        ...(input.newText !== undefined
          ? { newText: input.newText }
          : input.content !== undefined
            ? { newText: input.content }
            : {}),
        ...(input.baseVersion !== undefined ? { baseVersion: input.baseVersion } : {}),
        actor: 'coordinator',
        projectId,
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

function resolveDispatchTodoOrigin(deps: CoordinatorMcpDeps, fallbackText: string): DispatchOrigin {
  const threadId = deps.threadId;
  if (!threadId) return { turnOrigin: 'typed' };

  let ownerMessageIds: string[];
  if (deps.turnOwnerMessageIds !== undefined) {
    ownerMessageIds = [...deps.turnOwnerMessageIds()];
    if (ownerMessageIds.length === 0) {
      return { turnOrigin: 'typed' };
    }
  } else {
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
      const hasActive = live.some((entry) => entry.active);
      const activeWithOwner = live
        .filter((entry) => entry.active && entry.input.ownerMessageIds.length > 0)
        .map((entry) => entry.input);
      matchedInput = hasActive
        ? pickLatest(activeWithOwner)
        : pickLatest(
            live
              .filter((entry) => entry.input.ownerMessageIds.length > 0)
              .map((entry) => entry.input),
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

    ownerMessageIds = [...matchedInput.ownerMessageIds];
  }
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

  const segments = ownerMessageIds.flatMap((messageId): TaskSegment[] => {
    const row = transcriptById.get(messageId);
    const card = askQuestionContentOf(row?.content);
    if (card === null) {
      return [
        {
          author: 'owner',
          sourceRef: null,
          text: extractChiefMessageText(row?.content, fallbackText),
          source: { kind: 'chat', threadId, messageId, span: 'whole' },
        },
      ];
    }
    if (card.status !== 'answered' || card.answers === null) return [];
    return [
      {
        author: 'owner',
        sourceRef: null,
        text: askUserAnswersText(card, card.answers),
        source: { kind: 'answer', threadId, requestId: messageId, span: 'whole' },
        context: {
          messages: [
            {
              threadId,
              messageId,
              role: 'assistant',
              text: card.questions
                .map((question) => `${question.header}: ${question.question}`)
                .join('\n'),
            },
          ],
          incomplete: false,
        },
      },
    ];
  });
  if (segments.length === 0) return { turnOrigin: 'typed' };

  const request: TaskRequest = {
    segments,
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

function threadAuthorizedAttachmentIdsInText(deps: CoordinatorMcpDeps, text: string): string[] {
  const matched = new Set<string>(
    ownerAuthorizedAttachmentIdsInText(deps.db, deps.teamId, deps.threadId, text),
  );
  if (!deps.threadId || text.trim() === '') return [...matched];
  for (const id of attachmentIdsInUserText(text, deps.teamId)) {
    if (matched.has(id)) continue;
    if (isThreadAuthorizedAttachment(deps, deps.threadId, id)) {
      matched.add(id);
    }
  }
  return [...matched];
}

function resolveSteerOwnerAttachments(
  deps: CoordinatorMcpDeps,
  text: string,
  targetSessionId: string,
): { readonly text: string; readonly grantAttachmentIds: readonly string[] } {
  const threadId = deps.threadId;
  if (!threadId) return { text, grantAttachmentIds: [] };
  const alreadyGranted = new Set<string>(
    deps.store.readSessionMetadata(targetSessionId)?.grantedAttachmentIds ?? [],
  );
  const granted = new Set<string>(threadAuthorizedAttachmentIdsInText(deps, text));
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
          role: chiefMessage.role,
          content: chiefMessage.content,
          origin: chiefMessage.origin,
          sentByAgent: chiefMessage.sentByAgent,
        })
        .from(chiefMessage)
        .where(and(eq(chiefMessage.threadId, threadId), inArray(chiefMessage.id, [...ownerIds])))
        .all();
      const rowById = new Map(rows.map((row) => [row.id, row]));
      for (const messageId of ownerIds) {
        const row = rowById.get(messageId);
        if (row === undefined) continue;
        let ownerText: string;
        if (row.role === 'user') {
          if (!isOwnerChiefMessageRow(row)) continue;
          ownerText = extractChiefMessageText(row.content, '');
        } else if (row.role === 'assistant' && row.sentByAgent !== true) {
          const card = askQuestionContentOf(row.content);
          if (card === null || card.status !== 'answered' || card.answeredBy === 'coordinator') {
            continue;
          }
          ownerText = oarQuestionOwnerAnswerTexts(card).join('\n');
        } else {
          continue;
        }
        for (const [id, token] of attachmentTokenByIdInOwnerText(ownerText, deps.teamId)) {
          if (granted.has(id) || alreadyGranted.has(id)) continue;
          granted.add(id);
          missingTokens.push(token);
        }
      }
    }
  }
  const relayedText =
    missingTokens.length > 0 ? `${text.trimEnd()}\n\n${missingTokens.join('\n')}` : text;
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
  if (
    args.explicitSourceTodoId &&
    args.explicitSourceTodoId !== args.newTodoId &&
    !matched.some((candidate) => candidate.id === args.explicitSourceTodoId)
  ) {
    const explicitPrior = deps.db
      .select()
      .from(todo)
      .where(
        and(
          eq(todo.id, args.explicitSourceTodoId),
          eq(todo.teamId, deps.teamId),
          isNull(todo.archivedAt),
          isNull(todo.supersededBy),
        ),
      )
      .get();
    if (
      explicitPrior !== undefined &&
      (explicitPrior.phase === 'failed' || explicitPrior.phase === 'stopped')
    ) {
      matched.push(explicitPrior);
    }
  }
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
    readonly origin?: DispatchOrigin | undefined;
    readonly sourceTodoId?: string | undefined;
    readonly supersedesTodoId?: string | undefined;
    readonly targetTodoId?: string | undefined;
    readonly routeOverrideUpdate?: RouteOverride | undefined;
    readonly inheritedDecisions?: readonly TaskDecision[] | undefined;
    readonly inheritedUserSpecAttachmentIds?: readonly string[] | undefined;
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
      ...(args.inheritedUserSpecAttachmentIds && args.inheritedUserSpecAttachmentIds.length > 0
        ? { userSpecAttachmentIds: [...args.inheritedUserSpecAttachmentIds] }
        : {}),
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
      ...(args.inheritedDecisions && args.inheritedDecisions.length > 0
        ? { decisions: [...args.inheritedDecisions] }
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
  const linkedSourceTodoId = args.sourceTodoId ?? supersededIds[0];
  if (linkedSourceTodoId !== undefined) {
    deps.db
      .update(todo)
      .set({ sourceTodo: linkedSourceTodoId })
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
  args: {
    prompt: string;
    title: string | undefined;
    projectId: string | undefined;
    origin?: DispatchOrigin | undefined;
    sourceTodoId?: string | undefined;
    decisions?: readonly TaskDecision[] | undefined;
    userSpecAttachmentIds?: readonly string[] | undefined;
  },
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
  const origin = args.origin ?? resolveDispatchTodoOrigin(deps, args.prompt);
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
      ...(args.userSpecAttachmentIds && args.userSpecAttachmentIds.length > 0
        ? { userSpecAttachmentIds: [...args.userSpecAttachmentIds] }
        : {}),
      output: projectRow.repoKind === null ? 'info' : 'code',
      publish: false,
      ...(deps.threadId?.startsWith('chief-')
        ? { orchestration: { threadId: deps.threadId } }
        : {}),
    },
  );
  if (
    args.sourceTodoId !== undefined ||
    (args.decisions !== undefined && args.decisions.length > 0)
  ) {
    deps.db
      .update(todo)
      .set({
        ...(args.sourceTodoId !== undefined ? { sourceTodo: args.sourceTodoId } : {}),
        ...(args.decisions !== undefined && args.decisions.length > 0
          ? { decisions: [...args.decisions] }
          : {}),
      })
      .where(eq(todo.id, created.id))
      .run();
  }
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

function findThreadTool(deps: CoordinatorMcpDeps): HostToolDefinition {
  return {
    name: 'find_thread',
    alwaysLoad: true,
    description: 'Search historical team threads by keywords, touched file, or projectId.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords (EN/CJK).' },
        file: { type: 'string', description: 'File path or basename.' },
        projectId: { type: 'string', description: 'Project id filter.' },
        limit: { type: 'number', description: 'Max results (1-25, default 10).' },
      },
    },
    invoke: async (args) =>
      findThread(deps.db, {
        teamId: deps.teamId,
        scopedProjectId: deps.projectId ?? null,
        ...(str(args, 'query') !== undefined ? { query: str(args, 'query') } : {}),
        ...(str(args, 'file') !== undefined ? { file: str(args, 'file') } : {}),
        ...(str(args, 'projectId') !== undefined ? { projectId: str(args, 'projectId') } : {}),
        ...(num(args, 'limit') !== undefined ? { limit: num(args, 'limit') } : {}),
      }),
  };
}

function readThreadTool(deps: CoordinatorMcpDeps): HostToolDefinition {
  return {
    name: 'read_thread',
    alwaysLoad: true,
    description: 'Read paginated messages from a historical thread by threadId.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: 'Thread id.' },
        offset: { type: 'number', description: '0-based offset (default 0).' },
        limit: { type: 'number', description: 'Page size (1-50, default 20).' },
      },
      required: ['threadId'],
    },
    invoke: async (args) =>
      readThread(deps.db, {
        teamId: deps.teamId,
        scopedProjectId: deps.projectId ?? null,
        threadId: str(args, 'threadId') ?? '',
        ...(num(args, 'offset') !== undefined ? { offset: num(args, 'offset') } : {}),
        ...(num(args, 'limit') !== undefined ? { limit: num(args, 'limit') } : {}),
      }),
  };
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

export function coordinatorToolNames(_db: Db, _teamId: string): string[] {
  return [...COORDINATOR_CORE_TOOL_NAMES];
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
  const effectiveUser = deps.user ?? (deps.db.select().from(user).get() as UserRecord | undefined);
  const dispatchDeps: OarWorkerDispatchDeps = {
    db: deps.db,
    machineHub: deps.machineHub,
    store: deps.store,
    teamId: deps.teamId,
    secretBox: deps.secretBox,
    githubAppIdentity: deps.githubAppIdentity,
    ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
    ...(deps.hub !== undefined ? { hub: deps.hub } : {}),
    ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
    ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    ...quotaWaitDispatchPorts({
      db: deps.db,
      homeDir: deps.dataDir ?? '.',
      dataDir: deps.dataDir,
      oarStreamStore: deps.store,
      machineHub: deps.machineHub,
      secretBox: deps.secretBox,
      team: { id: deps.teamId },
      user: effectiveUser,
      githubAppIdentity: deps.githubAppIdentity,
      hub: deps.hub,
      convHub: deps.convHub,
      logger: deps.logger,
    }),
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
      [
        'prompt',
        'briefing',
        'projectId',
        'todoId',
        'sourceTodoId',
        'supersedesTodoId',
        'model',
        'machineId',
        'accountId',
      ]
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
      linked.phase === 'needs_input' ||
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
        'Delegate a repository, coding, prototyping, or verification deliverable asynchronously to a fresh isolated Worker on an online Runner (default for every new or post-completion deliverable, even in an area a recent task touched). For additions or mid-run corrections to an already active/in-flight task, call steer_task instead of creating a duplicate todo. Returns immediately once dispatched; end your turn so Cairn can wake you when the Worker completes.',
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
              'Optional concise factual clues from chat, memory, or a recent related task not already in the owner’s message—such as known target file paths or confirmed coordinates to skip blind repo search (1–3 short lines max; never pre-diagnose code, never write a step-by-step plan, and never repeat generic coding rules).',
          },
          prompt: {
            type: 'string',
            description:
              'Task goal (ONLY used outside a substantive user chat turn, e.g. automation wake). During a user chat turn, ALWAYS omit prompt — the server forwards the owner’s verbatim message and attachments directly with a quote marker. When continuing, retrying, or splitting an existing task, pass sourceTodoId, supersedesTodoId, or todoId instead of rewriting the original requirement.',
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
              'Optional existing todo ID to dispatch in place (e.g. from an orchestration request `todo:<id>`). Reuses that todo instead of creating a duplicate, and automatically inherits its original requirement, prior briefing, owner decisions, attachments, projectId, and pinned machineId/model unless explicitly overridden.',
          },
          sourceTodoId: {
            type: 'string',
            description:
              'Optional prior todo ID that this new task hands off from, continues, or splits. The server automatically inherits that task’s full original requirement, prior briefing, owner decisions, attachments, and project — never re-type them in briefing.',
          },
          supersedesTodoId: {
            type: 'string',
            description:
              'Optional prior failed or stopped todo ID that this new dispatch retries, hands off from, and supersedes. The server automatically inherits that task’s full original requirement, prior briefing, owner decisions, attachments, and project — never re-type them in briefing.',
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
        const sourceTodoId = str(args, 'sourceTodoId');
        const supersedesTodoId = str(args, 'supersedesTodoId');
        if (
          targetTodoId !== undefined &&
          (sourceTodoId !== undefined || supersedesTodoId !== undefined)
        ) {
          throw new HttpError(
            400,
            'pass todoId to dispatch in place, or sourceTodoId/supersedesTodoId to create a new task from a prior todo, not both',
          );
        }
        if (
          sourceTodoId !== undefined &&
          supersedesTodoId !== undefined &&
          sourceTodoId !== supersedesTodoId
        ) {
          throw new HttpError(
            400,
            'sourceTodoId and supersedesTodoId must match when both are provided',
          );
        }
        const targetTodoRow =
          targetTodoId !== undefined ? (getTodoRow({ db: deps.db }, targetTodoId) ?? null) : null;
        if (targetTodoId !== undefined) {
          if (!targetTodoRow || targetTodoRow.teamId !== deps.teamId) {
            throw notFound(`todo ${targetTodoId}`);
          }
          if (targetTodoRow.archivedAt != null) {
            throw taskArchived();
          }
        }
        const lineageTodoId = sourceTodoId ?? supersedesTodoId;
        const lineageTodoRow =
          lineageTodoId !== undefined ? (getTodoRow({ db: deps.db }, lineageTodoId) ?? null) : null;
        if (
          lineageTodoId !== undefined &&
          (!lineageTodoRow || lineageTodoRow.teamId !== deps.teamId)
        ) {
          throw notFound(`todo ${lineageTodoId}`);
        }
        if (args.start === false) {
          if (targetTodoRow !== null) {
            throw new HttpError(
              400,
              'start: false records a new task; this todo already exists. Call dispatch_task with its todoId and no start flag to run it.',
            );
          }
          if (supersedesTodoId !== undefined) {
            throw new HttpError(
              400,
              'start: false records a task without starting it; use sourceTodoId instead of supersedesTodoId.',
            );
          }
          if (lineageTodoRow !== null) {
            const turnOrigin = resolveDispatchTodoOrigin(
              deps,
              rawPrompt ?? rawBriefing ?? lineageTodoRow.spec ?? lineageTodoRow.title ?? '',
            );
            const resolved = inheritTodoRequestState(
              { db: deps.db, store: deps.store, teamId: deps.teamId },
              lineageTodoRow,
              { rawPrompt, rawBriefing, turnOrigin },
            );
            return recordTodoWithoutStarting(deps, {
              prompt: resolved.storedPrompt,
              title: title ?? lineageTodoRow.title,
              projectId: str(args, 'projectId') ?? lineageTodoRow.projectId,
              origin: resolved.origin,
              sourceTodoId: lineageTodoRow.id,
              decisions: resolved.inheritedDecisions,
              userSpecAttachmentIds: resolved.inheritedUserSpecAttachmentIds,
            });
          }
          const turnOrigin = resolveDispatchTodoOrigin(
            deps,
            rawPrompt ?? rawBriefing ?? title ?? '',
          );
          const turnRequest = turnOrigin.request;
          const substantiveTurnRequest = turnRequest?.segments.some((seg) =>
            hasSubstantiveSegmentContent(seg, deps.teamId),
          )
            ? turnRequest
            : undefined;
          if (substantiveTurnRequest !== undefined) {
            const mergedOrigin: DispatchOrigin =
              rawBriefing !== undefined
                ? {
                    ...turnOrigin,
                    request: { ...substantiveTurnRequest, briefing: rawBriefing },
                  }
                : turnOrigin;
            return recordTodoWithoutStarting(deps, {
              prompt: renderTaskText(mergedOrigin.request ?? substantiveTurnRequest),
              title,
              projectId: str(args, 'projectId'),
              origin: mergedOrigin,
            });
          }
          const recordPrompt = rawPrompt ?? rawBriefing;
          if (recordPrompt === undefined) {
            throw new HttpError(400, 'start: false needs a prompt or briefing to record.');
          }
          return recordTodoWithoutStarting(deps, {
            prompt: recordPrompt,
            title,
            projectId: str(args, 'projectId'),
            origin: { turnOrigin: turnOrigin.turnOrigin },
          });
        }
        const rawProjectId =
          str(args, 'projectId') ??
          targetTodoRow?.projectId ??
          lineageTodoRow?.projectId ??
          deps.projectId ??
          undefined;
        const resolvedProject =
          rawProjectId !== undefined
            ? findTeamProjectByIdOrName(deps.db, deps.teamId, rawProjectId)
            : undefined;
        const projectId = resolvedProject?.id ?? rawProjectId;
        const explicitMachineId = str(args, 'machineId');
        const machineId = explicitMachineId ?? targetTodoRow?.routeOverride?.machineId;
        const modelArg = str(args, 'model');
        const accountId = str(args, 'accountId');
        const rawHelperPolicy = str(args, 'helperPolicy');
        const helperPolicy =
          rawHelperPolicy === 'inherit' || rawHelperPolicy === 'none' ? rawHelperPolicy : undefined;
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
          parsedModel === null && targetTodoRow?.routeOverride?.model !== undefined
            ? {
                provider: targetTodoRow.routeOverride.model.provider,
                modelId: targetTodoRow.routeOverride.model.modelId,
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
        const requiredCapabilities =
          targetTodoRow?.routeOverride?.requiredCapabilities ??
          lineageTodoRow?.routeOverride?.requiredCapabilities;
        const effectiveTitle = title ?? lineageTodoRow?.title;
        const startedAt = nowMs();
        const originTodoRow = targetTodoRow ?? lineageTodoRow;
        const originFallback =
          rawPrompt ?? rawBriefing ?? originTodoRow?.spec ?? effectiveTitle ?? '';
        const turnOrigin = resolveDispatchTodoOrigin(deps, originFallback);

        let finalOrigin: DispatchOrigin;
        let workerPrompt: string;
        let storedPrompt: string;
        let ownerAttachmentTexts: readonly string[];
        let inheritedAttachmentIds: readonly string[] = [];
        let inheritedDecisions: readonly TaskDecision[] = [];
        let inheritedUserSpecAttachmentIds: readonly string[] = [];

        const turnRequest = turnOrigin.request;
        const substantiveTurnRequest = turnRequest?.segments.some((seg) =>
          hasSubstantiveSegmentContent(seg, deps.teamId),
        )
          ? turnRequest
          : undefined;
        if (originTodoRow !== null) {
          const resolved = inheritTodoRequestState(
            { db: deps.db, store: deps.store, teamId: deps.teamId },
            originTodoRow,
            { rawPrompt, rawBriefing, turnOrigin },
          );
          finalOrigin = resolved.origin;
          workerPrompt = resolved.workerPrompt;
          storedPrompt = resolved.storedPrompt;
          ownerAttachmentTexts = resolved.ownerAttachmentTexts;
          inheritedAttachmentIds = resolved.inheritedAttachmentIds;
          inheritedDecisions = resolved.inheritedDecisions;
          inheritedUserSpecAttachmentIds = resolved.inheritedUserSpecAttachmentIds;
        } else if (substantiveTurnRequest !== undefined) {
          finalOrigin =
            rawBriefing !== undefined
              ? { ...turnOrigin, request: { ...substantiveTurnRequest, briefing: rawBriefing } }
              : turnOrigin;
          const request = finalOrigin.request ?? substantiveTurnRequest;
          workerPrompt = renderForwardedWorkerPrompt(request);
          storedPrompt = renderTaskText(request);
          ownerAttachmentTexts = request.segments
            .filter((seg) => seg.author === 'owner' && seg.source.kind !== 'answer')
            .map((seg) => seg.text);
        } else if (turnRequest !== undefined) {
          if (rawPrompt === undefined) {
            throw new HttpError(
              400,
              'The current owner message contains no task requirement. To hand off, retry, or continue an existing task, pass sourceTodoId, supersedesTodoId, or todoId so the server inherits its original requirement automatically; otherwise pass prompt for a brand-new task.',
            );
          }
          finalOrigin = { turnOrigin: turnOrigin.turnOrigin };
          workerPrompt =
            rawBriefing !== undefined
              ? `${rawPrompt}\n\n[Briefing from the Coordinator: factual clues and inputs already gathered, not the owner's words and not a plan; verify against the repository before acting]\n${neutralizeIssueAttachmentTokens(rawBriefing)}\n[End of Coordinator briefing]`
              : rawPrompt;
          storedPrompt = rawPrompt;
          ownerAttachmentTexts = [];
        } else {
          if (rawPrompt === undefined) {
            throw new HttpError(
              400,
              'dispatch_task requires prompt when there is no owner message in this turn; to hand off, retry, or continue an existing task, pass sourceTodoId, supersedesTodoId, or todoId.',
            );
          }
          finalOrigin = { turnOrigin: turnOrigin.turnOrigin };
          workerPrompt =
            rawBriefing !== undefined
              ? `${rawPrompt}\n\n[Briefing from the Coordinator: factual clues and inputs already gathered, not the owner's words and not a plan; verify against the repository before acting]\n${neutralizeIssueAttachmentTokens(rawBriefing)}\n[End of Coordinator briefing]`
              : rawPrompt;
          storedPrompt = rawPrompt;
          ownerAttachmentTexts = [];
        }

        const grantAttachmentIds = [
          ...new Set([
            ...threadAuthorizedAttachmentIdsInText(deps, workerPrompt),
            ...inheritedAttachmentIds,
          ]),
        ];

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
            ? { grantAttachmentTexts: [...ownerAttachmentTexts] }
            : {}),
          ...(grantAttachmentIds.length > 0 ? { grantAttachmentIds } : {}),
        });
        const routeOverrideUpdate: RouteOverride | undefined =
          explicitMachineId !== undefined || parsedModel !== null
            ? {
                ...(targetTodoRow?.routeOverride ?? {}),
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
          title: effectiveTitle,
          projectId,
          parked: dispatched.status === 'parked_offline' || dispatched.status === 'rate_limited',
          origin: finalOrigin,
          ...(lineageTodoRow !== null ? { sourceTodoId: lineageTodoRow.id } : {}),
          ...(supersedesTodoId !== undefined ? { supersedesTodoId } : {}),
          ...(targetTodoId !== undefined ? { targetTodoId } : {}),
          ...(routeOverrideUpdate !== undefined ? { routeOverrideUpdate } : {}),
          ...(inheritedDecisions.length > 0 ? { inheritedDecisions } : {}),
          ...(inheritedUserSpecAttachmentIds.length > 0 ? { inheritedUserSpecAttachmentIds } : {}),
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
                    ...(sourceTodoId !== undefined ? { sourceTodoId } : {}),
                    ...(supersedesTodoId !== undefined ? { supersedesTodoId } : {}),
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
        'Steer an in-flight OAR Worker (mid-run adjustments or added constraints), request pre-landing verification rework on a just-finished task, or continue a task the owner explicitly named (preferred over dispatch_task whenever the owner adds requirements, corrects direction, or follows up on that already active/in-flight task). Open separate or post-landing deliverables via `dispatch_task` instead.',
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
        const steerForward = resolveSteerOwnerAttachments(deps, text, targetSessionId);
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
            parkedOffline: freshRow?.status === 'parked_offline' && machineId === null,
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
        if (!result.queued) reopenSteeredTodo(targetSessionId);
        restoreChiefWatchForWorkerSession(
          { db: deps.db },
          { teamId: deps.teamId, sessionId: targetSessionId, threadId: deps.threadId },
        );
        const linkedTask = linkedTaskRefForSession(deps.db, deps.teamId, targetSessionId);
        const taskRef = linkedTask?.link ?? `worker session ${targetSessionId}`;
        return {
          ok: true,
          shipId: result.shipId,
          sessionId: targetSessionId,
          queued: result.queued,
          ...(linkedTask ?? {}),
          summary: result.queued
            ? result.ahead > 0
              ? `Queued ${taskRef} to merge after ${result.ahead} task(s) of the same project ahead of it; its merge turn starts by itself when they finish. End your turn to wait.`
              : `Queued ${taskRef} to merge; its merge turn starts by itself when its runner is back online. End your turn to wait.`
            : `Started ship/merge turn (${result.shipId}) for ${taskRef}; end your turn to wait for completion.`,
        };
      },
    },
    {
      name: 'stop_task',
      description:
        'Stop/cancel a running OAR Worker session cleanly. To close an already-finished task waiting for merge confirmation without merging, call archive_todos.',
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
          {
            db: deps.db,
            machineHub: deps.machineHub,
            convHub: deps.convHub,
            oarWorkers: () => dispatchDeps,
          },
          row,
          reason,
        );
        if (isEndedOarSessionStatus(stopped.status)) {
          endMergeOfStoppedSession(dispatchDeps, row.id);
        }
        const linkedTodoRow = deps.db
          .select({ phase: todo.phase })
          .from(todo)
          .where(and(eq(todo.teamId, deps.teamId), eq(todo.latestBuildId, row.id)))
          .get();
        const linkedTask = linkedTaskRefForSession(deps.db, deps.teamId, row.id, target.todoId);
        const summary =
          isEndedOarSessionStatus(stopped.status) && linkedTodoRow?.phase === 'waiting_merge'
            ? 'The worker already finished and the task has unmerged commits waiting for confirmation; call archive_todos to close it without merging, or ship_task to merge it.'
            : describeStopOutcome({
                status: stopped.status,
                delivered: stopped.delivered,
              });
        return {
          ok: true,
          sessionId: row.id,
          ...(linkedTask ?? {}),
          delivered: stopped.delivered,
          status: stopped.status,
          summary,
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
          close: {
            type: 'boolean',
            description: 'Also transition the task phase to closed while archiving.',
          },
        },
        required: ['todoIds'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const uniqueIds = normalizeTodoRefs(args, 'archive_todos');
        const supersededByRef = str(args, 'supersededBy');
        const closePhase = bool(args, 'close') === true;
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
        const resolvedRows = [];
        for (const ref of uniqueIds) {
          const row = resolveTeamTodoRow(deps.db, deps.teamId, ref);
          if (!row) {
            missing.push(ref);
            continue;
          }
          assertProjectWritable(deps.db, row.teamId, row.projectId);
          resolvedRows.push(row);
        }
        for (const row of resolvedRows) {
          const updated =
            closePhase && row.phase !== 'closed'
              ? setTodoPhase(baseArchiveDeps, row.id, 'closed')
              : setTodoArchived(baseArchiveDeps, row.id, true);
          stopActiveStepsForArchive(
            { ...baseArchiveDeps, machineHub: deps.machineHub, oarWorkers: () => dispatchDeps },
            row.id,
            {
              actor: 'coordinator',
              reason: 'archived by Coordinator',
            },
          );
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
        const resolvedRows = [];
        for (const ref of uniqueIds) {
          const row = resolveTeamTodoRow(deps.db, deps.teamId, ref);
          if (!row) {
            missing.push(ref);
            continue;
          }
          assertProjectWritable(deps.db, row.teamId, row.projectId);
          resolvedRows.push(row);
        }
        for (const row of resolvedRows) {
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
      name: 'list_machines',
      description:
        'Read-only live health and routing metadata across enrolled execution machines (online status, auto-dispatch toggle, available memory/disk, cached projects, role notes, and tags).',
      inputSchema: {
        type: 'object',
        properties: {
          onlineOnly: {
            type: 'boolean',
            description: 'If true, only include online execution machines.',
          },
          tag: {
            type: 'string',
            description: 'Optional case-insensitive machine tag filter (e.g. "macos", "gpu").',
          },
        },
        additionalProperties: false,
      },
      invoke: async (args) => {
        const onlineOnly = bool(args, 'onlineOnly');
        const tag = str(args, 'tag');
        return listMachinesHealth(deps.db, deps.teamId, {
          machineHub: deps.machineHub,
          ...(onlineOnly !== undefined ? { onlineOnly } : {}),
          ...(tag !== undefined ? { tag } : {}),
        });
      },
    },
    {
      name: 'update_project',
      description:
        'Update regular project settings (name, description, instructions, shipInstruction, baseBranch, maxConcurrent, group, icon, color). Restricted or high-risk settings (repoKind, githubRepo, localPath, localMachineId, landingMode, evidenceStore, modelOverrides) are refused and return a direct link button to Project Settings.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: {
            type: 'string',
            description: 'Optional project ID; defaults to the current conversation project.',
          },
          name: { type: 'string' },
          description: { type: ['string', 'null'] },
          instructions: { type: ['string', 'null'] },
          shipInstruction: { type: ['string', 'null'] },
          baseBranch: { type: ['string', 'null'] },
          maxConcurrent: { type: ['number', 'null'] },
          group: { type: ['string', 'null'] },
          icon: { type: ['string', 'null'] },
          color: { type: ['string', 'null'] },
          repoKind: { type: 'string' },
          githubRepo: { type: 'string' },
          localPath: { type: 'string' },
          localMachineId: { type: ['string', 'null'] },
          landingMode: { type: 'string' },
          evidenceStore: { type: 'object' },
          modelOverrides: { type: 'object' },
        },
        additionalProperties: false,
      },
      invoke: async (args) =>
        invokeCoordinatorUpdateProject(
          {
            db: deps.db,
            teamId: deps.teamId,
            secretBox: deps.secretBox,
            ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
            ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
            ...(deps.reposDir !== undefined ? { reposDir: deps.reposDir } : {}),
            attachmentsDir: deps.attachmentsDir,
            defaultProjectId: deps.turnProjectId?.() ?? deps.projectId ?? null,
          },
          args,
        ),
    },
    {
      name: 'memory_search',
      description:
        'Search, list, inspect versions of, or page-read team/project Markdown memory. With action "read", pass a path to get a bounded page of content and version from the same read; follow nextCursor until null for the full file. Every page is bound to the first page\'s version: if the file changes between pages the read is refused, so start the read again. Use that version as memory_write baseVersion.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['search', 'read', 'list', 'versions'] },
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
        const rawAction = str(args, 'action');
        const action: MemorySearchInput['action'] =
          rawAction === 'read' || rawAction === 'list' || rawAction === 'versions'
            ? rawAction
            : 'search';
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
        'Atomically append, patch, create, update, or delete team/project Markdown memory. Prefer action "append" (with content) to add a new rule to MEMORY.md or a topic file without reading or rewriting the whole file, and action "patch" (with oldText, newText, and baseVersion from memory_search) for targeted edits; reserve update/write for full-file rewrites. A stale baseVersion or dropped protected line is refused.',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['append', 'patch', 'create', 'update', 'delete', 'write'],
          },
          path: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string' },
          oldText: { type: 'string' },
          newText: { type: 'string' },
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
        const oldText = typeof args.oldText === 'string' ? args.oldText : undefined;
        const newText = typeof args.newText === 'string' ? args.newText : undefined;
        const projectId = str(args, 'projectId') ?? deps.projectId ?? null;
        const baseVersion = str(args, 'baseVersion');
        return memoryWrite({
          teamId: deps.teamId,
          action,
          projectId,
          ...(path !== undefined ? { path } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(content !== undefined ? { content } : {}),
          ...(oldText !== undefined ? { oldText } : {}),
          ...(newText !== undefined ? { newText } : {}),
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
    coordinatorAttachmentTool(deps),
    {
      name: 'ask_user',
      description:
        'Ask the owner structured questions; rendered as a Needs You card above the composer. Keep question text concise plain/inline prose only—never embed ![...](attachment:...) tokens, images, or HTML prototypes inside ask_user (delegate HTML prototypes to a worker via dispatch_task so Cairn renders them inline above the card).',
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
  ];

  const connectorTools: HostToolDefinition[] = [];
  if (deps.connectorBroker !== undefined) {
    const broker = deps.connectorBroker;
    const connectorDefs = connectorToolDefsForTeam(deps.db, deps.teamId, { readOnlyOnly: true });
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
  return [
    ...tieredCore,
    ...coordinatorActionTools(deps),
    searchHistoryTool(deps),
    findThreadTool(deps),
    readThreadTool(deps),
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
    toolEconomy: { maxDirectTools: 24 },
    resources: () => buildCoordinatorSkillResources(deps.skillsDir),
  });

  try {
    const externalServers = buildCredentialFreeMcpServers(deps.externalMcpServers ?? []);
    const bridgeScript = resolveCairnOarMcpBridgeScript();
    const bridgeEntry = buildHostToolsBridgeMcpServer({
      runnerCommand: deps.runnerCommand ?? nodeExecPath(),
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
