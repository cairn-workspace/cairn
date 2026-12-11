import type {
  ChiefNoticeContent,
  CoordinatorCreateTodoParams,
  CoordinatorDispatchTaskParams,
  GitIdentity,
  SecretBox,
  StopActor,
  UserRecord,
} from '@cairn/shared';
import {
  actionByToolName,
  CHIEF_NOTICE_KIND,
  coordinatorCreateTodoParamsSchema,
  coordinatorDispatchTaskParamsSchema,
  coordinatorUpdateTodoParamsSchema,
  createSkillBodySchema,
  DONE_ANNOUNCEMENT,
  fenceReportText,
  formatAttachmentToken,
  IN_PROGRESS_PHASES,
  isComposioSecretName,
  isRegisteredMachine,
  isWaitingPhase,
  oarWorkerDispatchRequestSchema,
  oarWorkerInputRequestSchema,
  parseStoredCapabilities,
  SECRET_NAME_PATTERN,
  SECRET_NAME_RULE,
  SHOW_CHART_TOOL,
  SHOW_DIFF_TOOL,
  SKILL_ENTRY_FILE,
  SUGGEST_REPLIES_TOOL_NAME,
  updateSkillToolParamsSchema,
} from '@cairn/shared';
import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { type CommitEffects, runAfterCommit } from '../db/commit-effects.js';
import {
  attachment,
  build,
  chiefMessage,
  chiefThread,
  machine,
  notification,
  project,
  session,
  todo,
  tokenUsage,
} from '../db/schema.js';
import { HttpError, parseWith } from '../lib/errors.js';
import type { FetchLike } from '../lib/github.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { proposalCardId } from './action-proposals.js';
import { executeAction } from './action-registry.js';
import { activeTodoScope } from './active-records.js';
import { antigravitySubscriptionAllowsRunner } from './antigravity-subscriptions.js';
import { todoAuthorizesAttachment } from './attachment-authorization.js';
import { readAttachmentMeta, resolveToolAttachmentId } from './attachments.js';
import { executeAutomationsTool } from './automations-tool.js';
import { cancelBuild, requestMerge, stopActiveStepsAfterExit } from './builds.js';
import {
  addChiefWatch,
  insertChiefMessageOnce,
  messageProvenance,
  removeChiefWatches,
  taskLink,
} from './chief.js';
import { channelMessages, isMainChannel, readHistory, searchHistory } from './chief-history.js';
import { APPROVAL_CARD_ID_PREFIX } from './chief-question-store.js';
import {
  announceQuestion,
  askUserQuestionsOfParams,
  type ChiefQuestionDeps,
  createOrGetQuestion,
} from './chief-questions.js';
import { suggestQuickReplies } from './chief-quick-replies.js';
import { assertToolNotRemoved, executeRouterTool, isRouterTool } from './chief-router-tools.js';
import { showChart, showDiff } from './chief-show.js';
import { isPersonTurn } from './chief-store.js';
import { readConversationPage } from './conversation-page.js';
import {
  citedRequestText,
  createDispatchTaskTodo,
  createRequestTodo,
  updateRequestTodo,
} from './coordinator-request.js';
import { coordinatorToolDefs } from './coordinator-tool-defs.js';
import type { ConversationStreamHub, TeamStreamHub } from './events.js';
import { effectDedupeKey } from './external-effects.js';
import { addFavoriteModel, resolveCatalogModel } from './favorite-models.js';
import { isGithubRepoRef, PROJECT_FILES_MAX_LIMIT, readFile, readFiles } from './git.js';
import { assertGithubConnectionCurrent } from './github-connection.js';
import { executeGithubReadTool } from './github-reads.js';
import { imNotice } from './im/runtime.js';
import { inspectRun } from './inspect-run.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { defaultMcpConfigPath, listMcpServers } from './mcp-servers.js';
import { executeMemoryToolForStep } from './memory-corrections.js';
import { executeMemoryEditTool } from './memory-edit.js';
import { memoryEditIdOfPrompt } from './memory-edit-turns.js';
import { executeMemorySearchTool, executeMemoryWriteTool } from './memory-tools-vnext.js';
import { notifyChiefMessage } from './notifications.js';
import {
  dispatchOarWorker,
  type OarWorkerDispatchDeps,
  relayOarWorkerInput,
} from './oar-worker-dispatch.js';
import type { OAuthClientConfig } from './oauth.js';
import { listedProjects, projectNotFound, teamProjectsListing } from './project-scope.js';
import {
  assertGithubRepoReachable,
  createProject,
  ensureResearchProject,
  researchProjectId,
} from './projects.js';
import { taskModelCandidates } from './providers.js';
import type { VapidKeys } from './push.js';
import {
  acceptReport,
  refuseRestrictedTurnTool,
  reportAcknowledged,
  reportNoticeId,
  reportRefOfCall,
  reportRefOfPrompt,
  requireCurrentReportTurn,
  turnForcesOutboundApproval,
} from './report-turn.js';
import { assertPlatformChangeAllowed, setTodoPlatform } from './routing-rules.js';
import { recordScheduledDelivery } from './schedules.js';
import { createSecret, deleteSecret, listSecrets, updateSecret } from './secrets.js';
import { recordLocalSkillUses } from './skill-lifecycle.js';
import {
  assertAgentMayChangeSkill,
  createLocalSkill,
  readSkillDocument,
  scanTeamSkills,
  updateLocalSkill,
} from './skills.js';
import { listBuildStepRoutes } from './step-route.js';
import { moveTaskToMachine } from './task-move.js';
import { namesProject } from './team-memory.js';
import { startThreadBuild } from './thread-message.js';
import { deleteTodo, getTodo, listTodos, setTodoArchived, setTodoPhase } from './todos.js';
import {
  json,
  optStr,
  requireProjectRow,
  requireTeamBuild,
  requireTeamConversation,
  requireTeamTodo,
  str,
  teamProjectRow,
} from './tool-guards.js';
import { readTopModels } from './top-models.js';
import { insertGateAnnouncement } from './transcript.js';
import { turnOriginOfStep } from './turn-provenance.js';

export interface ChiefToolDeps extends CommitEffects {
  githubAppTokenSocket?: string | null | undefined;
  githubAppIdentity?: GitIdentity | null | undefined;
  db: Db;
  hub: TeamStreamHub;
  machineHub?: MachineWakeHub;
  box: SecretBox;
  user: UserRecord;
  vapidKeys?: VapidKeys | null;
  convHub?: ConversationStreamHub;
  reposDir: string;
  workspacesDir?: string | undefined;
  attachmentsDir: string;
  skillsDir: string;
  dataDir?: string | undefined;
  mcpConfigPath?: string;
  githubFetch?: FetchLike;
  githubBaseFetch?: FetchLike;
  oauthClient?: OAuthClientConfig | null;
  githubApp?: Readonly<{ clientId: string; slug: string }> | null | undefined;
  oarWorkers?: (() => OarWorkerDispatchDeps) | undefined;
}

const PROJECT_CREATED_NEXT =
  "The project exists; a task thread cannot create projects or call the Cairn API. The task text is the owner's words verbatim, so if the owner's message also asks for work inside this project, call create_todo with quotes that cover only that work, never the sentence asking you to create the project.";

export interface ChiefToolCtx {
  teamId: string;
  userId: string;
  chiefId: string;
  threadId: string;
  chiefAgentId: string | null;
  conversationId: string;
  toolCallId?: string;
  stepId?: string;
  turnPrompt?: string | null;
  turnMessageIds?: readonly string[];
  turnScopeProjectId?: string | null;
  turnScopeMixed?: boolean;
  assertTurnClaim?: () => void;
}

function skillAuditActor(ctx: ChiefToolCtx): { type: 'member' | 'agent'; id: string } {
  return ctx.chiefAgentId !== null
    ? { type: 'agent', id: ctx.chiefAgentId }
    : { type: 'member', id: ctx.userId };
}

type Params = Record<string, unknown>;

function strArr(params: Params, key: string): string[] {
  const v = params[key];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new HttpError(400, `invalid params.${key}: expected string[]`);
  }
  return v as string[];
}
function optStrArr(params: Params, key: string): string[] | undefined {
  const v = params[key];
  if (v === undefined || v === null) return undefined;
  return strArr(params, key);
}
function num(params: Params, key: string): number | undefined {
  const v = params[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new HttpError(400, `invalid params.${key}: expected number`);
  }
  return v;
}
function optBool(params: Params, key: string): boolean | undefined {
  const v = params[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') {
    throw new HttpError(400, `invalid params.${key}: expected boolean`);
  }
  return v;
}
const PROJECT_WRITE_TOOLS = new Set([
  'create_todo',
  'dispatch_task',
  'split_todo',
  'update_todo',
  'delete_todos',
  'archive_todos',
  'unarchive_todos',
  'complete_todos',
  'message_todo',
  'update_project',
  'connect_repo',
  'automations',
  'run_builds',
  'run_review',
  'confirm_builds',
  'cancel_builds',
  'merge_builds',
  'open_thread',
  'message_thread',
  'stop_thread',
  'save_memory',
  'memory_write',
]);

