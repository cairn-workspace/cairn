import {
  CAIRN_BUILTIN_SKILL_RESOURCES,
  type HostResourceDefinition,
  type HostToolDefinition,
} from '@cairn/oar-runtime';
import {
  askUserQuestionSchema,
  isChiefConversationId,
  latestGitReceipt,
  SECRET_REQUEST_POSTED,
  SLICE1_ACTIONS,
  TOOL_NAMES,
  type UserRecord,
  WORKSPACE_MARKERS,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { session, todo } from '../../db/schema.js';
import { HttpError, notFound, parseWith } from '../../lib/errors.js';
import { newRecordId } from '../../lib/ids.js';
import { proposalCardId } from '../actions/action-proposals.js';
import { executeAction } from '../actions/action-registry.js';
import { listSkillFiles, readSkillFile, scanLocalSkills } from '../integrations/skills.js';
import { listMachinesHealth } from '../machines/machine-health.js';
import { readMemoryDocument } from '../memory/memory-files.js';
import { executeMemorySearchTool, executeMemoryWriteTool } from '../memory/memory-tools-vnext.js';
import { oarQuestionAnswerText } from '../oar/oar-control-plane-hooks.js';
import type { OarWorkerDispatchDeps } from '../oar/oar-worker-dispatch.js';
import { assertProjectWritable } from '../projects/project-writable.js';
import { listLiveModelCatalog } from '../providers/top-models.js';
import { executeAutomationsTool } from '../schedules/automations-tool.js';
import { TeamStreamHub } from '../system/events.js';
import { stopActiveStepsForArchive } from '../tasks/build-stop.js';
import { mergeCardOf } from '../tasks/merge-confirm.js';
import { setTodoArchived, setTodoPhase } from '../tasks/todos.js';
import { searchCairnDocs } from './cairn-docs-search.js';
import { searchCoordinatorHistory } from './coordinator-history-search.js';
import { ASK_PARKED_REASON } from './coordinator-question-store.js';
import {
  ASK_PARK_MS,
  announceQuestion,
  createOrGetQuestion,
  holdForQuestion,
} from './coordinator-questions.js';
import {
  linkedTaskRefForSession,
  listCoordinatorTasks,
  resolveTaskSessionId,
  TASK_LIST_SECTIONS,
  undispatchedTaskView,
} from './coordinator-task-list.js';
import { describeInspectStatus } from './coordinator-tool-summary.js';
import type { MachineWakePort } from './coordinator-turns.js';
import { invokeCoordinatorUpdateProject } from './coordinator-update-project.js';
import {
  type AutomationsHandler,
  type AutomationsInput,
  bool,
  type CoordinatorMcpDeps,
  type MemorySearchHandler,
  type MemorySearchInput,
  type MemoryWriteHandler,
  type MemoryWriteInput,
  normalizeTodoRefs,
  num,
  resolveCoordinatorMachineName,
  resolveCoordinatorUser,
  resolveTeamTodoRow,
  sessionOrTodo,
  str,
} from './oar-coordinator-mcp-validation.js';
import { postSecretCard } from './secret-cards.js';
import { safeTaskLink } from './service.js';
import { findThread, readThread } from './thread-search-index.js';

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
    const relPath = input.path ?? WORKSPACE_MARKERS.memoryIndex;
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
      if (relPath === WORKSPACE_MARKERS.memoryIndex) {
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

const COORDINATOR_ACTION_COPY: Record<string, string> = {
  archive_project: 'Archive a project. It stays readable and can be unarchived.',
  unarchive_project: 'Unarchive a project so it can be changed again.',
  delete_project:
    'Ask the owner to approve deleting a project. This call deletes nothing: the server parks an approval card and deletes only when the owner approves it there, and the delete cannot be undone. Tell the owner you are waiting for that approval and end the turn.',
  delete_tasks:
    'Ask the owner to approve deleting todos permanently. This call deletes nothing: the server parks an approval card and deletes only when the owner approves it there. Tell the owner you are waiting for that approval and end the turn.',
};

function coordinatorActionInputSchema(name: string): HostToolDefinition['inputSchema'] {
  if (name === 'delete_tasks') {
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

export function coordinatorActionTools(deps: CoordinatorMcpDeps): HostToolDefinition[] {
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

export function searchHistoryTool(deps: CoordinatorMcpDeps): HostToolDefinition {
  return {
    name: TOOL_NAMES.searchHistory,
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

export function findThreadTool(deps: CoordinatorMcpDeps): HostToolDefinition {
  return { name: TOOL_NAMES.findThread, alwaysLoad: true, description: 'Search historical chief and worker threads by keywords, touched file, projectId, or scope.', inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Keywords (EN/CJK).' }, file: { type: 'string', description: 'File path or basename.' }, projectId: { type: 'string', description: 'Project id filter.' }, scope: { type: 'string', description: 'all (default), chief, or worker.' }, limit: { type: 'number', description: 'Max results (1-25, default 10).' } } }, invoke: async (args) => findThread(deps.db, { teamId: deps.teamId, scopedProjectId: deps.projectId ?? null, ...(str(args, 'query') !== undefined ? { query: str(args, 'query') } : {}), ...(str(args, 'file') !== undefined ? { file: str(args, 'file') } : {}), ...(str(args, 'projectId') !== undefined ? { projectId: str(args, 'projectId') } : {}), ...(str(args, 'scope') === 'chief' || str(args, 'scope') === 'worker' || str(args, 'scope') === 'all' ? { scope: str(args, 'scope') as 'all' | 'chief' | 'worker' } : {}), ...(num(args, 'limit') !== undefined ? { limit: num(args, 'limit') } : {}), streamsDir: deps.store.streamsDir() }) };
}

export function readThreadTool(deps: CoordinatorMcpDeps): HostToolDefinition {
  return { name: TOOL_NAMES.readThread, alwaysLoad: true, description: 'Read paginated messages from a historical chief or worker thread by threadId.', inputSchema: { type: 'object', properties: { threadId: { type: 'string', description: 'Thread id.' }, offset: { type: 'number', description: '0-based offset (default 0).' }, limit: { type: 'number', description: 'Page size (1-50, default 20).' } }, required: ['threadId'] }, invoke: async (args) => readThread(deps.db, { teamId: deps.teamId, scopedProjectId: deps.projectId ?? null, threadId: str(args, 'threadId') ?? '', ...(num(args, 'offset') !== undefined ? { offset: num(args, 'offset') } : {}), ...(num(args, 'limit') !== undefined ? { limit: num(args, 'limit') } : {}), streamsDir: deps.store.streamsDir() }) };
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

export interface CoordinatorQueryRuntime {
  readonly dispatchDeps: OarWorkerDispatchDeps;
  readonly memorySearch: MemorySearchHandler;
  readonly memoryWrite: MemoryWriteHandler;
  readonly automations: AutomationsHandler;
  machineNameOf(id: string | null | undefined): string | null;
}
export function createCoordinatorQueryRuntime(
  deps: CoordinatorMcpDeps,
  dispatchDeps: OarWorkerDispatchDeps,
): CoordinatorQueryRuntime {
  return {
    dispatchDeps,
    memorySearch: deps.memorySearch ?? defaultMemorySearch(deps),
    memoryWrite: deps.memoryWrite ?? defaultMemoryWrite(deps),
    automations: deps.automations ?? defaultAutomations(deps),
    machineNameOf: (id) => resolveCoordinatorMachineName(deps, id),
  };
}
export async function handleInspectTask(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorQueryRuntime,
  args: Record<string, unknown>,
) {
  const { machineNameOf } = runtime;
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
}
export async function handleListTasks(deps: CoordinatorMcpDeps, args: Record<string, unknown>) {
  const rawStatus = args.status;
  const status =
    rawStatus === undefined
      ? undefined
      : (Array.isArray(rawStatus) ? rawStatus : [rawStatus]).filter(
          (value): value is (typeof TASK_LIST_SECTIONS)[number] =>
            typeof value === 'string' && (TASK_LIST_SECTIONS as readonly string[]).includes(value),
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
}
export async function handleArchiveTodos(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorQueryRuntime,
  args: Record<string, unknown>,
) {
  const { dispatchDeps } = runtime;
  const uniqueIds = normalizeTodoRefs(args, 'archive_tasks');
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
      deps.db.update(todo).set({ supersededBy: replacement.id }).where(eq(todo.id, row.id)).run();
    }
    const finalTitle = updated?.title ?? row.title;
    archived.push({
      id: row.id,
      title: finalTitle,
      link: safeTaskLink({ ...row, title: finalTitle }),
    });
  }
  return { ok: true, archived, missing };
}
export async function handleUnarchiveTodos(
  deps: CoordinatorMcpDeps,
  args: Record<string, unknown>,
) {
  const uniqueIds = normalizeTodoRefs(args, 'unarchive_tasks');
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
}
export async function handleListModels(deps: CoordinatorMcpDeps, args: Record<string, unknown>) {
  const providerFilter = str(args, 'provider');
  const machineFilter = str(args, 'machineId');
  const runnableOnly = bool(args, 'runnableOnly');
  return listLiveModelCatalog(deps.db, deps.teamId, {
    ...(providerFilter !== undefined ? { provider: providerFilter } : {}),
    ...(machineFilter !== undefined ? { machineId: machineFilter } : {}),
    ...(runnableOnly !== undefined ? { runnableOnly } : {}),
  });
}
export async function handleMemorySearch(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorQueryRuntime,
  args: Record<string, unknown>,
) {
  const { memorySearch } = runtime;
  const rawAction = str(args, 'action');
  const action: MemorySearchInput['action'] =
    rawAction === 'read' || rawAction === 'list' || rawAction === 'versions' ? rawAction : 'search';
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
}
export async function handleMemoryWrite(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorQueryRuntime,
  args: Record<string, unknown>,
) {
  const { memoryWrite } = runtime;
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
}
export async function handleAutomations(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorQueryRuntime,
  args: Record<string, unknown>,
) {
  const { automations } = runtime;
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
}
export async function handleAskUser(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorQueryRuntime,
  args: Record<string, unknown>,
) {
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
  const mergeSessionId = str(args, 'mergeSessionId');
  const [asked] = questions;
  if (mergeSessionId !== undefined && (asked === undefined || questions.length !== 1)) {
    throw new HttpError(400, 'a merge confirmation asks exactly one question');
  }
  const card =
    mergeSessionId === undefined || asked === undefined
      ? { questions }
      : mergeCardOf(runtime.dispatchDeps, {
          sessionId: mergeSessionId,
          question: asked.question,
          locale: resolveCoordinatorUser(deps).locale ?? 'zh',
        });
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
    ...card,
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
    ...(held.merge?.shipId !== undefined
      ? {
          merge: 'started',
          note: 'The owner confirmed and Cairn has already started this merge. End your turn; you are woken when it finishes.',
        }
      : {}),
  };
}

export function handleRequestSecret(deps: CoordinatorMcpDeps, args: Record<string, unknown>) {
  const { threadId } = deps;
  if (!threadId || !isChiefConversationId(threadId)) {
    throw new HttpError(400, 'request_secret requires a Coordinator thread');
  }
  const ownerIds = [...(deps.turnOwnerMessageIds?.() ?? [])];
  const turnId = deps.turnId?.() ?? null;
  const turnProjectId = deps.turnProjectId?.();
  const card = postSecretCard(
    {
      db: deps.db,
      ...(deps.hub !== undefined ? { hub: deps.hub } : {}),
      ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
      ...(deps.user !== undefined ? { user: deps.user } : {}),
      ...(deps.vapidKeys !== undefined ? { vapidKeys: deps.vapidKeys } : {}),
    },
    {
      teamId: deps.teamId,
      threadId,
      projectId: turnProjectId !== undefined ? turnProjectId : (deps.projectId ?? null),
      askedFor: ownerIds.length > 0 ? ownerIds : turnId !== null ? [turnId] : [],
      params: args,
    },
  );
  return { requestId: card.requestId, status: card.status, note: SECRET_REQUEST_POSTED };
}

export async function handleListMachines(deps: CoordinatorMcpDeps, args: Record<string, unknown>) {
  const onlineOnly = bool(args, 'onlineOnly');
  const tag = str(args, 'tag');
  return listMachinesHealth(deps.db, deps.teamId, {
    machineHub: deps.machineHub,
    ...(onlineOnly !== undefined ? { onlineOnly } : {}),
    ...(tag !== undefined ? { tag } : {}),
  });
}

export async function handleUpdateProject(deps: CoordinatorMcpDeps, args: Record<string, unknown>) {
  return invokeCoordinatorUpdateProject(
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
  );
}

export function cairnDocsSearchTool(): HostToolDefinition {
  return {
    name: TOOL_NAMES.cairnDocsSearch,
    alwaysLoad: false,
    description:
      'Search Cairn documentation (docs/, site/src/content/docs/, and site/public/llms.txt) for installation, configuration, mobile setup, and architecture details. Returns ranked sections with file paths and public https://cairne.org/ URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords or question in English or Chinese.',
        },
        lang: {
          type: 'string',
          enum: ['en', 'zh'],
          description: 'Optional preferred language (en or zh).',
        },
        limit: {
          type: 'number',
          description: 'Maximum results to return, 1 to 20. Default 5.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    invoke: async (args) =>
      searchCairnDocs({
        query: str(args, 'query') ?? '',
        ...(str(args, 'lang') !== undefined ? { lang: str(args, 'lang') } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      }),
  };
}
