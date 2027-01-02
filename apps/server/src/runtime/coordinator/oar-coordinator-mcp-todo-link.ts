import {
  PLACEHOLDER_TITLE_FALLBACK,
  type RouteOverride,
  type TaskDecision,
  type ThinkingLevel,
  type TodoMode,
  type TodoRecord,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { chiefThread, session, todo } from '../../db/schema.js';
import { HttpError, notFound, taskArchived } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import {
  type DispatchOrigin,
  inheritTodoRequestState,
} from '../../runtime/oar/dispatch-request-lineage.js';
import { getTodo, type TodoRow } from '../../runtime/tasks/todo-read.js';
import { writeTodoPhase } from '../../runtime/tasks/todo-writers.js';
import { archiveSupersededTodo, createAutonomousTodo } from '../../runtime/tasks/todos.js';
import { TeamStreamHub } from '../../system/events.js';
import {
  type CoordinatorMcpDeps,
  findTeamProjectByIdOrName,
  resolveCoordinatorUser,
  resolveDispatchTodoOrigin,
  resolveExplicitOwnerSegments,
  threadAuthorizedAttachmentIdsInText,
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
    if (explicitPrior !== undefined) {
      let eligible = explicitPrior.phase === 'failed' || explicitPrior.phase === 'stopped';
      if (!eligible && explicitPrior.latestBuildId !== null) {
        const priorSession = deps.db
          .select({ status: session.status })
          .from(session)
          .where(and(eq(session.id, explicitPrior.latestBuildId), eq(session.teamId, deps.teamId)))
          .get();
        eligible = priorSession?.status === 'rate_limited' || priorSession?.status === 'stopping';
      }
      if (eligible) {
        matched.push(explicitPrior);
      }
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
    const targetRow = deps.db
      .select()
      .from(todo)
      .where(and(eq(todo.id, args.targetTodoId), eq(todo.teamId, deps.teamId)))
      .get();
    if (!targetRow) return null;
    const projectRow = findTeamProjectByIdOrName(deps.db, deps.teamId, targetRow.projectId ?? '');
    const now = nowMs();
    const baseRoute = args.routeOverrideUpdate ?? targetRow.routeOverride ?? undefined;
    const shouldWriteRouteOverride =
      args.routeOverrideUpdate !== undefined ||
      targetRow.routeOverride?.deferredStart !== undefined;
    const nextRouteOverride: RouteOverride | null | undefined = shouldWriteRouteOverride
      ? (() => {
          if (baseRoute === undefined) return null;
          const { deferredStart: _cleared, ...rest } = baseRoute;
          return Object.keys(rest).length > 0 ? rest : null;
        })()
      : undefined;
    const mergedSpecAttachmentIds =
      args.inheritedUserSpecAttachmentIds && args.inheritedUserSpecAttachmentIds.length > 0
        ? [...new Set([...targetRow.userSpecAttachmentIds, ...args.inheritedUserSpecAttachmentIds])]
        : undefined;
    const targetExtra: Partial<typeof todo.$inferInsert> = {
      ...(args.prompt.trim() !== '' ? { spec: args.prompt } : {}),
      ...(args.origin?.request !== undefined ? { request: args.origin.request } : {}),
      ...(mergedSpecAttachmentIds !== undefined
        ? { userSpecAttachmentIds: mergedSpecAttachmentIds }
        : {}),
      ...(args.title !== undefined && args.title.trim() !== '' && args.title !== targetRow.title
        ? { title: args.title }
        : {}),
      ...(shouldWriteRouteOverride ? { routeOverride: nextRouteOverride ?? null } : {}),
      ...(args.mode !== undefined ? { mode: args.mode } : {}),
    };
    writeTodoPhase(deps.db, {
      target: { todoId: targetRow.id },
      phase: args.parked ? 'queued' : 'building',
      phaseAt: now,
      latestBuildId: args.workerSessionId,
      ...(args.parked ? {} : { lastRunAt: now }),
      ...(Object.keys(targetExtra).length > 0 ? { extra: targetExtra } : {}),
      nextVersion: targetRow.v + 1,
    });
    const linked = getTodo({ db: deps.db, user: resolvedUser }, targetRow.id);
    if (!linked) return null;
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
    machineId?: string | undefined;
    accountId?: string | undefined;
    requiredCapabilities?: RouteOverride['requiredCapabilities'] | undefined;
    deferredStart?: RouteOverride['deferredStart'] | undefined;
    publish?: boolean | undefined;
    model?:
      | {
          provider: string;
          modelId: string;
          thinkingLevel?: ThinkingLevel | null;
        }
      | null
      | undefined;
    origin?: DispatchOrigin | undefined;
    sourceTodoId?: string | undefined;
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
  const routeOverride: RouteOverride | undefined =
    args.model ||
    args.machineId !== undefined ||
    args.accountId !== undefined ||
    args.requiredCapabilities !== undefined ||
    args.deferredStart !== undefined
      ? {
          ...(args.machineId !== undefined ? { machineId: args.machineId } : {}),
          ...(args.accountId !== undefined ? { accountId: args.accountId } : {}),
          ...(args.requiredCapabilities !== undefined
            ? { requiredCapabilities: args.requiredCapabilities }
            : {}),
          ...(args.model
            ? {
                model: {
                  provider: args.model.provider,
                  modelId: args.model.modelId,
                  thinkingLevel: args.model.thinkingLevel ?? null,
                },
              }
            : {}),
          ...(args.deferredStart !== undefined ? { deferredStart: args.deferredStart } : {}),
        }
      : undefined;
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
      ...(routeOverride !== undefined ? { routeOverride } : {}),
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
  const saved = getTodo({ db: deps.db, user: resolvedUser }, created.id) ?? created;
  if (args.publish !== false) {
    deps.hub?.publishTodoDoc(deps.teamId, saved);
  }
  const link = safeTaskLink(saved);
  const whereLabel = projectRow ? projectRow.name : 'Coordinator';
  return {
    ok: true,
    started: false,
    id: saved.id,
    taskId: saved.id,
    todoId: saved.id,
    seqNum: saved.seqNum,
    title: saved.title,
    link,
    projectId: saved.projectId,
    summary: `Saved ${link} under Up next in ${whereLabel}; no Worker was started. Call dispatch_task with taskId "${saved.id}" when the owner wants it run.`,
  };
}

export function updateRecordedTodoWithoutStarting(
  deps: CoordinatorMcpDeps,
  targetTodoRow: TodoRow,
  args: {
    rawPrompt?: string | undefined;
    rawBriefing?: string | undefined;
    targetPaths?: readonly string[] | undefined;
    title?: string | undefined;
    projectId?: string | undefined;
    machineId?: string | undefined;
    accountId?: string | undefined;
    model?:
      | {
          provider: string;
          modelId: string;
          thinkingLevel?: ThinkingLevel | null;
        }
      | null
      | undefined;
    deferredStart?: RouteOverride['deferredStart'] | undefined;
    explicitOwnerMessageIds?: readonly string[] | undefined;
    turnOrigin?: DispatchOrigin | undefined;
    extraUserSpecAttachmentIds?: readonly string[] | undefined;
    mode?: TodoMode | undefined;
    publish?: boolean | undefined;
  },
) {
  if (targetTodoRow.teamId !== deps.teamId) {
    throw notFound(`todo ${targetTodoRow.id}`);
  }
  if (targetTodoRow.archivedAt !== null) {
    throw taskArchived();
  }
  if (targetTodoRow.latestBuildId !== null) {
    throw new HttpError(
      400,
      'This todo already has a Worker session; use message_task to adjust it.',
    );
  }
  if (targetTodoRow.phase !== 'todo') {
    throw new HttpError(
      400,
      'Only unstarted Up next tasks can be updated without starting a Worker.',
    );
  }

  let explicitAttachmentIds: string[] = [];
  let effectiveTurnOrigin: DispatchOrigin;
  if (args.turnOrigin !== undefined) {
    effectiveTurnOrigin = args.turnOrigin;
  } else if (args.explicitOwnerMessageIds !== undefined) {
    const explicit = resolveExplicitOwnerSegments(deps, args.explicitOwnerMessageIds);
    explicitAttachmentIds = explicit.attachmentIds;
    effectiveTurnOrigin = {
      turnOrigin: targetTodoRow.turnOrigin ?? 'typed',
      ...(explicit.segments.length > 0
        ? {
            request: {
              segments: explicit.segments,
              siblings: [],
              difficulty: null,
              titleSource: 'coordinator',
              titleSourceRef: null,
            },
          }
        : {}),
    };
  } else {
    effectiveTurnOrigin = resolveDispatchTodoOrigin(
      deps,
      args.rawPrompt ?? args.rawBriefing ?? targetTodoRow.spec ?? targetTodoRow.title ?? '',
    );
  }

  const trimmedPrompt = args.rawPrompt?.trim();
  const promptAlreadyPresent =
    trimmedPrompt === undefined ||
    trimmedPrompt === '' ||
    targetTodoRow.spec.includes(trimmedPrompt) ||
    (effectiveTurnOrigin.request?.segments ?? []).some((seg) => seg.text.includes(trimmedPrompt));
  const mergedRawBriefing = !promptAlreadyPresent
    ? args.rawBriefing !== undefined && args.rawBriefing.trim() !== ''
      ? `${trimmedPrompt}\n\n${args.rawBriefing.trim()}`
      : trimmedPrompt
    : args.rawBriefing;

  const resolved = inheritTodoRequestState(
    { db: deps.db, store: deps.store, teamId: deps.teamId },
    targetTodoRow,
    {
      rawPrompt: args.rawPrompt,
      rawBriefing: mergedRawBriefing,
      ...(args.targetPaths !== undefined ? { targetPaths: args.targetPaths } : {}),
      turnOrigin: effectiveTurnOrigin,
    },
  );

  const projectRow =
    args.projectId !== undefined
      ? findTeamProjectByIdOrName(deps.db, deps.teamId, args.projectId)
      : targetTodoRow.projectId !== null
        ? findTeamProjectByIdOrName(deps.db, deps.teamId, targetTodoRow.projectId)
        : undefined;
  if (args.projectId !== undefined && !projectRow) {
    throw notFound(`project ${args.projectId}`);
  }
  const resolvedProjectId =
    args.projectId !== undefined ? (projectRow?.id ?? null) : targetTodoRow.projectId;
  const resolvedTitle =
    args.title !== undefined && args.title.trim() !== '' ? args.title.trim() : targetTodoRow.title;

  const mergedUserSpecAttachmentIds = [
    ...new Set([
      ...targetTodoRow.userSpecAttachmentIds,
      ...resolved.inheritedUserSpecAttachmentIds,
      ...(args.extraUserSpecAttachmentIds ?? []),
      ...explicitAttachmentIds,
      ...threadAuthorizedAttachmentIdsInText(deps, resolved.storedPrompt),
    ]),
  ];

  const baseRoute = targetTodoRow.routeOverride ?? {};
  const nextRoute: RouteOverride = {
    ...baseRoute,
    ...(args.machineId !== undefined ? { machineId: args.machineId } : {}),
    ...(args.accountId !== undefined ? { accountId: args.accountId } : {}),
    ...(args.model
      ? {
          model: {
            provider: args.model.provider,
            modelId: args.model.modelId,
            thinkingLevel: args.model.thinkingLevel ?? null,
          },
        }
      : {}),
    ...(args.deferredStart !== undefined ? { deferredStart: args.deferredStart } : {}),
  };
  const mergedRouteOverride = Object.keys(nextRoute).length > 0 ? nextRoute : null;

  const nextOutput =
    args.mode === 'lookup'
      ? 'info'
      : args.mode === 'execute' && targetTodoRow.output === 'info' && projectRow?.repoKind
        ? 'code'
        : targetTodoRow.output;

  const updatedRows = deps.db
    .update(todo)
    .set({
      title: resolvedTitle,
      projectId: resolvedProjectId,
      spec: resolved.storedPrompt,
      request: resolved.origin.request ?? targetTodoRow.request,
      userSpecAttachmentIds: mergedUserSpecAttachmentIds,
      routeOverride: mergedRouteOverride,
      ...(args.mode !== undefined ? { mode: args.mode, output: nextOutput } : {}),
      phaseAt: nowMs(),
      v: targetTodoRow.v + 1,
    })
    .where(
      and(
        eq(todo.id, targetTodoRow.id),
        eq(todo.teamId, deps.teamId),
        isNull(todo.archivedAt),
        isNull(todo.latestBuildId),
        eq(todo.phase, 'todo'),
      ),
    )
    .run();

  if (updatedRows.changes !== 1) {
    const fresh = deps.db
      .select()
      .from(todo)
      .where(and(eq(todo.id, targetTodoRow.id), eq(todo.teamId, deps.teamId)))
      .get();
    if (!fresh) throw notFound(`todo ${targetTodoRow.id}`);
    if (fresh.archivedAt !== null) throw taskArchived();
    throw new HttpError(
      400,
      'This todo already has a Worker session; use message_task to adjust it.',
    );
  }

  const resolvedUser = resolveCoordinatorUser(deps);
  const updated = getTodo({ db: deps.db, user: resolvedUser }, targetTodoRow.id);
  if (!updated) throw notFound(`todo ${targetTodoRow.id}`);
  if (args.publish !== false) {
    deps.hub?.publishTodoDoc(deps.teamId, updated);
  }
  const link = safeTaskLink(updated);
  const whereLabel = projectRow ? projectRow.name : 'Coordinator';
  return {
    ok: true,
    started: false,
    updated: true,
    mode: 'up_next_updated' as const,
    ...(updated.mode !== undefined ? { taskMode: updated.mode } : {}),
    id: updated.id,
    taskId: updated.id,
    todoId: updated.id,
    seqNum: updated.seqNum,
    title: updated.title,
    link,
    projectId: updated.projectId,
    summary: `Updated ${link} under Up next in ${whereLabel}; no Worker was started. Call dispatch_task with taskId "${updated.id}" when the owner wants it run.`,
  };
}

export function resolvePrerequisiteDeferredStart(
  deps: CoordinatorMcpDeps,
  rawAfterTaskId: string | undefined,
  selfTaskId?: string | undefined,
): RouteOverride['deferredStart'] | undefined {
  if (rawAfterTaskId === undefined) return undefined;
  const afterTaskId = rawAfterTaskId.trim();
  if (afterTaskId === '') {
    throw new HttpError(400, 'autoStartAfterTaskId must be a non-empty task ID');
  }
  if (selfTaskId !== undefined && afterTaskId === selfTaskId) {
    throw new HttpError(400, 'autoStartAfterTaskId cannot reference the same task');
  }
  const prereq = deps.db
    .select()
    .from(todo)
    .where(and(eq(todo.teamId, deps.teamId), eq(todo.id, afterTaskId)))
    .get();
  if (!prereq) throw notFound(`task ${afterTaskId}`);
  if (prereq.archivedAt !== null) {
    throw new HttpError(409, 'autoStartAfterTaskId cannot reference an archived task');
  }
  if (
    selfTaskId !== undefined &&
    prereq.routeOverride?.deferredStart?.reason === 'prerequisite_task' &&
    prereq.routeOverride.deferredStart.afterTaskId === selfTaskId
  ) {
    throw new HttpError(400, 'autoStartAfterTaskId would create a circular dependency');
  }
  return {
    reason: 'prerequisite_task',
    afterTaskId: prereq.id,
    message: `Waiting for prerequisite task ${prereq.id} to finish before auto-starting.`,
    requestedAt: nowMs(),
    ...(deps.threadId ? { threadId: deps.threadId } : {}),
  };
}