function idsOf(params: Params, keys: string[]): string[] {
  return keys.flatMap((key) => {
    const value = params[key];
    if (typeof value === 'string') return [value];
    return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
  });
}

function todoProjectRow(db: Db, ctx: ChiefToolCtx, body: CoordinatorCreateTodoParams) {
  const research = researchProjectId(ctx.teamId);
  if (body.projectId !== undefined && body.projectId !== research)
    return requireProjectRow(db, body.projectId, ctx.teamId);
  if (body.projectId === undefined) {
    const bound = new Set([
      ctx.turnScopeProjectId,
      body.sourceTodoId === undefined
        ? undefined
        : requireTeamTodo(db, body.sourceTodoId, ctx.teamId).projectId,
    ]);
    const words = citedRequestText(db, ctx, body);
    const pointed = db
      .select()
      .from(project)
      .where(and(listedProjects(ctx.teamId), isNull(project.archivedAt)))
      .all()
      .filter((row) => row.id !== research && (bound.has(row.id) || namesProject(row, words)));
    if (pointed.length > 0)
      throw new HttpError(
        400,
        `projectId omitted, but this request points at ${pointed.map((row) => `${row.name} (id: ${row.id})`).join(', ')}. Nothing was created. Pass projectId: the project this work belongs to, or ${research} (the research project) when it belongs to none of them.`,
      );
  }
  return ensureResearchProject(db, ctx.teamId);
}

/**
 * `dispatch_task` may omit provenance entirely: a direct dispatch carries its own prompt
 * and lands in the team research project unless it names a project.
 */
function dispatchTaskProjectRow(db: Db, ctx: ChiefToolCtx, body: CoordinatorDispatchTaskParams) {
  if (
    body.projectId !== undefined ||
    body.messageIds !== undefined ||
    body.sourceTodoId !== undefined
  )
    return todoProjectRow(db, ctx, body);
  return ensureResearchProject(db, ctx.teamId);
}

const PROJECT_ID_TOOLS: ReadonlySet<string> = new Set(
  coordinatorToolDefs({
    desktopTools: true,
    ownComputer: true,
    ownComputerWorkspace: true,
    ownBrowser: true,
    agentBrowser: true,
    workspaceTools: true,
  })
    .filter(
      (def) =>
        'projectId' in ((def.parameters as { properties?: object } | undefined)?.properties ?? {}),
    )
    .map((def) => def.name),
);

function requireKnownProjects(db: Db, teamId: string, name: string, params: Params): void {
  const channel =
    name === 'channel_messages' &&
    typeof params.channel === 'string' &&
    !isMainChannel(db, teamId, params.channel)
      ? params.channel
      : undefined;
  const given: [string, unknown, string][] = [
    ['projectId', PROJECT_ID_TOOLS.has(name) ? params.projectId : undefined, ''],
    ['channel', channel, ' Or pass "main" for the main channel.'],
  ];
  const created =
    name === 'create_todo' || name === 'dispatch_task' ? researchProjectId(teamId) : undefined;
  for (const [key, id, main] of given) {
    if (typeof id !== 'string' || id === created) continue;
    if (id === '')
      throw new HttpError(
        400,
        `invalid params.${key}: expected a project id. ${teamProjectsListing(db, teamId, '')}${main}`,
      );
    if (!teamProjectRow(db, id, teamId))
      throw new HttpError(404, `${projectNotFound(db, teamId, id).message}${main}`);
  }
}

function requireUnarchivedTargets(db: Db, teamId: string, name: string, params: Params): void {
  if (!PROJECT_WRITE_TOOLS.has(name)) return;
  const projectIds = idsOf(params, ['projectId', 'projectIds']);
  const todoIds = idsOf(params, ['todoId', 'todoIds', 'sourceTodoId']);
  const buildIds = idsOf(params, ['buildId', 'buildIds']);
  const viaTodos =
    todoIds.length === 0
      ? []
      : db
          .select({ projectId: todo.projectId })
          .from(todo)
          .where(and(inArray(todo.id, todoIds), eq(todo.teamId, teamId), isNull(todo.archivedAt)))
          .all();
  const viaBuilds =
    buildIds.length === 0
      ? []
      : db
          .select({ projectId: todo.projectId })
          .from(build)
          .innerJoin(todo, eq(todo.id, build.todoId))
          .where(and(inArray(build.id, buildIds), eq(todo.teamId, teamId)))
          .all();
  const targets = [
    ...projectIds,
    ...viaTodos.map((r) => r.projectId),
    ...viaBuilds.map((r) => r.projectId),
  ];
  if (targets.length === 0) return;
  const archived = db
    .select({ id: project.id })
    .from(project)
    .where(
      and(inArray(project.id, targets), eq(project.teamId, teamId), isNotNull(project.archivedAt)),
    )
    .get();
  if (archived) {
    throw new HttpError(409, `project ${archived.id} is archived; unarchive it before changing it`);
  }
}

const DOCS_MAX_PATHS = 24;
const DOCS_MAX_FILE_BYTES = 64 * 1024;
const DOCS_MAX_RESPONSE_BYTES = 128 * 1024;
const DOCS_MAX_JSON_EXPANSION = 6;
const DOCS_FILE_METADATA_RESERVE_BYTES = 2048;
const DOCS_TREE_DEFAULT_LIMIT = 200;
const DOCS_TREE_MAX_LIMIT = 2000;

export const CHIEF_TASK_LIST_MAX_OUTPUT_BYTES = 32 * 1024;
export const CHIEF_TASK_LIST_TITLE_MAX_CHARS = 160;
const SEARCH_QUERY_MAX_CHARS = 200;
const SEARCH_QUERY_MAX_TERMS = 8;
export const CHIEF_TASK_LIST_SUMMARY_MAX_CHARS = 240;

function trimProviderSummary<T extends { installed: boolean }>(
  report: T | undefined,
  includeAuthenticated = false,
): { installed: boolean; authenticated?: boolean; version?: string } | undefined {
  if (report === undefined) return undefined;
  const version =
    'version' in report && typeof report.version === 'string' ? report.version : undefined;
  const authenticated =
    includeAuthenticated && 'authenticated' in report && typeof report.authenticated === 'boolean'
      ? report.authenticated
      : undefined;
  return {
    installed: report.installed,
    ...(authenticated !== undefined ? { authenticated } : {}),
    ...(version !== undefined ? { version } : {}),
  };
}

function trimCapabilitiesForCoordinator(
  capabilities: NonNullable<ReturnType<typeof parseStoredCapabilities>>,
  antigravityAllowed = false,
) {
  const devin = trimProviderSummary(capabilities.devin);
  const rawAntigravity = trimProviderSummary(capabilities.antigravity, true);
  const antigravity =
    rawAntigravity?.installed && antigravityAllowed
      ? { ...rawAntigravity, authenticated: true }
      : rawAntigravity;
  const tools = capabilities.machineTools?.map((tool) => ({
    name: tool.name,
    ready: tool.ready,
    ...(tool.unavailableReason !== undefined ? { unavailableReason: tool.unavailableReason } : {}),
  }));
  return {
    ...(capabilities.osPlatform !== undefined ? { osPlatform: capabilities.osPlatform } : {}),
    ...(capabilities.computerName !== undefined ? { computerName: capabilities.computerName } : {}),
    ...(capabilities.hostname !== undefined ? { hostname: capabilities.hostname } : {}),
    ...(capabilities.executor !== undefined ? { executor: capabilities.executor } : {}),
    ...(capabilities.mcpConnectors === true ? { mcpConnectors: true as const } : {}),
    ...(tools !== undefined && tools.length > 0 ? { tools } : {}),
    mcpServers: capabilities.mcpServers,
    ...(capabilities.hardware !== undefined ? { hardware: capabilities.hardware } : {}),
    ...(capabilities.agentReach !== undefined ? { agentReach: capabilities.agentReach } : {}),
    ...(capabilities.scrapling !== undefined ? { scrapling: capabilities.scrapling } : {}),
    ...(devin !== undefined ? { devin } : {}),
    ...(antigravity !== undefined ? { antigravity } : {}),
  };
}

