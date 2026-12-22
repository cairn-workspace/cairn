import {
  derivePlaceholderTitle,
  neutralizeIssueAttachmentTokens,
  PLACEHOLDER_TITLE_FALLBACK,
  type RouteOverride,
  renderForwardedWorkerPrompt,
  renderTaskText,
  type TaskDecision,
  type TodoRecord,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { chiefThread, oarSessionFollowup, session, todo } from '../../db/schema.js';
import { HttpError, notFound, taskArchived } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import {
  type DispatchOrigin,
  hasSubstantiveSegmentContent,
  inheritTodoRequestState,
} from '../oar/dispatch-request-lineage.js';
import {
  dispatchOarWorker,
  isLiveOarInputStatus,
  type OarWorkerDispatchDeps,
  relayOarWorkerInput,
} from '../oar/oar-worker-dispatch.js';
import {
  listLiveModelCatalog,
  resolveTopModelRef,
  validateLiveModelRef,
} from '../providers/top-models.js';
import { TeamStreamHub } from '../system/events.js';
import { stopOarWorker } from '../tasks/build-stop.js';
import { isEndedOarSessionStatus } from '../tasks/queued-send.js';
import { endMergeOfStoppedSession, startOarSessionShip } from '../tasks/task-ship.js';
import { getTodo, getTodoRow } from '../tasks/todo-read.js';
import { createAutonomousTodo } from '../tasks/todos.js';
import { upsertChiefMessage } from './coordinator-store.js';
import { linkedTaskRefForSession, resolveTaskSessionId } from './coordinator-task-list.js';
import {
  describeDispatchOutcome,
  describeSteerOutcome,
  describeStopOutcome,
  sanitizeDisplayMachineName,
} from './coordinator-tool-summary.js';
import {
  buildCoordinatorDispatchDeps,
  type CoordinatorMcpDeps,
  findTeamProjectByIdOrName,
  resolveCoordinatorMachineName,
  resolveCoordinatorUser,
  resolveDispatchProject,
  resolveDispatchTodoOrigin,
  resolveSteerOwnerAttachments,
  sessionOrTodo,
  str,
  threadAuthorizedAttachmentIdsInText,
} from './oar-coordinator-mcp-validation.js';
import { addChiefWatch, safeTaskLink } from './service.js';
import { restoreChiefWatchForWorkerSession } from './wakes.js';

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

export interface CoordinatorDispatchRuntime {
  readonly dispatchDeps: OarWorkerDispatchDeps;
  machineNameOf(id: string | null | undefined): string | null;
  dispatchOncePerTurn(args: Readonly<Record<string, unknown>>, run: () => unknown): unknown;
  reopenSteeredTodo(sessionId: string): void;
  addChiefWatchForResumedTodo(sessionRow: typeof session.$inferSelect): void;
}
export function createCoordinatorDispatchRuntime(
  deps: CoordinatorMcpDeps,
): CoordinatorDispatchRuntime {
  const dispatchDeps = buildCoordinatorDispatchDeps(deps);
  const machineNameOf = (id: string | null | undefined): string | null =>
    resolveCoordinatorMachineName(deps, id);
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
  return {
    dispatchDeps,
    machineNameOf,
    dispatchOncePerTurn,
    reopenSteeredTodo,
    addChiefWatchForResumedTodo,
  };
}
export async function handleDispatchTask(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorDispatchRuntime,
  args: Record<string, unknown>,
) {
  const { dispatchDeps, machineNameOf } = runtime;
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
    throw new HttpError(400, 'sourceTodoId and supersedesTodoId must match when both are provided');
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
  if (lineageTodoId !== undefined && (!lineageTodoRow || lineageTodoRow.teamId !== deps.teamId)) {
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
    const turnOrigin = resolveDispatchTodoOrigin(deps, rawPrompt ?? rawBriefing ?? title ?? '');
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
  const originFallback = rawPrompt ?? rawBriefing ?? originTodoRow?.spec ?? effectiveTitle ?? '';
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

    grantPromptAttachments: false,
    ...(ownerAttachmentTexts.length > 0 ? { grantAttachmentTexts: [...ownerAttachmentTexts] } : {}),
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
    ...(dispatched.modelFallback !== undefined ? { modelFallback: dispatched.modelFallback } : {}),
  });
  return {
    ...dispatched,
    ...todoResult,
    ...(resolvedMachineName !== null ? { machineName: resolvedMachineName } : {}),
    ...(parsedModel !== null ? { model: `${parsedModel.provider}/${parsedModel.modelId}` } : {}),
    asyncDispatch: true,
    summary: plain.summary,
    note: plain.note,
  };
}
export async function handleSteerTask(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorDispatchRuntime,
  args: Record<string, unknown>,
) {
  const { dispatchDeps, machineNameOf, reopenSteeredTodo, addChiefWatchForResumedTodo } = runtime;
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
  const linkedTask = linkedTaskRefForSession(deps.db, deps.teamId, targetSessionId, target.todoId);
  const machineId = freshRow?.machineId ?? row.machineId;
  if (liveBefore && followupRow?.state === 'relayed' && followupRow.targetEpoch === row.runEpoch) {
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
}
export async function handleShipTask(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorDispatchRuntime,
  args: Record<string, unknown>,
) {
  const { dispatchDeps, reopenSteeredTodo } = runtime;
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
}
export async function handleStopTask(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorDispatchRuntime,
  args: Record<string, unknown>,
) {
  const { dispatchDeps } = runtime;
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
}
