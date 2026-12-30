import {
  PLACEHOLDER_TITLE_FALLBACK,
  type RouteOverride,
  type TaskDecision,
  type TodoMode,
  type TodoRecord,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { chiefThread, todo } from '../../db/schema.js';
import { notFound } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { TeamStreamHub } from '../../system/events.js';
import type { DispatchOrigin } from '../oar/dispatch-request-lineage.js';
import { getTodo } from '../tasks/todo-read.js';
import { writeTodoPhase } from '../tasks/todo-writers.js';
import { archiveSupersededTodo, createAutonomousTodo } from '../tasks/todos.js';
import {
  type CoordinatorMcpDeps,
  findTeamProjectByIdOrName,
  resolveCoordinatorUser,
  resolveDispatchTodoOrigin,
} from './oar-coordinator-mcp-validation.js';
import { addChiefWatch, safeTaskLink } from './service.js';
import { distillConciseTaskTitle } from './task-title.js';

function normalizeRetryTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function supersedePriorFailedTodos(
  deps: Pick<CoordinatorMcpDeps, 'db' | 'teamId' | 'hub' | 'user'> &
    Partial<Pick<CoordinatorMcpDeps, 'convHub'>>,
  args: {
    readonly newTodoId: string;
    readonly projectId: string | null;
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
        args.projectId === null ? isNull(todo.projectId) : eq(todo.projectId, args.projectId),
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
    const archived = archiveSupersededTodo(
      {
        db: deps.db,
        user: resolvedUser,
        ...(deps.hub !== undefined ? { hub: deps.hub } : {}),
        ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
      },
      prior.id,
      args.newTodoId,
    );
    if (archived !== null) supersededIds.push(prior.id);
  }
  return supersededIds;
}

export function linkWorkerTodoAndWatch(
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
    readonly blockedBy?: readonly string[] | undefined;
    readonly routeOverrideUpdate?: RouteOverride | undefined;
    readonly inheritedDecisions?: readonly TaskDecision[] | undefined;
    readonly inheritedUserSpecAttachmentIds?: readonly string[] | undefined;
    readonly mode?: TodoMode | undefined;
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
    const projectRow = findTeamProjectByIdOrName(deps.db, deps.teamId, target.projectId ?? '');
    const now = nowMs();
    const targetExtra: Partial<typeof todo.$inferInsert> = {
      ...(args.routeOverrideUpdate !== undefined
        ? { routeOverride: args.routeOverrideUpdate }
        : {}),
      ...(args.blockedBy !== undefined ? { blockedBy: [...args.blockedBy] } : {}),
      ...(args.mode !== undefined ? { mode: args.mode } : {}),
    };
    writeTodoPhase(deps.db, {
      target: { todoId: target.id },
      phase: args.parked ? 'queued' : 'building',
      phaseAt: now,
      latestBuildId: args.workerSessionId,
      ...(args.parked ? {} : { lastRunAt: now }),
      ...(Object.keys(targetExtra).length > 0 ? { extra: targetExtra } : {}),
      nextVersion: target.v + 1,
    });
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

  const projectRow = findTeamProjectByIdOrName(
    deps.db,
    deps.teamId,
    args.projectId ?? deps.projectId ?? '',
  );
  const resolvedProjectId = projectRow?.id ?? null;

  const hub = deps.hub ?? new TeamStreamHub();
  const title = args.title ?? (distillConciseTaskTitle(args.prompt) || PLACEHOLDER_TITLE_FALLBACK);
  const origin = args.origin ?? resolveDispatchTodoOrigin(deps, args.prompt);
  const created = createAutonomousTodo(
    { db: deps.db, hub, user: resolvedUser },
    {
      teamId: deps.teamId,
      projectId: resolvedProjectId,
      title,
      spec: args.prompt,
      createdBy: deps.user?.id ?? null,
      ownerId: deps.user?.id ?? null,
      turnOrigin: origin.turnOrigin,
      ...(origin.request !== undefined ? { request: origin.request } : {}),
      ...(args.inheritedUserSpecAttachmentIds && args.inheritedUserSpecAttachmentIds.length > 0
        ? { userSpecAttachmentIds: [...args.inheritedUserSpecAttachmentIds] }
        : {}),
      ...(args.mode !== undefined ? { mode: args.mode } : {}),
      output: args.mode === 'lookup' ? 'info' : projectRow?.repoKind ? 'code' : 'info',
      publish: false,
      ...(deps.threadId?.startsWith('chief-')
        ? { orchestration: { threadId: deps.threadId } }
        : {}),
    },
  );
  const now = nowMs();
  const extraPatch: Partial<typeof todo.$inferInsert> = {
    ...(args.routeOverrideUpdate !== undefined ? { routeOverride: args.routeOverrideUpdate } : {}),
    ...(args.inheritedDecisions && args.inheritedDecisions.length > 0
      ? { decisions: [...args.inheritedDecisions] }
      : {}),
    ...(args.blockedBy !== undefined ? { blockedBy: [...args.blockedBy] } : {}),
  };
  writeTodoPhase(deps.db, {
    target: { todoId: created.id },
    phase: args.parked ? 'queued' : 'building',
    phaseAt: now,
    latestBuildId: args.workerSessionId,
    ...(args.parked ? {} : { lastRunAt: now }),
    ...(Object.keys(extraPatch).length > 0 ? { extra: extraPatch } : {}),
    nextVersion: created.v + 1,
  });
  const supersededIds = supersedePriorFailedTodos(deps, {
    newTodoId: created.id,
    projectId: resolvedProjectId,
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
          projectName: projectRow?.name ?? '',
          threadId: deps.threadId,
        },
      );
    }
  }
  return linked;
}