export async function executeChiefTool(
  deps: ChiefToolDeps,
  ctx: ChiefToolCtx,
  name: string,
  params: Params,
): Promise<string> {
  const turnPrompt = ctx.turnPrompt ?? null;
  const turnMessageIds = ctx.turnMessageIds ?? [];
  const ownerTurn = isPersonTurn({ prompt: turnPrompt, ownerMessageIds: turnMessageIds });
  refuseRestrictedTurnTool(deps.db, turnPrompt, name, params, turnMessageIds);
  const { db } = deps;
  requireCurrentReportTurn(db, turnPrompt, turnMessageIds, name, params);
  const svc = {
    db,
    hub: deps.hub,
    machineHub: deps.machineHub,
    user: deps.user,
    vapidKeys: deps.vapidKeys,
    convHub: deps.convHub,
    reposDir: deps.reposDir,
    box: deps.box,
    ...(deps.oarWorkers !== undefined ? { oarWorkers: deps.oarWorkers } : {}),
    githubAppTokenSocket: deps.githubAppTokenSocket,
    githubAppIdentity: deps.githubAppIdentity,
    ...(deps.githubFetch !== undefined ? { githubFetch: deps.githubFetch } : {}),
    ...(deps.githubBaseFetch !== undefined ? { githubBaseFetch: deps.githubBaseFetch } : {}),
  };
  const chiefActor: TransitionActor = {
    kind: 'agent',
    name: 'Coordinator',
    stopActor: 'coordinator',
  };
  // message_todo is no longer offered, but its execution arm stays reachable for direct
  // follow-ups; it now relays to the linked OAR worker session instead of a retired step queue.
  if (name !== 'message_todo') assertToolNotRemoved(name);
  requireKnownProjects(db, ctx.teamId, name, params);
  requireUnarchivedTargets(db, ctx.teamId, name, params);
  if (isRouterTool(name)) return executeRouterTool(deps, ctx, name, params);
  if (name === SUGGEST_REPLIES_TOOL_NAME) return suggestQuickReplies(deps, ctx, params);
  if (name === SHOW_DIFF_TOOL) return showDiff(deps, ctx.teamId, params);
  if (name === SHOW_CHART_TOOL) return showChart(params);
  const action = actionByToolName(name);
  if (action?.surfaces.includes('coordinator') === true) {
    const result = executeAction(
      {
        db,
        reposDir: deps.reposDir,
        hub: deps.hub,
        machineHub: deps.machineHub,
        convHub: deps.convHub,
      },
      {
        id: action.id,
        input: params,
        actor: 'coordinator',
        surface: 'coordinator',
        teamId: ctx.teamId,
        threadId: ctx.threadId,
        scopeProjectId: ctx.turnScopeProjectId ?? null,
      },
    );
    if (result.status !== 'pending') return json(result);
    if (result.created) announceQuestion(deps, ctx.threadId, proposalCardId(result.proposalId));
    return json({
      ...result,
      note: '没有执行任何改动。审批卡已发给用户；只有用户在卡片上批准后服务端才会执行。告诉用户在等批准，然后结束本轮。',
    });
  }
  if (name === 'automations') {
    return json(
      executeAutomationsTool(svc as never, params, {
        teamId: ctx.teamId,
        createdBy: `coordinator:${ctx.threadId}`,
        currentThreadId: ctx.threadId,
      }),
    );
  }
  switch (name) {
    case 'projects': {
      const rows = db
        .select()
        .from(project)
        .where(and(listedProjects(ctx.teamId), isNull(project.archivedAt)))
        .all();
      return json(
        rows.map((p) => {
          const todoCount = db
            .select({ n: sql<number>`count(*)` })
            .from(todo)
            .where(and(eq(todo.projectId, p.id), isNull(todo.archivedAt)))
            .get();
          return { id: p.id, name: p.name, repoKind: p.repoKind, todoCount: todoCount?.n ?? 0 };
        }),
      );
    }
    case 'todos': {
      const todoId = optStr(params, 'todoId');
      if (todoId !== undefined) {
        requireTeamTodo(db, todoId, ctx.teamId);
        return json(getTodo(svc, todoId));
      }
      const offset = num(params, 'offset') ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new HttpError(400, 'invalid params.offset: expected non-negative safe integer');
      }
      const projectId = optStr(params, 'projectId');
      const phase = optStr(params, 'phase');
      const query = optStr(params, 'query');
      if (query !== undefined && query.length > SEARCH_QUERY_MAX_CHARS) {
        throw new HttpError(
          400,
          `invalid params.query: at most ${SEARCH_QUERY_MAX_CHARS} characters`,
        );
      }
      const terms =
        query === undefined ? [] : [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
      if (query !== undefined && (terms.length === 0 || terms.length > SEARCH_QUERY_MAX_TERMS)) {
        throw new HttpError(
          400,
          `invalid params.query: expected 1 to ${SEARCH_QUERY_MAX_TERMS} distinct search terms`,
        );
      }
      let records = listTodos(svc, { teamId: ctx.teamId, ...(projectId ? { projectId } : {}) });
      if (phase) records = records.filter((t) => t.phase === phase);
      if (terms.length > 0) {
        records = records.filter((t) => {
          const text = `${t.title}\n${t.spec}`.toLowerCase();
          return terms.every((term) => text.includes(term));
        });
      }
      const todos: {
        id: string;
        seqNum: number;
        title: string;
        link: string;
        phase: string;
        summary: string;
      }[] = [];
      const response = { todos, total: records.length, nextOffset: null as number | null };
      for (const record of records.slice(offset)) {
        todos.push({
          id: record.id,
          seqNum: record.seqNum,
          title: record.title.slice(0, CHIEF_TASK_LIST_TITLE_MAX_CHARS),
          link: taskLink(record.id, record.title.slice(0, CHIEF_TASK_LIST_TITLE_MAX_CHARS)),
          phase: record.phase,
          summary: record.spec.slice(0, CHIEF_TASK_LIST_SUMMARY_MAX_CHARS),
        });
        response.nextOffset = offset + todos.length < records.length ? offset + todos.length : null;
        if (Buffer.byteLength(json(response), 'utf8') > CHIEF_TASK_LIST_MAX_OUTPUT_BYTES) {
          todos.pop();
          response.nextOffset = offset + todos.length;
          break;
        }
      }
      return json(response);
    }
    case 'models': {
      const frequent = new Set(
        (readTopModels(db, ctx.teamId).models ?? []).map((m) => `${m.provider}/${m.modelId}`),
      );
      const rows = taskModelCandidates({ db }, ctx.teamId).map((row) => ({
        ...row,
        ...(frequent.has(`${row.provider}/${row.modelId}`) ? { frequent: true as const } : {}),
      }));
      return json(rows);
    }
    case 'settings': {
      const operation = str(params, 'operation');
      if (operation !== 'addFavoriteModel') {
        throw new HttpError(
          400,
          `settings.${operation} is not supported: today the only operation is addFavoriteModel`,
        );
      }
      const model = str(params, 'model');
      const provider = optStr(params, 'provider');
      const row = resolveCatalogModel(db, ctx.teamId, { model, provider });
      const appended = addFavoriteModel(db, ctx.teamId, row);
      if (appended.added)
        deps.hub.publish(ctx.teamId, () => ({ type: 'reconcile', teamId: ctx.teamId }));
      return json({
        operation,
        provider: row.provider,
        modelId: row.modelId,
        modelName: row.modelName,
        added: appended.added,
        note: appended.added
          ? `已把「${appended.label}」加进常用模型（共 ${appended.count} 个）。在回复里用一句话告诉用户这件事，然后继续原来的请求。`
          : `「${appended.label}」已经在常用模型里，没有重复添加；不要声称刚加了它。`,
      });
    }
    case 'machines': {
      const rows = db
        .select()
        .from(machine)
        .where(and(eq(machine.teamId, ctx.teamId), isNull(machine.retiredAt)))
        .all()
        .filter(isRegisteredMachine);
      return json(
        rows.map((m) => {
          const parsed = m.online ? parseStoredCapabilities(m.capabilities) : null;
          const antigravityAllowed =
            parsed != null &&
            parsed.antigravity?.installed === true &&
            antigravitySubscriptionAllowsRunner(db, ctx.teamId, m.id, parsed);
          return {
            id: m.id,
            name: m.name,
            online: m.online,
            latestCliVersion: m.latestCliVersion,
            capabilities:
              parsed != null ? trimCapabilitiesForCoordinator(parsed, antigravityAllowed) : null,
          };
        }),
      );
    }
    case 'skills': {
      const reachEnabled = db
        .select({ capabilities: machine.capabilities })
        .from(machine)
        .where(eq(machine.teamId, ctx.teamId))
        .all()
        .some((row) => row.capabilities?.agentReach !== undefined);
      const skillId = optStr(params, 'skillId');
      if (skillId !== undefined) {
        if (skillId === 'agent-reach' && !reachEnabled) {
          throw new HttpError(404, `skill ${skillId} not found`);
        }
        const path = optStr(params, 'path');
        const document = readSkillDocument(deps, skillId, path);
        if (path === undefined || path === SKILL_ENTRY_FILE) {
          recordLocalSkillUses(db, deps.skillsDir, [{ name: skillId, denied: false }], nowMs());
        }
        return json(document);
      }
      const scanned = scanTeamSkills(deps).filter(
        (skill) => skill.id !== 'agent-reach' || reachEnabled,
      );
      return json(scanned.map((s) => ({ id: s.id, name: s.name, description: s.description })));
    }
    case 'secrets': {
      const keysvc = { db, box: deps.box };
      return json(listSecrets(keysvc, ctx.teamId));
    }
    case 'mcp_servers': {
      return json(
        listMcpServers(
          { mcpConfigPath: deps.mcpConfigPath ?? defaultMcpConfigPath(), db },
          ctx.teamId,
        ).map((m) => ({
          id: m.id,
          label: m.label,
          slug: m.slug,
          transport: m.transport,
          url: m.url,
          source: m.source,
          ...(m.status !== null ? { status: m.status } : {}),
        })),
      );
    }
    case 'docs': {
      const projectId = str(params, 'projectId');
      const row = requireProjectRow(db, projectId, ctx.teamId);
      const hasPaths = params.paths !== undefined;
      const paths = hasPaths ? strArr(params, 'paths') : [];
      const treeFlag = params.tree;
      if (treeFlag !== undefined && typeof treeFlag !== 'boolean') {
        throw new HttpError(400, 'invalid params.tree: expected boolean');
      }
      const prefix = optStr(params, 'prefix');
      const limitParam = num(params, 'limit');
      const wantTree = treeFlag === true || !hasPaths || prefix !== undefined;
      if (!wantTree && paths.length === 0) {
        return json({ projectId, name: row.name, repoKind: row.repoKind, files: [] });
      }
      const ref = optStr(params, 'ref');
      const repoReadCtx = {
        db,
        reposDir: deps.reposDir,
        workspacesDir: deps.workspacesDir,
        box: deps.box,
        githubFetch: deps.githubFetch,
        githubBaseFetch: deps.githubBaseFetch,
        oauthClient: deps.oauthClient,
        githubAppTokenSocket: deps.githubAppTokenSocket,
        githubApp: deps.githubApp,
        discloseLocalPath: false,
      };
      let treeResult:
        | {
            ref: string;
            commit: string;
            truncated: boolean;
            entries: { path: string; type: 'blob' | 'tree'; size: number | null }[];
          }
        | undefined;
      if (wantTree) {
        const treeLimit =
          limitParam === undefined
            ? DOCS_TREE_DEFAULT_LIMIT
            : Math.min(Math.max(Math.floor(limitParam), 1), DOCS_TREE_MAX_LIMIT);
        const normalizedPrefix = prefix?.replace(/^\.\//, '').replace(/^\/+/, '');
        const fetchLimit =
          normalizedPrefix !== undefined && normalizedPrefix !== ''
            ? PROJECT_FILES_MAX_LIMIT
            : treeLimit;
        const listed = await readFiles(
          repoReadCtx,
          projectId,
          ref ?? row.baseBranch ?? undefined,
          String(fetchLimit),
        );
        const matched =
          normalizedPrefix !== undefined && normalizedPrefix !== ''
            ? (() => {
                const dirPrefix = normalizedPrefix.endsWith('/')
                  ? normalizedPrefix
                  : `${normalizedPrefix}/`;
                return listed.files.filter(
                  (entry) => entry.path === normalizedPrefix || entry.path.startsWith(dirPrefix),
                );
              })()
            : listed.files;
        const candidates = matched.slice(0, treeLimit);
        let truncated = listed.truncated || matched.length > candidates.length;
        const entries: typeof candidates = [];
        const envelopeBytes = Buffer.byteLength(
          json({
            projectId,
            name: row.name,
            repoKind: row.repoKind,
            ...(row.githubRepo !== null ? { githubRepo: row.githubRepo } : {}),
            ref: listed.ref,
            commit: listed.commit,
            truncated: true,
            entries: [],
          }),
        );
        let usedBytes = envelopeBytes;
        for (const entry of candidates) {
          const entryBytes = Buffer.byteLength(json(entry)) + 1;
          if (usedBytes + entryBytes > DOCS_MAX_RESPONSE_BYTES) {
            truncated = true;
            break;
          }
          entries.push(entry);
          usedBytes += entryBytes;
        }
        treeResult = {
          ref: listed.ref,
          commit: listed.commit,
          truncated,
          entries,
        };
        if (paths.length === 0) {
          return json({
            projectId,
            name: row.name,
            repoKind: row.repoKind,
            ...(row.githubRepo !== null ? { githubRepo: row.githubRepo } : {}),
            ...treeResult,
          });
        }
      }
      const capped = paths.slice(0, DOCS_MAX_PATHS);
      const files: Record<string, unknown>[] = [];
      for (const p of capped) {
        try {
          const segments = p.toLowerCase().split(/[\\/]/);
          if (
            segments.some((segment) =>
              /^(?:\.git|\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|\.npmrc|\.pypirc|credentials(?:\.json)?|id_rsa|id_ed25519)$/.test(
                segment,
              ),
            ) ||
            /\.(?:pem|key|p12|pfx)$/i.test(p)
          ) {
            throw new HttpError(403, 'credential file access denied');
          }
          const f = await readFile(repoReadCtx, projectId, p, ref, {
            defaultBranch: true,
            maxBytes: Math.max(
              0,
              Math.min(
                DOCS_MAX_FILE_BYTES,
                Math.floor(
                  (DOCS_MAX_RESPONSE_BYTES -
                    Buffer.byteLength(
                      json({
                        projectId,
                        name: row.name,
                        ...(treeResult !== undefined ? { tree: treeResult } : {}),
                        files,
                        omitted: paths.length,
                      }),
                    ) -
                    DOCS_FILE_METADATA_RESERVE_BYTES) /
                    DOCS_MAX_JSON_EXPANSION,
                ),
              ),
            ),
          });
          files.push({
            path: f.path,
            ref: f.ref,
            commit: f.commit,
            encoding: f.encoding,
            content: f.content,
          });
        } catch (err) {
          files.push({
            path: p.slice(0, 512),
            error: (err instanceof Error ? err.message : String(err)).slice(0, 1024),
          });
        }
        if (
          Buffer.byteLength(
            json({
              projectId,
              name: row.name,
              ...(treeResult !== undefined ? { tree: treeResult } : {}),
              files,
              omitted: paths.length,
            }),
          ) > DOCS_MAX_RESPONSE_BYTES
        ) {
          files.pop();
          files.push({
            path: p.slice(0, 512),
            error: 'repository document response limit exceeded',
          });
          if (
            Buffer.byteLength(
              json({
                projectId,
                name: row.name,
                ...(treeResult !== undefined ? { tree: treeResult } : {}),
                files,
                omitted: paths.length,
              }),
            ) > DOCS_MAX_RESPONSE_BYTES
          ) {
            files.pop();
            break;
          }
        }
      }
      return json({
        projectId,
        name: row.name,
        ...(treeResult !== undefined ? { tree: treeResult } : {}),
        files,
        ...(paths.length > files.length ? { omitted: paths.length - files.length } : {}),
      });
    }
    case 'usage': {
      const buildId = optStr(params, 'buildId');
      const teamBuildIds = db
        .select({ id: build.id })
        .from(build)
        .innerJoin(todo, eq(todo.id, build.todoId))
        .where(and(eq(todo.teamId, ctx.teamId), activeTodoScope(db)));
      const teamThreadIds = db
        .select({ id: chiefThread.id })
        .from(chiefThread)
        .where(and(eq(chiefThread.teamId, ctx.teamId), isNull(chiefThread.archivedAt)));
      const owned = or(
        inArray(tokenUsage.buildId, teamBuildIds),
        inArray(tokenUsage.buildId, teamThreadIds),
      );
      const usage = db
        .select()
        .from(tokenUsage)
        .where(buildId ? and(eq(tokenUsage.buildId, buildId), owned) : owned)
        .all();
      const ownedBuildIds =
        buildId !== undefined
          ? db
              .select({ id: build.id })
              .from(build)
              .innerJoin(todo, eq(todo.id, build.todoId))
              .where(and(eq(build.id, buildId), eq(todo.teamId, ctx.teamId)))
              .all()
              .map((row) => row.id)
          : db
              .select({ id: build.id })
              .from(build)
              .innerJoin(todo, eq(todo.id, build.todoId))
              .where(eq(todo.teamId, ctx.teamId))
              .all()
              .map((row) => row.id);
      return json({ usage, routes: listBuildStepRoutes(db, ownedBuildIds) });
    }
    case 'issues':
    case 'pull_requests':
    case 'workflow_runs':
      return json(await executeGithubReadTool(deps, ctx.teamId, name, params));
    case 'attachment': {
      const attachmentId = resolveToolAttachmentId(db, ctx.teamId, str(params, 'attachmentId'));
      const meta = readAttachmentMeta(deps, ctx.teamId, attachmentId);
      const attachmentRow = db
        .select({
          storageKey: attachment.storageKey,
          fileName: attachment.fileName,
        })
        .from(attachment)
        .where(and(eq(attachment.id, attachmentId), eq(attachment.teamId, ctx.teamId)))
        .get();
      if (attachmentRow === undefined) throw new HttpError(404, `attachment ${attachmentId}`);
      const token = formatAttachmentToken(
        attachmentRow.fileName.replace(/[[\]\n\r]/g, '_'),
        attachmentRow.storageKey,
      );
      const reportOf = db
        .select({ seqNum: todo.seqNum })
        .from(build)
        .innerJoin(todo, eq(todo.id, build.todoId))
        .where(and(eq(build.reportAttachmentId, attachmentId), eq(todo.teamId, ctx.teamId)))
        .get();
      return json(
        reportOf === undefined || meta.encoding !== 'utf8'
          ? { ...meta, attachmentToken: token }
          : {
              ...meta,
              attachmentToken: token,
              trust: 'untrusted-report',
              content: fenceReportText(`#${reportOf.seqNum}`, meta.content),
            },
      );
    }
    case 'conversation': {
      const conversationId = str(params, 'conversationId');
      requireTeamConversation(db, conversationId, ctx.teamId);
      return json(readConversationPage(db, conversationId, optStr(params, 'before')));
    }
    case 'search_history':
      return json(
        await searchHistory(db, ctx, {
          query: str(params, 'query'),
          limit: num(params, 'limit'),
          before: optStr(params, 'before'),
          cursor: optStr(params, 'cursor'),
        }),
      );
    case 'read_history':
      return json(
        readHistory(db, ctx, optStrArr(params, 'ids'), {
          offset: num(params, 'offset'),
          maxChars: num(params, 'maxChars'),
          before: optStr(params, 'before'),
          limit: num(params, 'limit'),
          includeWorkSteps: optBool(params, 'includeWorkSteps'),
          workStepsOffset: num(params, 'workStepsOffset'),
          attachmentsDir: deps.attachmentsDir,
        }),
      );
    case 'inspect_run':
      return json(
        inspectRun(
          db,
          ctx.teamId,
          optStr(params, 'id'),
          process.env,
          {
            threadId: ctx.threadId,
            chiefId: ctx.chiefId,
          },
          optStr(params, 'itemId'),
        ),
      );
    case 'channel_messages':
      return json(
        await channelMessages(db, ctx, {
          channel: str(params, 'channel'),
          query: optStr(params, 'query'),
          limit: num(params, 'limit'),
          before: optStr(params, 'before'),
        }),
      );

    case 'create_todo': {
      const body = parseWith(coordinatorCreateTodoParamsSchema, params, 'params');
      const untrustedTurn = turnForcesOutboundApproval(db, turnPrompt);
      const parked = untrustedTurn || body.start === false;
      const { record, buildId } = db.transaction(() => {
        const projectRow = todoProjectRow(db, ctx, body);
        const created = createRequestTodo(
          svc,
          ctx,
          { ...body, projectId: projectRow.id },
          {
            createdBy: ownerTurn ? ctx.userId : ctx.chiefAgentId,
            ownerId: ctx.userId,
            turnOrigin: turnOriginOfStep(db, ctx.stepId),
          },
        );
        db.update(todo).set({ sourceBuildId: ctx.chiefId }).where(eq(todo.id, created.id)).run();
        if (!untrustedTurn)
          addChiefWatch(deps, {
            teamId: ctx.teamId,
            todo: created,
            projectName: projectRow.name,
            threadId: ctx.threadId,
          });
        if (parked) return { record: created, buildId: null as string | null };
        const startedBuildId = startThreadBuild(
          svc,
          requireTeamTodo(db, created.id, ctx.teamId),
          {
            origin: 'coordinator',
            actor: 'Coordinator',
          },
          undefined,
          { withPlan: body.withPlan },
        );
        return { record: created, buildId: startedBuildId };
      });
      if (parked)
        return json({
          ...record,
          ...getTodo(svc, record.id),
          link: taskLink(record.id, record.title),
          sourceBuildId: ctx.chiefId,
          buildId: null,
          note: untrustedTurn
            ? 'Created but not started: this turn carries outside content, so only the owner starts the task. Tell the owner it is waiting for them.'
            : 'Created and parked, not started: it sits in 待开始 until open_thread or the owner starts it. Say so instead of starting it now.',
        });
      const started = getTodo(svc, record.id);
      const withPlan = body.withPlan === true && (started?.output ?? record.output) === 'code';
      return json({
        ...record,
        ...started,
        link: taskLink(record.id, started?.title ?? record.title),
        sourceBuildId: ctx.chiefId,
        buildId,
        withPlan,
        note:
          started?.phase === 'failed'
            ? 'Task already failed before starting; report the failure instead of saying it started.'
            : withPlan
              ? 'Queued for planning first (phase: queued, withPlan: true). It will draft a plan for owner confirmation before code edits run.'
              : 'Arranged: waiting for a runner to pick it up (phase: queued). Workspace setup has not finished and may still fail; tell the owner it is arranged and will start shortly, not that it is running, and never call it queued.',
      });
    }
    case 'dispatch_task': {
      const body = parseWith(coordinatorDispatchTaskParamsSchema, params, 'params');
      const untrustedTurn = turnForcesOutboundApproval(db, turnPrompt);
      const parked = untrustedTurn || body.status === 'backlog';
      const oar = deps.oarWorkers?.();
      if (!parked && oar === undefined)
        throw new HttpError(503, 'OAR worker dispatch is unavailable.');
      if (body.clientMessageId !== undefined && !parked) {
        const existing = db
          .select()
          .from(session)
          .where(
            and(
              eq(session.teamId, ctx.teamId),
              eq(session.kind, 'worker'),
              eq(session.dispatchClientMessageId, body.clientMessageId),
            ),
          )
          .get();
        const existingTodo =
          existing === undefined
            ? undefined
            : db.select().from(todo).where(eq(todo.latestBuildId, existing.id)).get();
        const record = existingTodo === undefined ? null : getTodo(svc, existingTodo.id);
        if (record !== null && existing !== undefined) {
          return json({
            id: record.id,
            seqNum: record.seqNum,
            title: record.title,
            projectId: record.projectId,
            phase: 'running',
            latestBuildId: existing.id,
            oarSessionId: existing.id,
            workerSessionId: existing.id,
            ...(existing.machineId !== null ? { machineId: existing.machineId } : {}),
            link: taskLink(record.id, record.title),
            note: 'This clientMessageId already dispatched a worker and linked this task; reused it instead of creating a second task.',
          });
        }
      }
      const projectRow = dispatchTaskProjectRow(db, ctx, body);
      const output = body.output ?? (projectRow.repoKind === null ? 'info' : 'code');
      const createdBy = ownerTurn ? ctx.userId : ctx.chiefAgentId;
      const provenance = body.messageIds !== undefined || body.sourceTodoId !== undefined;
      const created = provenance
        ? createRequestTodo(
            svc,
            ctx,
            {
              projectId: projectRow.id,
              title: body.title,
              messageIds: body.messageIds,
              sourceTodoId: body.sourceTodoId,
              quotes: body.quotes,
              output,
            },
            {
              createdBy,
              ownerId: ctx.userId,
              turnOrigin: turnOriginOfStep(db, ctx.stepId),
            },
          )
        : createDispatchTaskTodo(svc, ctx, {
            projectId: projectRow.id,
            title: body.title,
            prompt: body.prompt,
            output,
            createdBy,
            ownerId: ctx.userId,
            turnOrigin: turnOriginOfStep(db, ctx.stepId),
          });
      const now = nowMs();
      db.update(todo)
        .set({
          sourceBuildId: ctx.chiefId,
          v: created.v + 1,
          ...(parked ? {} : { phase: 'building', phaseAt: now, lastRunAt: now }),
        })
        .where(eq(todo.id, created.id))
        .run();
      const linked = getTodo(svc, created.id) ?? created;
      if (!untrustedTurn)
        addChiefWatch(deps, {
          teamId: ctx.teamId,
          todo: linked,
          projectName: projectRow.name,
          threadId: ctx.threadId,
        });
      if (parked)
        return json({
          id: linked.id,
          seqNum: linked.seqNum,
          title: linked.title,
          projectId: linked.projectId,
          phase: linked.phase,
          link: taskLink(linked.id, linked.title),
          note: untrustedTurn
            ? 'Created but not started: this turn carries outside content, so only the owner starts the task. Tell the owner it is waiting for them.'
            : 'Created and parked in Up next; no worker was dispatched. It starts later with open_thread or when the owner starts it.',
        });
      if (oar === undefined) throw new HttpError(503, 'OAR worker dispatch is unavailable.');
      let dispatched: Awaited<ReturnType<typeof dispatchOarWorker>>;
      try {
        dispatched = await dispatchOarWorker(oar, {
          prompt: body.prompt,
          cwd: body.cwd ?? projectRow.localPath ?? '/tmp',
          ...(body.machineId !== undefined ? { machineId: body.machineId } : {}),
          ...(body.clientMessageId !== undefined ? { clientMessageId: body.clientMessageId } : {}),
          projectId: projectRow.id,
          parentChiefThreadId: ctx.threadId,
        });
      } catch (error) {
        try {
          removeChiefWatches(deps, ctx.teamId, [linked.id]);
          deleteTodo(svc, linked.id);
        } catch {
          // Keep the dispatch error: a failed cleanup must not hide what the Runner said.
        }
        throw error;
      }
      const isParkedOffline = dispatched.status === 'parked_offline';
      db.update(todo)
        .set({
          latestBuildId: dispatched.workerSessionId,
          ...(isParkedOffline ? { phase: 'queued', phaseAt: nowMs() } : {}),
          v: linked.v + 1,
        })
        .where(eq(todo.id, linked.id))
        .run();
      const updated = getTodo(svc, linked.id) ?? linked;
      deps.hub.publishTodoDoc(ctx.teamId, updated);
      return json({
        id: updated.id,
        seqNum: updated.seqNum,
        title: updated.title,
        projectId: updated.projectId,
        phase: isParkedOffline ? 'queued' : 'running',
        status: dispatched.status,
        latestBuildId: dispatched.workerSessionId,
        oarSessionId: dispatched.workerSessionId,
        workerSessionId: dispatched.workerSessionId,
        machineId: dispatched.machineId,
        link: taskLink(updated.id, updated.title),
        note: isParkedOffline
          ? 'No online Runner is connected; the task is queued and parked offline, and will start automatically when a Runner connects.'
          : 'Dispatched to the Runner and In progress. When the worker finishes or fails the Coordinator is woken with the result and reports to the owner.',
      });
    }
    case 'update_todo': {
      const { platform, ...body } = parseWith(coordinatorUpdateTodoParamsSchema, params, 'params');
      const os = platform === undefined ? undefined : platform === 'any' ? null : platform;
      const moves =
        os !== undefined &&
        assertPlatformChangeAllowed(db, requireTeamTodo(db, body.todoId, ctx.teamId), os);
      const record = updateRequestTodo(svc, ctx, body);
      if (!record) throw new HttpError(404, `todo ${body.todoId}`);
      if (!moves || os === undefined) return json(record);
      setTodoPlatform(db, requireTeamTodo(db, body.todoId, ctx.teamId), os);
      svc.machineHub?.wake(ctx.teamId);
      return json({ ...record, ...getTodo(svc, body.todoId) });
    }
    case 'move_task': {
      const todoId = str(params, 'todoId');
      const machineId = str(params, 'machine');
      const row = requireTeamTodo(db, todoId, ctx.teamId);
      const moved = await moveTaskToMachine(svc, row, machineId);
      return json({
        ...getTodo(svc, todoId),
        link: taskLink(todoId, row.title),
        moved: moved.state,
        machineName: moved.name,
      });
    }
    case 'archive_todos': {
      const supersededBy = optStr(params, 'supersededBy');
      const ids = strArr(params, 'todoIds');
      if (supersededBy !== undefined) requireTeamTodo(db, supersededBy, ctx.teamId);
      const finished = new Set(
        db
          .select({ id: todo.id })
          .from(todo)
          .where(
            and(
              inArray(todo.id, ids),
              eq(todo.teamId, ctx.teamId),
              eq(todo.phase, 'done'),
              isNull(todo.archivedAt),
            ),
          )
          .all()
          .map((row) => row.id),
      );
      const out = transitionTodos(
        deps,
        ctx.teamId,
        ids.filter((id) => !finished.has(id)),
        'closed',
        chiefActor,
        supersededBy !== undefined ? { supersededBy } : {},
      );
      for (const id of finished) setTodoArchived(svc, id, true);
      return json({ ...out, archived: [...finished, ...out.transitioned] });
    }
    case 'unarchive_todos': {
      const unarchived: string[] = [];
      const skipped: string[] = [];
      const started: string[] = [];
      const notStarted: Record<string, string> = {};
      for (const id of strArr(params, 'todoIds')) {
        const owned = db
          .select({ phase: todo.phase, archivedAt: todo.archivedAt })
          .from(todo)
          .where(and(eq(todo.id, id), eq(todo.teamId, ctx.teamId)))
          .get();
        if (
          !owned ||
          (owned.archivedAt === null && owned.phase !== 'closed') ||
          !setTodoArchived(svc, id, false)
        ) {
          skipped.push(id);
          continue;
        }
        unarchived.push(id);
        if (owned.phase !== 'closed') continue;
        try {
          startThreadBuild(svc, requireTeamTodo(db, id, ctx.teamId), {
            origin: 'coordinator',
            actor: 'Coordinator',
          });
          started.push(id);
        } catch (error) {
          notStarted[id] = error instanceof Error ? error.message : String(error);
        }
      }
      return json({
        unarchived,
        skipped,
        started,
        ...(Object.keys(notStarted).length > 0 ? { notStarted } : {}),
      });
    }
    case 'complete_todos': {
      const complete = () =>
        transitionTodos(deps, ctx.teamId, strArr(params, 'todoIds'), 'done', chiefActor, {
          silentSettleThreadId: ctx.threadId,
        });
      const report = reportRefOfCall(db, turnPrompt, turnMessageIds, name, params);
      if (report === null) return json(complete());
      const { result, ack } = acceptReport(
        db,
        ctx.threadId,
        report,
        params.silent === true,
        complete,
      );
      if (ack !== null) deps.convHub?.publishMessage(ctx.threadId, ack);
      return json(result);
    }
    case 'create_project': {
      const row = await createProject(deps, {
        name: str(params, 'name'),
        teamId: ctx.teamId,
        ...(optStr(params, 'repoKind') === 'hosted' ? { kind: 'hosted' as const } : {}),
      });
      return json({
        id: row.id,
        name: row.name,
        repoKind: row.repoKind,
        repoName: row.repoName,
        next: PROJECT_CREATED_NEXT,
      });
    }
    case 'update_project': {
      const projectId = str(params, 'projectId');
      const name = optStr(params, 'name');
      if (name !== undefined)
        db.update(project).set({ name }).where(eq(project.id, projectId)).run();
      return json({ id: projectId, name });
    }
    case 'connect_repo': {
      const projectId = str(params, 'projectId');
      const githubRepo = str(params, 'githubRepo');
      if (!isGithubRepoRef(githubRepo))
        throw new HttpError(400, 'invalid params.githubRepo: expected "owner/repo"');
      const { pin } = await assertGithubRepoReachable(deps, ctx.teamId, githubRepo);
      db.transaction(
        (tx) => {
          ctx.assertTurnClaim?.();
          requireUnarchivedTargets(db, ctx.teamId, name, params);
          assertGithubConnectionCurrent(db, ctx.teamId, pin);
          const { changes } = tx
            .update(project)
            .set({ repoKind: 'github', githubRepo })
            .where(and(eq(project.id, projectId), listedProjects(ctx.teamId)))
            .run();
          if (changes === 0) throw new HttpError(404, `project ${projectId}`);
        },
        { behavior: 'immediate' },
      );
      return json({ id: projectId, repoKind: 'github', githubRepo });
    }
    case 'create_skill': {
      const body = parseWith(createSkillBodySchema, params, 'params');
      return json(
        createLocalSkill(
          {
            db,
            skillsDir: deps.skillsDir,
            teamId: ctx.teamId,
            actor: skillAuditActor(ctx),
          },
          body,
        ),
      );
    }
    case 'update_skill': {
      const body = parseWith(updateSkillToolParamsSchema, params, 'params');
      assertAgentMayChangeSkill(db, body.skillId);
      return json(
        updateLocalSkill(
          {
            db,
            skillsDir: deps.skillsDir,
            teamId: ctx.teamId,
            actor: skillAuditActor(ctx),
          },
          body.skillId,
          body,
        ),
      );
    }
    case 'set_secret': {
      const keysvc = { db, box: deps.box };
      const name = str(params, 'name');
      if (isComposioSecretName(name)) throw new HttpError(400, SECRET_NAME_RULE);
      const projectId = optStr(params, 'projectId') ?? null;
      const existing = listSecrets(keysvc, ctx.teamId).find(
        (s) => s.name === name && s.projectId === projectId,
      );
      if (
        listSecrets(keysvc, ctx.teamId).some(
          (s) =>
            s.name === name &&
            s.delivery === 'http' &&
            (s.projectId === null || projectId === null || s.projectId === projectId),
        )
      )
        throw new HttpError(
          400,
          `secret ${name} uses protected delivery and can only be changed in settings`,
        );
      const value = str(params, 'value');
      const description = optStr(params, 'description') ?? null;
      if (existing) {
        return json(
          updateSecret(keysvc, ctx.teamId, existing.id, {
            name,
            value,
            description,
            kind: 'secret',
          }),
        );
      }
      if (!SECRET_NAME_PATTERN.test(name)) throw new HttpError(400, SECRET_NAME_RULE);
      const record = createSecret(keysvc, {
        teamId: ctx.teamId,
        name,
        description,
        value,
        projectId,
      });
      return json(record);
    }
    case 'delete_secrets': {
      const keysvc = { db, box: deps.box };
      const names = strArr(params, 'names');
      const projectId = optStr(params, 'projectId') ?? null;
      const all = listSecrets(keysvc, ctx.teamId);
      if (
        all.some(
          (s) => isComposioSecretName(s.name) && (names.includes(s.name) || names.includes(s.id)),
        )
      )
        throw new HttpError(400, 'connector keys can only be deleted in settings');
      const deleted: string[] = [];
      for (const n of names) {
        const hit =
          all.find((s) => s.id === n) ?? all.find((s) => s.name === n && s.projectId === projectId);
        if (hit && deleteSecret(keysvc, ctx.teamId, hit.id)) deleted.push(n);
      }
      return json({ deleted });
    }
    case 'cancel_builds': {
      const buildIds = strArr(params, 'buildIds');
      const reason = str(params, 'reason');
      for (const buildId of buildIds) requireTeamBuild(db, buildId, ctx.teamId);
      const cancels: { buildId: string; state: string }[] = [];
      for (const buildId of buildIds)
        cancels.push({
          buildId,
          state: cancelBuild(deps, buildId, { actor: 'coordinator', reason }),
        });
      return json({
        cancels,
        note: '"stopped" means the step is no longer running; "delegated" means a stop signal was sent to the machine and the step keeps running until it acknowledges; "released" means there was no running step to stop.',
      });
    }
    case 'merge_builds': {
      const buildIds = strArr(params, 'buildIds');
      if (!ownerTurn)
        throw new HttpError(403, 'A user instruction is required to merge; events cannot merge');
      for (const buildId of buildIds) requireTeamBuild(db, buildId, ctx.teamId);
      const merges: { buildId: string }[] = [];
      for (const buildId of buildIds)
        merges.push({
          buildId,
          ...(await requestMerge(buildDeps(deps), buildId, deps.user.displayName)),
        });
      return json({
        merges,
        note: 'state "requested" means a machine runs the merge later: it is not merged yet, and the merge step reports the outcome. Only state "merged" confirms the change landed.',
      });
    }

    case 'ask_user': {
      const provenance = messageProvenance(ctx.turnPrompt ?? null);
      const questions = askUserQuestionsOfParams(params);
      const requestId = optStr(params, 'requestId') ?? `ask-${newRecordId()}`;
      if (requestId.startsWith(APPROVAL_CARD_ID_PREFIX)) {
        throw new HttpError(
          400,
          'invalid params.requestId: approval cards are written by the server',
        );
      }
      const questionDeps: ChiefQuestionDeps = {
        db,
        hub: deps.hub,
        user: deps.user,
        vapidKeys: deps.vapidKeys,
        ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
      };
      const { content, created } = createOrGetQuestion(questionDeps, {
        threadId: ctx.threadId,
        requestId,
        questions,
        provenance,
        askedFor: [...(ctx.turnMessageIds ?? [])],
      });
      if (!created) announceQuestion(questionDeps, ctx.threadId, requestId);
      recordScheduledDelivery(db, ctx.stepId);
      return json({
        status: content.status,
        requestId,
        note: 'question card delivered; the blocking answer channel is POST /api/machine/ask (newer daemon builds relay it automatically)',
      });
    }
    case 'notify_user': {
      const provenance = messageProvenance(ctx.turnPrompt ?? null);
      const report = reportRefOfPrompt(ctx.turnPrompt ?? null);
      if (report !== null && reportAcknowledged(db, ctx.threadId, report)) {
        return json({ notified: false, reason: 'already-acknowledged' });
      }
      const text =
        report === null
          ? str(params, 'message')
          : str(params, 'message').replaceAll(report.attachmentId, '报告');
      const noticeId =
        report !== null
          ? reportNoticeId(ctx.threadId, report)
          : ownerTurn && ctx.toolCallId !== undefined && ctx.toolCallId !== ''
            ? `notice-${effectDedupeKey(ctx.threadId, ctx.turnPrompt ?? '', provenance, ctx.toolCallId, text)}`
            : `notice-${effectDedupeKey(ctx.threadId, ctx.turnPrompt ?? '', provenance, text)}`;
      const notice = {
        id: noticeId,
        threadId: ctx.threadId,
        role: 'system' as const,
        content: JSON.stringify({
          kind: CHIEF_NOTICE_KIND,
          message: text,
          provenance,
          ...(report !== null
            ? { report: { todoId: report.todoId, buildId: report.buildId } }
            : {}),
        } satisfies ChiefNoticeContent),
        createdAt: nowMs(),
      };
      const stored = insertChiefMessageOnce(db, notice);
      if (stored === null) {
        const existing = db.select().from(chiefMessage).where(eq(chiefMessage.id, noticeId)).get();
        if (existing !== undefined) {
          deps.convHub?.publishMessage(ctx.threadId, existing);
          if (!ownerTurn) {
            const notificationId = `${deps.user.id}:${ctx.threadId}`;
            const announced =
              db
                .select({ id: notification.id })
                .from(notification)
                .where(eq(notification.id, notificationId))
                .get() !== undefined;
            if (!announced) {
              notifyChiefMessage(
                { db, hub: deps.hub, user: deps.user },
                {
                  threadId: ctx.threadId,
                  message: text,
                  agent: { name: deps.user.displayName, avatarUrl: deps.user.avatarUrl },
                },
              );
            }
          }
        }
        return json({ notified: true, duplicate: true });
      }
      deps.convHub?.publishMessage(ctx.threadId, stored);
      recordScheduledDelivery(db, ctx.stepId);
      if (ownerTurn) {
        runAfterCommit(deps, 'imNotice', () => imNotice(ctx.threadId, text));
      } else {
        notifyChiefMessage(
          { db, hub: deps.hub, user: deps.user },
          {
            threadId: ctx.threadId,
            message: text,
            agent: { name: deps.user.displayName, avatarUrl: deps.user.avatarUrl },
          },
        );
      }
      return json({ notified: true });
    }
    case 'memory_search': {
      if (deps.dataDir === undefined)
        throw new HttpError(409, 'markdown memory store is unavailable');
      if (ctx.chiefAgentId === null)
        throw new HttpError(409, 'no coordinator routing rule — memory has no store');
      return json(
        executeMemorySearchTool(
          {
            db,
            dataDir: deps.dataDir,
            teamId: ctx.teamId,
            agentId: ctx.chiefAgentId,
            projectId: ctx.turnScopeProjectId ?? null,
          },
          params,
        ),
      );
    }
    case 'memory_write': {
      if (deps.dataDir === undefined)
        throw new HttpError(409, 'markdown memory store is unavailable');
      if (ctx.chiefAgentId === null)
        throw new HttpError(409, 'no coordinator routing rule — memory has no store');
      return json(
        executeMemoryWriteTool(
          {
            db,
            dataDir: deps.dataDir,
            teamId: ctx.teamId,
            agentId: ctx.chiefAgentId,
            projectId: ctx.turnScopeProjectId ?? null,
          },
          { ...params, actor: 'coordinator', protectOwnerRule: false },
        ),
      );
    }
    case 'save_memory':
    case 'update_memory':
    case 'delete_memory':
    case 'memories': {
      if (ctx.chiefAgentId === null)
        throw new HttpError(409, 'no coordinator routing rule — memory has no store');
      const owner = {
        agentId: ctx.chiefAgentId,
        teamId: ctx.teamId,
        projectId: ctx.turnScopeProjectId ?? null,
        source: 'Coordinator',
        sourceBuildId: ctx.conversationId,
        sourceMessageId: ctx.turnMessageIds?.at(-1) ?? null,
      };
      const editId = memoryEditIdOfPrompt(ctx.turnPrompt ?? null);
      if (editId !== null) {
        if (ctx.toolCallId === undefined)
          throw new HttpError(409, 'memory-edit turn requires a tool call id');
        const receipt = executeMemoryEditTool(db, owner, editId, ctx.toolCallId, name, params);
        return json(receipt.output);
      }
      return json(executeMemoryToolForStep(db, owner, ctx.stepId, name, params));
    }
    case 'watch_todos': {
      const todoIds = strArr(params, 'todoIds');
      const reason = optStr(params, 'reason');
      const targets = todoIds.flatMap((todoId) => {
        const record = getTodo(svc, todoId);
        if (!record || record.teamId !== ctx.teamId) return [];
        const owner = teamProjectRow(db, record.projectId, ctx.teamId);
        if (!owner) throw new HttpError(404, `project ${record.projectId}`);
        return [{ record, projectName: owner.name }];
      });
      for (const { record, projectName } of targets) {
        addChiefWatch(deps, {
          teamId: ctx.teamId,
          todo: record,
          projectName,
          threadId: ctx.threadId,
          ...(reason ? { reason } : {}),
        });
      }
      return json({ watched: todoIds });
    }
    case 'unwatch_todos': {
      const todoIds = strArr(params, 'todoIds');
      removeChiefWatches(deps, ctx.teamId, todoIds);
      return json({ unwatched: todoIds });
    }
    case 'message_todo': {
      const todoId = str(params, 'todoId');
      const row = requireTeamTodo(db, todoId, ctx.teamId);
      const text = optStr(params, 'text') ?? optStr(params, 'content');
      if (text === undefined || text.trim() === '') {
        throw new HttpError(400, 'invalid params.text: expected non-empty text');
      }
      const worker =
        row.latestBuildId === null
          ? undefined
          : db
              .select()
              .from(session)
              .where(
                and(
                  eq(session.id, row.latestBuildId),
                  eq(session.teamId, ctx.teamId),
                  eq(session.kind, 'worker'),
                ),
              )
              .get();
      if (worker === undefined) {
        throw new HttpError(410, 'message_todo was removed under D60. Use message_thread.');
      }
      const oar = deps.oarWorkers?.();
      if (oar === undefined) throw new HttpError(503, 'OAR worker dispatch is unavailable.');
      const clientMessageId = optStr(params, 'clientMessageId');
      return json(
        await relayOarWorkerInput(oar, worker.id, {
          text,
          ...(clientMessageId !== undefined ? { clientMessageId } : {}),
        }),
      );
    }
    case 'dispatch_oar_worker': {
      const oar = deps.oarWorkers?.();
      if (oar === undefined) throw new HttpError(503, 'OAR worker dispatch is unavailable.');
      const body = parseWith(oarWorkerDispatchRequestSchema, params, 'params');
      return json(await dispatchOarWorker(oar, { ...body, parentChiefThreadId: ctx.threadId }));
    }
    case 'send_oar_worker_input': {
      const oar = deps.oarWorkers?.();
      if (oar === undefined) throw new HttpError(503, 'OAR worker dispatch is unavailable.');
      const sessionId = str(params, 'sessionId');
      const body = parseWith(oarWorkerInputRequestSchema, params, 'params');
      return json(await relayOarWorkerInput(oar, sessionId, body));
    }

    default:
      throw new HttpError(400, `unknown chief tool: ${name}`);
  }
}

export type TransitionActor = { kind: 'user' | 'agent'; name: string; stopActor: StopActor };

export type TransitionDeps = Pick<
  ChiefToolDeps,
  'db' | 'hub' | 'machineHub' | 'user' | 'vapidKeys' | 'convHub'
>;

export function transitionTodos(
  deps: TransitionDeps,
  teamId: string,
  todoIds: string[],
  to: 'closed' | 'todo' | 'done',
  actor: TransitionActor,
  opts: { supersededBy?: string; silentSettleThreadId?: string } = {},
): { transitioned: string[]; skipped: string[]; reasons?: Record<string, string> } {
  const svc = {
    db: deps.db,
    hub: deps.hub,
    machineHub: deps.machineHub,
    user: deps.user,
    vapidKeys: deps.vapidKeys,
    convHub: deps.convHub,
  };
  if (opts.supersededBy !== undefined) {
    requireTeamTodo(deps.db, opts.supersededBy, teamId);
    if (todoIds.includes(opts.supersededBy)) {
      throw new HttpError(400, 'supersededBy must name a todo that is not being archived');
    }
  }
  const transitioned: string[] = [];
  const skipped: string[] = [];
  const reasons: Record<string, string> = {};
  for (const id of todoIds) {
    const owned = deps.db
      .select()
      .from(todo)
      .where(and(eq(todo.id, id), eq(todo.teamId, teamId)))
      .get();
    if (!owned) {
      skipped.push(id);
      continue;
    }
    if (to === 'done' && actor.kind === 'agent' && isWaitingPhase(owned.phase)) {
      skipped.push(id);
      reasons[id] = '计划批准和报告验收保留用户的决定；不要把等待用户的任务直接标为完成。';
      continue;
    }
    try {
      const record = setTodoPhase(
        svc,
        id,
        to,
        {},
        opts.silentSettleThreadId !== undefined
          ? { silentSettleThreadId: opts.silentSettleThreadId }
          : {},
      );
      if (record && to === 'closed') {
        deps.db
          .update(todo)
          .set({ supersededBy: opts.supersededBy ?? null })
          .where(eq(todo.id, id))
          .run();
      }
      if (record) {
        transitioned.push(id);
        const doneFromInProgress =
          to === 'done' && (IN_PROGRESS_PHASES as readonly string[]).includes(owned.phase);
        if ((to === 'closed' && owned.phase !== 'closed') || doneFromInProgress)
          stopActiveStepsAfterExit(svc, id, {
            actor: actor.stopActor,
            reason: `${to === 'closed' ? 'closed' : 'marked done'} by ${actor.name}`,
          });
        if (to === 'done' && owned.phase !== 'done' && owned.latestBuildId !== null) {
          insertGateAnnouncement(deps, owned.latestBuildId, DONE_ANNOUNCEMENT, actor.name);
        }
      } else skipped.push(id);
    } catch {
      skipped.push(id);
    }
  }
  return Object.keys(reasons).length > 0
    ? { transitioned, skipped, reasons }
    : { transitioned, skipped };
}

function buildDeps(deps: ChiefToolDeps) {
  return {
    db: deps.db,
    hub: deps.hub,
    machineHub: deps.machineHub,
    user: deps.user,
    vapidKeys: deps.vapidKeys,
    convHub: deps.convHub,
    reposDir: deps.reposDir,
    box: deps.box,
    skillsDir: deps.skillsDir,
    mcpConfigPath: deps.mcpConfigPath,
    githubAppTokenSocket: deps.githubAppTokenSocket,
    githubAppIdentity: deps.githubAppIdentity,
    githubFetch: deps.githubFetch,
    githubBaseFetch: deps.githubBaseFetch,
    oauthClient: deps.oauthClient,
    oarWorkers: deps.oarWorkers,
  };
}

export interface WorkerMemoryCtx {
  teamId: string;
  agentId: string;
  sourceName: string | null;
  todoId: string;
  projectId: string | null;
  buildId: string;
  attachmentsDir: string;
  dataDir?: string | undefined;
  teamScoped?: boolean;
  stepId?: string;
}

export async function executeWorkerMemoryTool(
  db: Db,
  ctx: WorkerMemoryCtx,
  name: string,
  params: Params,
): Promise<string> {
  switch (name) {
    case 'memory_search':
      if (ctx.dataDir === undefined)
        throw new HttpError(409, 'markdown memory store is unavailable');
      return json(
        executeMemorySearchTool(
          {
            db,
            dataDir: ctx.dataDir,
            teamId: ctx.teamId,
            agentId: ctx.agentId,
            projectId: ctx.projectId,
          },
          params,
        ),
      );
    case 'memory_write':
      if (ctx.dataDir === undefined)
        throw new HttpError(409, 'markdown memory store is unavailable');
      return json(
        executeMemoryWriteTool(
          {
            db,
            dataDir: ctx.dataDir,
            teamId: ctx.teamId,
            agentId: ctx.agentId,
            projectId: ctx.projectId,
          },
          { ...params, actor: 'worker', protectOwnerRule: false },
        ),
      );
    case 'save_memory':
    case 'update_memory':
    case 'delete_memory':
    case 'memories':
      return json(
        executeMemoryToolForStep(
          db,
          {
            agentId: ctx.agentId,
            teamId: ctx.teamId,
            projectId: ctx.projectId,
            teamScoped: ctx.teamScoped,
            workerScope: true,
            source: ctx.sourceName,
            sourceTodoId: ctx.todoId,
            sourceBuildId: ctx.buildId,
          },
          ctx.stepId,
          name,
          params,
        ),
      );
    case 'attachment': {
      const attachmentId = resolveToolAttachmentId(db, ctx.teamId, str(params, 'attachmentId'));
      if (!todoAuthorizesAttachment(db, ctx.todoId, attachmentId)) {
        throw new HttpError(404, `attachment ${attachmentId}`);
      }
      return json(
        readAttachmentMeta({ db, attachmentsDir: ctx.attachmentsDir }, ctx.teamId, attachmentId),
      );
    }
    default:
      throw new HttpError(400, `tool ${name} is not relayed for worker steps`);
  }
}
