import type { ComputerRelayResult } from '@cairn/shared';
import {
  AGENT_SKILL_CREATE_WORD,
  AGENT_SKILL_UPDATE_WORD,
  AGENT_TOOL_SKILL_CREATE,
  AGENT_TOOL_SKILL_UPDATE,
  agentSkillNotPermitted,
  CONNECTOR_TOOL_PREFIX,
  createSkillBodySchema,
  derivePlaceholderTitle,
  isComputerBrowserTool,
  isCoordinatorWorkspaceTool,
  isOwnComputerTool,
  OWN_COMPUTER_TOOL_NAMES,
  READ_RESULT_TOOL,
  REQUEST_SECRET_TOOL,
  updateSkillToolParamsSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { build, chief, chiefThread, machine, todo } from '../db/schema.js';
import { HttpError, parseWith } from '../lib/errors.js';
import { attachWorkerFile } from './agent-attachments.js';
import { executeAutomationsTool } from './automations-tool.js';
import { NotFoundError } from './builds.js';
import { executeChiefTool, executeWorkerMemoryTool } from './chief-tools.js';
import { steeredMessageScopes } from './chief-turns.js';
import { executeConnectorToolCall } from './connector-broker.js';
import {
  capturePreCallWorld,
  captureToolResult,
  existingTurnCapture,
  isCaptureTool,
} from './coordinator-turn-capture.js';
import { projectOfTodo } from './git.js';
import { resolveProjectGithubLabelIds } from './github-labels.js';
import { isChiefConversation, type MachineDeps, ownedStepRow, type StepRow } from './machines.js';
import { mcpConnectorDepsOf } from './mcp-servers.js';
import { stepScopeProjectId } from './picked-project.js';
import {
  createRelayToolRegistry,
  type RelayToolInvocation,
  type RelayToolNamespace,
} from './relay-tool-registry.js';
import { refuseRestrictedTurnTool, turnForcesOutboundApproval } from './report-turn.js';
import {
  coordinatorMemoryOwner,
  memoryOpsAreTeamScoped,
  memoryOwnerOf,
  profileForStep,
  type RouteProfile,
} from './routing-rules.js';
import { holdSecretRequest } from './secret-requests.js';
import { createLocalSkill, updateLocalSkill } from './skills.js';
import { stepNamesTask } from './task-naming.js';
import { updateAutonomousTodo } from './todos.js';
import { readToolResult } from './tool-result-preview.js';
import { recordThreadReportLine, recordWorkerHandBack } from './worker-questions.js';

export function isCoordinatorComputerTool(name: string): boolean {
  return (
    isComputerBrowserTool(name) ||
    isOwnComputerTool(name) ||
    isCoordinatorWorkspaceTool(name) ||
    name === 'attach_file' ||
    name === 'request_takeover' ||
    name === 'computer_observe' ||
    name === 'computer_act' ||
    name === 'desktop_snapshot' ||
    name === 'desktop_act'
  );
}

export async function relayComputerTool(
  deps: MachineDeps,
  machineId: string | null,
  stepId: string,
  name: string,
  params: Record<string, unknown>,
  _toolCallId?: string,
  _signal?: AbortSignal,
  _detachSignal?: AbortSignal,
): Promise<ComputerRelayResult> {
  const row = ownedStepRow(deps, machineId, stepId);
  refuseRestrictedTurnTool(deps.db, row.prompt, name, params, row.ownerMessageIds ?? []);
  if (row.kind !== 'chief') {
    throw new HttpError(400, 'computer tools require a chief step');
  }
  if (!isChiefConversation(row.buildId)) {
    throw new HttpError(400, `step ${stepId} is not a chief step`);
  }
  if (row.status !== 'claimed') {
    throw new HttpError(409, 'Coordinator tools require a currently claimed turn');
  }
  throw new HttpError(
    410,
    'full-desktop computer forwarding has been retired; use agent-browser tools instead',
  );
}

interface RelayToolContext {
  readonly deps: MachineDeps;
  readonly machineId: string | null;
  readonly stepId: string;
  readonly row: StepRow;
  readonly toolCallId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly runnerTokenHash?: string | null | undefined;
}

interface ChiefRelayTurn {
  readonly threadRow: typeof chiefThread.$inferSelect;
  readonly chiefRow: typeof chief.$inferSelect;
  readonly assertTurnClaim: () => void;
}

interface WorkerRelayTarget {
  readonly todoRow: typeof todo.$inferSelect;
}

function assertRestrictedToolAllowed(call: RelayToolInvocation<RelayToolContext>): void {
  const { deps, row } = call.context;
  refuseRestrictedTurnTool(deps.db, row.prompt, call.name, call.args, row.ownerMessageIds ?? []);
}

function resolveChiefRelayTurn(call: RelayToolInvocation<RelayToolContext>): ChiefRelayTurn {
  assertRestrictedToolAllowed(call);
  const { deps, machineId, stepId, row, runnerTokenHash } = call.context;
  if (!isChiefConversation(row.buildId)) {
    throw new HttpError(400, `step ${stepId} is not a chief step`);
  }
  if (row.status !== 'claimed') {
    throw new HttpError(409, 'Coordinator tools require a currently claimed turn');
  }
  const threadId = row.buildId;
  const threadRow = deps.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (!threadRow) throw new NotFoundError(`chief thread ${threadId}`);
  const chiefRow = deps.db.select().from(chief).where(eq(chief.id, threadRow.chiefId)).get();
  if (!chiefRow) throw new NotFoundError(`chief ${threadRow.chiefId}`);
  const assertTurnClaim = () => {
    if (machineId !== null) {
      const runner = deps.db
        .select({ tokenHash: machine.tokenHash, retiredAt: machine.retiredAt })
        .from(machine)
        .where(eq(machine.id, machineId))
        .get();
      if (
        runnerTokenHash == null ||
        runner?.tokenHash !== runnerTokenHash ||
        runner.retiredAt !== null
      ) {
        throw new HttpError(401, 'unauthorized');
      }
    }
    const current = ownedStepRow(deps, machineId, stepId);
    if (current.status !== 'claimed' || current.claimedAt !== row.claimedAt) {
      throw new HttpError(409, 'Coordinator tools require a currently claimed turn');
    }
  };
  return { threadRow, chiefRow, assertTurnClaim };
}

function resolveWorkerRelayTarget(call: RelayToolInvocation<RelayToolContext>): WorkerRelayTarget {
  assertRestrictedToolAllowed(call);
  const { deps, row } = call.context;
  const buildRow = deps.db.select().from(build).where(eq(build.id, row.buildId)).get();
  if (!buildRow) throw new NotFoundError(`build ${row.buildId}`);
  const todoRow = deps.db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
  if (!todoRow) throw new NotFoundError(`todo ${buildRow.todoId}`);
  return { todoRow };
}

function requireClaimedWorkerTarget(
  call: RelayToolInvocation<RelayToolContext>,
): WorkerRelayTarget {
  const target = resolveWorkerRelayTarget(call);
  if (call.context.row.status !== 'claimed') {
    throw new HttpError(409, 'worker tools require a currently claimed step');
  }
  return target;
}

const RELAY_TOOL_NAMESPACES: readonly RelayToolNamespace<RelayToolContext>[] = [
  {
    id: 'computer',
    matches: (name, stepKind) =>
      (isCoordinatorComputerTool(name) && (name !== 'attach_file' || stepKind === 'chief')) ||
      name.startsWith('user_computer_'),
    async execute(call) {
      const { deps, machineId, stepId, toolCallId, signal } = call.context;
      if (isCoordinatorComputerTool(call.name)) {
        return (
          await relayComputerTool(deps, machineId, stepId, call.name, call.args, toolCallId, signal)
        ).text;
      }
      assertRestrictedToolAllowed(call);
      throw new HttpError(
        400,
        `unknown own-Mac tool ${call.name}; the own-Mac tools are ${OWN_COMPUTER_TOOL_NAMES.join(', ')}`,
      );
    },
  },
  {
    id: 'thread-schedule',
    matches: (name, stepKind) => stepKind !== 'chief' && name === 'automations',
    async execute(call) {
      assertRestrictedToolAllowed(call);
      if (call.name !== 'automations') {
        throw new HttpError(400, `unknown automation tool ${call.name}`);
      }
      const { deps, row } = call.context;
      const { todoRow } = requireClaimedWorkerTarget(call);
      return JSON.stringify(
        executeAutomationsTool(deps as never, call.args, {
          teamId: todoRow.teamId,
          createdBy: `worker:${row.id}`,
          currentTodoId: todoRow.id,
          workerOnly: true,
        }),
      );
    },
  },
  {
    id: 'connector',
    matches: (name, stepKind) => stepKind === 'chief' && name.startsWith(CONNECTOR_TOOL_PREFIX),
    async execute(call) {
      const { deps, row, signal } = call.context;
      const { threadRow, assertTurnClaim } = resolveChiefRelayTurn(call);
      return executeConnectorToolCall(
        {
          db: deps.db,
          mcp: mcpConnectorDepsOf(deps),
          hub: deps.hub,
          user: deps.user,
          vapidKeys: deps.vapidKeys,
          reposDir: deps.reposDir,
          ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
        },
        {
          teamId: threadRow.teamId,
          threadId: row.buildId,
          scopeProjectId: stepScopeProjectId(row),
          mcpGrant: row.mcpGrant,
          assertTurnClaim,
          ...(turnForcesOutboundApproval(deps.db, row.prompt) ? { untrustedTurn: true } : {}),
        },
        call.name,
        call.args,
        signal,
      );
    },
  },
  {
    id: 'read-result',
    matches: (name, stepKind) => stepKind === 'chief' && name === READ_RESULT_TOOL,
    async execute(call) {
      resolveChiefRelayTurn(call);
      return readToolResult(call.context.deps.db, call.context.row.buildId, call.args);
    },
  },
  {
    id: 'secret-request',
    matches: (name, stepKind) => stepKind === 'chief' && name === REQUEST_SECRET_TOOL,
    async execute(call) {
      const { deps, stepId, signal } = call.context;
      const { threadRow } = resolveChiefRelayTurn(call);
      return holdSecretRequest(
        deps.db,
        { teamId: threadRow.teamId, stepId, params: call.args },
        signal !== undefined ? { signal } : {},
      );
    },
  },
  {
    id: 'chief',
    matches: (_name, stepKind) => stepKind === 'chief',
    async execute(call) {
      const { deps, stepId, row, toolCallId } = call.context;
      const { threadRow, chiefRow, assertTurnClaim } = resolveChiefRelayTurn(call);
      const threadId = row.buildId;
      const tool = isCaptureTool(call.name) ? call.name : undefined;
      const captured = tool !== undefined ? existingTurnCapture(stepId) : undefined;
      if (captured !== undefined && tool !== undefined) {
        capturePreCallWorld(deps.db, stepId, threadRow.teamId, tool, toolCallId, call.args);
      }
      let result: string;
      try {
        result = await executeChiefTool(
          {
            db: deps.db,
            hub: deps.hub,
            machineHub: deps.machineHub,
            box: deps.box,
            githubAppTokenSocket: deps.githubAppTokenSocket,
            githubAppIdentity: deps.githubAppIdentity,
            user: deps.user,
            vapidKeys: deps.vapidKeys,
            reposDir: deps.reposDir,
            workspacesDir: deps.workspacesDir,
            attachmentsDir: deps.attachmentsDir,
            skillsDir: deps.skillsDir,
            dataDir: deps.dataDir,
            ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
            ...(deps.mcpConfigPath !== undefined ? { mcpConfigPath: deps.mcpConfigPath } : {}),
            ...(deps.githubFetch !== undefined ? { githubFetch: deps.githubFetch } : {}),
            ...(deps.githubBaseFetch !== undefined
              ? { githubBaseFetch: deps.githubBaseFetch }
              : {}),
            ...(deps.oauthClient !== undefined ? { oauthClient: deps.oauthClient } : {}),
            ...(deps.githubApp !== undefined ? { githubApp: deps.githubApp } : {}),
            oarWorkers: deps.oarWorkers,
          },
          {
            teamId: threadRow.teamId,
            userId: threadRow.userId,
            chiefId: chiefRow.id,
            threadId,
            chiefAgentId: coordinatorMemoryOwner(deps.db, threadRow.teamId) ?? null,
            conversationId: threadId,
            ...(toolCallId !== undefined ? { toolCallId } : {}),
            stepId,
            turnPrompt: row.prompt,
            turnMessageIds: row.ownerMessageIds ?? [],
            turnScopeProjectId: stepScopeProjectId(row),
            turnScopeMixed: steeredFromAnotherScope(deps, row),
            assertTurnClaim,
          },
          call.name,
          call.args,
        );
      } catch (error) {
        deps.assertClaim?.();
        if (captured !== undefined && tool !== undefined) {
          captureToolResult(stepId, tool, {
            toolError: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }
      deps.assertClaim?.();
      if (captured !== undefined && tool !== undefined) captureToolResult(stepId, tool, result);
      return result;
    },
  },
  {
    id: 'worker-session',
    matches: (name, stepKind) =>
      stepKind === 'session' && (name === 'thread_report' || name === 'hand_back'),
    async execute(call) {
      const { deps, row } = call.context;
      const { todoRow } = resolveWorkerRelayTarget(call);
      if (row.status !== 'claimed') {
        throw new HttpError(409, `${call.name} requires a currently claimed step`);
      }
      if (todoRow.phase === 'closed') {
        throw new HttpError(409, `${call.name}: this task is closed`);
      }
      if (call.name === 'hand_back') {
        return recordWorkerHandBack(deps, row, todoRow, call.args);
      }
      return recordThreadReportLine(deps, row, call.args.line);
    },
  },
  {
    id: 'worker-attachment',
    matches: (name, stepKind) => stepKind !== 'chief' && name === 'attach_file',
    async execute(call) {
      const { deps, row } = call.context;
      const { todoRow } = requireClaimedWorkerTarget(call);
      return attachWorkerFile(deps, row, todoRow, call.args);
    },
  },
  {
    id: 'worker-task-meta',
    matches: (name, stepKind) => stepKind !== 'chief' && name === 'set_task_meta',
    async execute(call) {
      const { deps, row } = call.context;
      const { todoRow } = requireClaimedWorkerTarget(call);
      if (!stepNamesTask(deps.db, row)) {
        throw new HttpError(409, 'set_task_meta is reserved for the first implementation step');
      }
      return setTaskMeta(deps, todoRow, call.args);
    },
  },
  {
    id: 'worker-skills',
    matches: (name, stepKind) =>
      stepKind !== 'chief' && (name === 'create_skill' || name === 'update_skill'),
    async execute(call) {
      const { deps, row } = call.context;
      const { todoRow } = requireClaimedWorkerTarget(call);
      const profile = profileForStep(deps.db, todoRow, row.kind);
      if (!profile) throw new HttpError(409, 'step has no routing rule — skill write has no actor');
      return executeWorkerSkillTool(
        deps,
        todoRow,
        profile,
        call.name as 'create_skill' | 'update_skill',
        call.args,
      );
    },
  },
  {
    id: 'worker-memory',
    matches: (_name, stepKind) => stepKind !== 'chief',
    async execute(call) {
      const { deps, row } = call.context;
      const { todoRow } = requireClaimedWorkerTarget(call);
      const profile = profileForStep(deps.db, todoRow, row.kind);
      if (!profile) throw new HttpError(409, 'step has no routing rule — memory has no store');
      return executeWorkerMemoryTool(
        deps.db,
        {
          teamId: todoRow.teamId,
          agentId: memoryOwnerOf(deps.db, todoRow.teamId, row.kind),
          sourceName: profile.displayName,
          teamScoped: memoryOpsAreTeamScoped(row.kind),
          todoId: todoRow.id,
          projectId: projectOfTodo(deps.db, todoRow)?.id ?? null,
          buildId: row.buildId,
          stepId: row.id,
          attachmentsDir: deps.attachmentsDir,
          dataDir: deps.dataDir,
        },
        call.name,
        call.args,
      );
    },
  },
];

export const relayToolRegistry = createRelayToolRegistry(RELAY_TOOL_NAMESPACES);

export function steeredFromAnotherScope(deps: MachineDeps, row: StepRow): boolean {
  const scope = stepScopeProjectId(row);
  return steeredMessageScopes(deps.db, row).some((projectId) => projectId !== scope);
}

async function executeWorkerSkillTool(
  deps: MachineDeps,
  todoRow: typeof todo.$inferSelect,
  agentRow: RouteProfile,
  name: 'create_skill' | 'update_skill',
  params: Record<string, unknown>,
): Promise<string> {
  const agentId = agentRow.id;
  const want = name === 'create_skill' ? AGENT_TOOL_SKILL_CREATE : AGENT_TOOL_SKILL_UPDATE;
  if (!agentRow.tools.includes(want)) {
    throw new HttpError(
      403,
      agentSkillNotPermitted(
        agentRow.displayName,
        want,
        name === 'create_skill' ? AGENT_SKILL_CREATE_WORD : AGENT_SKILL_UPDATE_WORD,
      ),
    );
  }
  const opts = {
    db: deps.db,
    skillsDir: deps.skillsDir,
    teamId: todoRow.teamId,
    actor: { type: 'agent' as const, id: agentId },
  };
  if (name === 'create_skill') {
    const body = parseWith(createSkillBodySchema, params, 'params');
    return JSON.stringify(createLocalSkill(opts, body));
  }
  const body = parseWith(updateSkillToolParamsSchema, params, 'params');
  return JSON.stringify(updateLocalSkill(opts, body.skillId, body));
}

async function setTaskMeta(
  deps: MachineDeps,
  todoRow: typeof todo.$inferSelect,
  params: Record<string, unknown>,
): Promise<string> {
  const projectRow = projectOfTodo(deps.db, todoRow);
  if (!projectRow) throw new HttpError(404, `project ${todoRow.projectId}`);
  if (projectRow.repoKind === 'github') return setTaskMetaGithubForm(deps, todoRow, params);
  parseWith(
    z
      .object({
        tag: z.never().optional(),
        tags: z.never().optional(),
      })
      .passthrough(),
    params,
    'params',
  );
  const title = todoRow.request !== null ? undefined : normalizedMetaTitle(params.title);
  const record = updateAutonomousTodo(
    {
      db: deps.db,
      hub: deps.hub,
      machineHub: deps.machineHub,
      user: deps.user,
      vapidKeys: deps.vapidKeys,
    },
    todoRow.id,
    {
      ...(title !== undefined ? { title } : {}),
    },
  );
  if (!record) throw new NotFoundError(`todo ${todoRow.id}`);
  return JSON.stringify({ todoId: record.id, title: record.title });
}

function normalizedMetaTitle(raw: unknown): string {
  const title = typeof raw === 'string' ? derivePlaceholderTitle(raw) : '';
  if (title === '') throw new HttpError(400, 'invalid params.title: expected non-empty string');
  return title;
}

function setTaskMetaGithubForm(
  deps: MachineDeps,
  todoRow: typeof todo.$inferSelect,
  params: Record<string, unknown>,
): string {
  let title: string | undefined;
  if (params.title !== undefined) {
    if (todoRow.sourceKind === 'github-issue' || todoRow.request !== null) {
      throw new HttpError(
        400,
        'invalid params.title: title is final (issue-sourced or owner words)',
      );
    }
    title = normalizedMetaTitle(params.title);
  }
  let githubLabelIds: string[] | undefined;
  const rawTags = params.tags !== undefined ? params.tags : params.tag;
  if (rawTags !== undefined) {
    const names = typeof rawTags === 'string' ? [rawTags] : rawTags;
    if (!Array.isArray(names) || names.some((n) => typeof n !== 'string' || n === '')) {
      throw new HttpError(400, 'invalid params.tags: expected an array of tag names');
    }
    const resolved = resolveProjectGithubLabelIds(deps.db, todoRow.projectId, names);
    for (const name of names) {
      if (!resolved.has(name)) {
        throw new HttpError(400, `tag ${name} not in project tag set`);
      }
    }
    githubLabelIds = [...new Set(names.map((n) => resolved.get(n)))].filter(
      (id): id is string => id !== undefined,
    );
  }
  if (title === undefined && githubLabelIds === undefined) {
    throw new HttpError(400, 'invalid params: expected at least one of title / tags');
  }
  const todoDeps = {
    db: deps.db,
    hub: deps.hub,
    machineHub: deps.machineHub,
    user: deps.user,
    vapidKeys: deps.vapidKeys,
    box: deps.box,
    githubAppTokenSocket: deps.githubAppTokenSocket,
    githubAppIdentity: deps.githubAppIdentity,
    ...(deps.githubFetch !== undefined ? { githubFetch: deps.githubFetch } : {}),
  };
  const record = updateAutonomousTodo(todoDeps, todoRow.id, {
    ...(title !== undefined ? { title } : {}),
    ...(githubLabelIds !== undefined ? { githubLabelIds } : {}),
  });
  if (!record) throw new NotFoundError(`todo ${todoRow.id}`);
  return JSON.stringify({
    todoId: record.id,
    title: record.title,
    githubLabelIds: record.githubLabelIds,
  });
}