export function recordTodoWithoutStarting(
  deps: CoordinatorMcpDeps,
  args: {
    prompt: string;
    title: string | undefined;
    projectId: string | undefined;
    model?:
      | {
          provider: string;
          modelId: string;
          thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
        }
      | null
      | undefined;
    origin?: DispatchOrigin | undefined;
    sourceTodoId?: string | undefined;
    blockedBy?: readonly string[] | undefined;
    decisions?: readonly TaskDecision[] | undefined;
    userSpecAttachmentIds?: readonly string[] | undefined;
    mode?: TodoMode | undefined;
  },
) {
  const rawProjectId = args.projectId ?? deps.projectId ?? undefined;
  const projectRow =
    rawProjectId !== undefined
      ? findTeamProjectByIdOrName(deps.db, deps.teamId, rawProjectId)
      : undefined;
  if (rawProjectId !== undefined && !projectRow) throw notFound(`project ${rawProjectId}`);
  const resolvedUser = resolveCoordinatorUser(deps);
  const hub = deps.hub ?? new TeamStreamHub();
  const origin = args.origin ?? resolveDispatchTodoOrigin(deps, args.prompt);
  const title = args.title ?? (distillConciseTaskTitle(args.prompt) || PLACEHOLDER_TITLE_FALLBACK);
  const created = createAutonomousTodo(
    { db: deps.db, hub, user: resolvedUser },
    {
      teamId: deps.teamId,
      projectId: projectRow?.id ?? null,
      title,
      spec: args.prompt,
      createdBy: deps.user?.id ?? null,
      ownerId: deps.user?.id ?? null,
      turnOrigin: origin.turnOrigin,
      ...(origin.request !== undefined ? { request: origin.request } : {}),
      ...(args.userSpecAttachmentIds && args.userSpecAttachmentIds.length > 0
        ? { userSpecAttachmentIds: [...args.userSpecAttachmentIds] }
        : {}),
      ...(args.model
        ? {
            routeOverride: {
              model: {
                provider: args.model.provider,
                modelId: args.model.modelId,
                thinkingLevel: args.model.thinkingLevel ?? null,
              },
            },
          }
        : {}),
      ...(args.mode !== undefined ? { mode: args.mode } : {}),
      output: args.mode === 'lookup' ? 'info' : projectRow?.repoKind ? 'code' : 'info',
      publish: false,
      ...(deps.threadId?.startsWith('chief-')
        ? { orchestration: { threadId: deps.threadId } }
        : {}),
    },
  );
  if (
    args.sourceTodoId !== undefined ||
    args.blockedBy !== undefined ||
    (args.decisions !== undefined && args.decisions.length > 0)
  ) {
    deps.db
      .update(todo)
      .set({
        ...(args.sourceTodoId !== undefined ? { sourceTodo: args.sourceTodoId } : {}),
        ...(args.blockedBy !== undefined ? { blockedBy: [...args.blockedBy] } : {}),
        ...(args.decisions !== undefined && args.decisions.length > 0
          ? { decisions: [...args.decisions] }
          : {}),
      })
      .where(eq(todo.id, created.id))
      .run();
  }
  const link = safeTaskLink(created);
  const whereLabel = projectRow ? projectRow.name : 'Coordinator';
  return {
    ok: true,
    started: false,
    id: created.id,
    todoId: created.id,
    seqNum: created.seqNum,
    title: created.title,
    link,
    projectId: created.projectId,
    summary: `Saved ${link} under Up next in ${whereLabel}; no Worker was started. Call dispatch_task with todoId "${created.id}" when the owner wants it run.`,
  };
}
