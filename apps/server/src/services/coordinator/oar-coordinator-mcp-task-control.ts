import { type AgentRole, assertRoleCapability, assertRoleTrustTier } from '@cairn/oar-runtime';
import { serverText, TODO_MODES, type TodoMode } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { oarSessionFollowup, project, session, todo } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId } from '../../lib/ids.js';
import {
  isLiveOarInputStatus,
  type OarWorkerDispatchDeps,
  relayOarWorkerInput,
} from '../oar/oar-worker-dispatch.js';
import { acquireWorkerScopeLease, isReadOnlyScopeTask } from '../oar/worker-scope-leases.js';
import {
  findHandoffRoutingReceipt,
  handoffReceiptClientMessageId,
  parsePlannedScopesArg,
  planScopeCollisionRouting,
  recordHandoffRoutingReceipt,
  STEER_SCOPE_TOOL_PROPERTIES,
} from '../oar/worker-scope-routing.js';
import { stopOarWorker } from '../tasks/build-stop.js';
import { isEndedOarSessionStatus } from '../tasks/queued-send.js';
import { endMergeOfStoppedSession, startOarSessionShip } from '../tasks/task-ship.js';
import { writeTodoPhase } from '../tasks/todo-writers.js';
import { closeMergeCardsForSession, hasPendingTaskCard } from './coordinator-question-store.js';
import { linkedTaskRefForSession, resolveTaskSessionId } from './coordinator-task-list.js';
import { describeSteerOutcome, describeStopOutcome } from './coordinator-tool-summary.js';
import { mergeAuthority, quotedOwnerMessage, recordMergeRequest } from './merge-authority.js';
import { handleAskUser } from './oar-coordinator-mcp-query.js';
import {
  buildCoordinatorDispatchDeps,
  type CoordinatorMcpDeps,
  resolveCoordinatorMachineName,
  resolveCoordinatorUser,
  resolveSteerOwnerAttachments,
  sessionOrTodo,
  str,
} from './oar-coordinator-mcp-validation.js';
import { restoreChiefWatchForWorkerSession } from './wakes.js';

export { STEER_SCOPE_TOOL_PROPERTIES };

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
        'title',
        'prompt',
        'briefing',
        'scopeQuote',
        'projectId',
        'todoId',
        'sourceTodoId',
        'supersedesTodoId',
        'mode',
        'model',
        'effort',
        'thinkingLevel',
        'machineId',
        'accountId',
        'handoffRequestId',
      ]
        .map((name) => str(args, name) ?? null)
        .concat(args.start === false ? ['record'] : [])
        .concat([
          Array.isArray(args.plannedScopes) ? JSON.stringify(args.plannedScopes) : null,
          Array.isArray(args.blockedBy) ? JSON.stringify(args.blockedBy) : null,
          args.allowUnscoped === true ? 'allowUnscoped' : null,
        ]),
    );
    const earlier = turnDispatches.calls.get(key);
    if (earlier !== undefined) return earlier;
    const pending = Promise.resolve(run()).then((result) => {
      if (
        result !== null &&
        typeof result === 'object' &&
        (result as { collision?: unknown }).collision === true &&
        turnDispatches.calls.get(key) === pending
      ) {
        turnDispatches.calls.delete(key);
      }
      return result;
    });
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
      writeTodoPhase(deps.db, {
        target: { todoId: linked.id },
        phase: 'building',
        phaseAt: at,
        nextVersion: linked.v + 1,
        ...(linked.phase === 'needs_input' ? { extra: { mergeRequestMessageId: null } } : {}),
      });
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

export async function handleSteerTask(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorDispatchRuntime,
  args: Record<string, unknown>,
  role: AgentRole = 'coordinator',
) {
  assertRoleCapability(role, 'mutate_durable_state');
  assertRoleTrustTier(role, 'state_mutation');
  const { dispatchDeps, machineNameOf, reopenSteeredTodo, addChiefWatchForResumedTodo } = runtime;
  const text = str(args, 'text');
  if (!text) throw new HttpError(400, 'steer_task requires text');
  const plannedScopes = parsePlannedScopesArg(args.plannedScopes);
  const handoffRequestId = str(args, 'handoffRequestId');
  const sourceTodoId = str(args, 'sourceTodoId');
  if (handoffRequestId !== undefined) {
    const existingReceipt = findHandoffRoutingReceipt(deps.db, deps.teamId, handoffRequestId);
    if (existingReceipt !== undefined) {
      const linkedTask =
        existingReceipt.targetSessionId !== null
          ? linkedTaskRefForSession(
              deps.db,
              deps.teamId,
              existingReceipt.targetSessionId,
              existingReceipt.targetTodoId,
            )
          : undefined;
      return {
        ok: true,
        idempotent: true,
        deduplicated: true,
        mode: 'idempotent_handoff',
        handoffRequestId,
        action: existingReceipt.action,
        id: existingReceipt.targetTodoId,
        todoId: existingReceipt.targetTodoId,
        ...(existingReceipt.targetSessionId !== null
          ? { sessionId: existingReceipt.targetSessionId }
          : {}),
        ...(linkedTask ?? {}),
        ...(existingReceipt.sourceTodoId !== null
          ? { sourceTodoId: existingReceipt.sourceTodoId }
          : {}),
        receiptClientMessageId: existingReceipt.receiptClientMessageId,
        summary: `Reused existing routed target ${linkedTask?.link ?? `todo:${existingReceipt.targetTodoId}`} for handoffRequestId "${handoffRequestId}" (idempotent at-most-once routing).`,
      };
    }
  }
  if (sourceTodoId !== undefined) {
    const srcRow = deps.db
      .select({ id: todo.id })
      .from(todo)
      .where(and(eq(todo.id, sourceTodoId), eq(todo.teamId, deps.teamId)))
      .get();
    if (srcRow === undefined) throw notFound(`todo ${sourceTodoId}`);
  }
  const rawMode = args.mode;
  let explicitMode: TodoMode | undefined;
  if (rawMode !== undefined) {
    if (typeof rawMode !== 'string' || !(TODO_MODES as readonly string[]).includes(rawMode)) {
      throw new HttpError(400, `mode must be one of: ${TODO_MODES.join(', ')}`);
    }
    explicitMode = rawMode as TodoMode;
  }
  const target = sessionOrTodo(args);
  if (target.sessionId !== undefined && target.todoId !== undefined) {
    const explicitTodo = deps.db
      .select({ latestBuildId: todo.latestBuildId })
      .from(todo)
      .where(and(eq(todo.teamId, deps.teamId), eq(todo.id, target.todoId)))
      .get();
    if (!explicitTodo) throw notFound(`task ${target.todoId}`);
    if (explicitTodo.latestBuildId !== target.sessionId) {
      throw new HttpError(
        400,
        'todoId and sessionId do not refer to the same task; pass only one identifier or a matching pair',
      );
    }
  }
  const targetSessionId = resolveTaskSessionId(deps.db, deps.teamId, target, 'steer_task');
  const row = deps.db
    .select()
    .from(session)
    .where(and(eq(session.id, targetSessionId), eq(session.teamId, deps.teamId)))
    .get();
  if (!row) throw notFound(`OAR session ${targetSessionId}`);
  const linkedTodos = deps.db
    .select({ id: todo.id, archivedAt: todo.archivedAt })
    .from(todo)
    .where(
      and(
        eq(todo.teamId, deps.teamId),
        target.todoId !== undefined
          ? eq(todo.id, target.todoId)
          : eq(todo.latestBuildId, targetSessionId),
      ),
    )
    .all();
  const linkedBySession = deps.db
    .select({
      id: todo.id,
      archivedAt: todo.archivedAt,
      projectId: todo.projectId,
      output: todo.output,
    })
    .from(todo)
    .where(and(eq(todo.teamId, deps.teamId), eq(todo.latestBuildId, targetSessionId)))
    .all();
  const allLinked = [...linkedTodos, ...linkedBySession];
  if (allLinked.some((item) => item.archivedAt !== null)) {
    throw new HttpError(
      409,
      'Task is archived and steer_task never resumes archived tasks. To continue it, call list_tasks with includeArchived: true to find it and dispatch_task with sourceTodoId to hand it off (or unarchive first via archive_tasks with restore: true).',
    );
  }
  const clientMessageId = str(args, 'clientMessageId');
  const mergeRequest = quotedOwnerMessage(deps, args, 'mergeRequestQuote');

  if (row.status === 'stopping') {
    throw new HttpError(409, 'Worker is stopping');
  }
  const primaryTodo = linkedBySession[0];
  const steerProjectId = row.projectId ?? primaryTodo?.projectId ?? null;
  const steerProjectRow =
    steerProjectId !== null
      ? deps.db
          .select({ repoKind: project.repoKind })
          .from(project)
          .where(and(eq(project.id, steerProjectId), eq(project.teamId, deps.teamId)))
          .get()
      : undefined;
  const steerReadOnly = isReadOnlyScopeTask({
    output: primaryTodo?.output ?? (steerProjectRow?.repoKind ? 'code' : 'info'),
  });
  const needsScopeRecheck =
    steerProjectId !== null &&
    !steerReadOnly &&
    (plannedScopes !== undefined ||
      handoffRequestId !== undefined ||
      sourceTodoId !== undefined ||
      isEndedOarSessionStatus(row.status));
  if (needsScopeRecheck && steerProjectId !== null) {
    const collisionPlan = planScopeCollisionRouting(deps.db, deps.teamId, {
      candidateSessionId: targetSessionId,
      candidateTodoId: target.todoId ?? primaryTodo?.id ?? null,
      repo: steerProjectId,
      ...(plannedScopes !== undefined ? { plannedScopes } : {}),
      readOnly: steerReadOnly,
    });
    if (collisionPlan !== null) {
      const { coveredByBlockedBy: _covered, ...payload } = collisionPlan;
      return payload;
    }
    acquireWorkerScopeLease(deps.db, {
      sessionId: targetSessionId,
      teamId: deps.teamId,
      todoId: target.todoId ?? primaryTodo?.id ?? null,
      repo: steerProjectId,
      ...(plannedScopes !== undefined ? { plannedScopes } : {}),
      mergeExistingScopes: true,
      parkOnCollision: false,
    });
  }
  let explicitOwnerMessageIds: string[] | undefined;
  if (args.ownerMessageIds !== undefined) {
    if (
      !Array.isArray(args.ownerMessageIds) ||
      args.ownerMessageIds.some((id) => typeof id !== 'string' || id.trim() === '')
    ) {
      throw new HttpError(400, 'ownerMessageIds must be an array of non-empty message ids');
    }
    explicitOwnerMessageIds = args.ownerMessageIds.map((id) => id.trim());
  }
  const targetTodoForMode = deps.db
    .select()
    .from(todo)
    .where(
      and(
        eq(todo.teamId, deps.teamId),
        target.todoId !== undefined
          ? eq(todo.id, target.todoId)
          : eq(todo.latestBuildId, targetSessionId),
      ),
    )
    .get();
  let promotedFrom: TodoMode | null = null;
  let effectiveTaskMode: TodoMode | undefined = targetTodoForMode?.mode;
  if (explicitMode !== undefined && targetTodoForMode) {
    if (targetTodoForMode.mode !== explicitMode) {
      promotedFrom = targetTodoForMode.mode;
      let nextOutput = targetTodoForMode.output;
      if (
        explicitMode === 'execute' &&
        targetTodoForMode.output === 'info' &&
        targetTodoForMode.projectId
      ) {
        const proj = deps.db
          .select({ repoKind: project.repoKind })
          .from(project)
          .where(and(eq(project.id, targetTodoForMode.projectId), eq(project.teamId, deps.teamId)))
          .get();
        if (proj?.repoKind) nextOutput = 'code';
      }
      deps.db
        .update(todo)
        .set({
          mode: explicitMode,
          output: nextOutput,
          v: targetTodoForMode.v + 1,
        })
        .where(and(eq(todo.id, targetTodoForMode.id), eq(todo.teamId, deps.teamId)))
        .run();
      deps.hub?.publish(deps.teamId, () => ({
        type: 'todo.updated',
        todoId: targetTodoForMode.id,
      }));
    }
    effectiveTaskMode = explicitMode;
  }
  const steerForward = resolveSteerOwnerAttachments(
    deps,
    text,
    targetSessionId,
    explicitOwnerMessageIds,
  );
  const forwardedText =
    promotedFrom !== null && explicitMode !== undefined
      ? `[mode promoted: ${promotedFrom} -> ${explicitMode}]\n\n${steerForward.text}`
      : steerForward.text;
  const inputClientMessageId =
    clientMessageId ??
    (handoffRequestId !== undefined
      ? `handoff-steer:${handoffRequestId}`
      : `steer-followup-${row.id}-${newRecordId()}`);
  const liveBefore = isLiveOarInputStatus(row.status);
  await relayOarWorkerInput(
    dispatchDeps,
    targetSessionId,
    { text: forwardedText, clientMessageId: inputClientMessageId },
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
  if (mergeRequest !== null) {
    recordMergeRequest(deps, { todoId: target.todoId, sessionId: targetSessionId }, mergeRequest);
  }
  reopenSteeredTodo(targetSessionId);
  const linkedTask = linkedTaskRefForSession(deps.db, deps.teamId, targetSessionId, target.todoId);
  const resolvedTargetTodoId = linkedTask?.todoId ?? target.todoId ?? primaryTodo?.id ?? null;
  if (handoffRequestId !== undefined && resolvedTargetTodoId !== null) {
    recordHandoffRoutingReceipt(deps, {
      handoffRequestId,
      action: 'steer',
      sourceTodoId: sourceTodoId ?? null,
      targetTodoId: resolvedTargetTodoId,
      targetSessionId,
      ...(explicitOwnerMessageIds !== undefined
        ? { ownerMessageIds: explicitOwnerMessageIds }
        : {}),
    });
  }
  const handoffFields =
    handoffRequestId !== undefined
      ? {
          handoffRequestId,
          ...(sourceTodoId !== undefined ? { sourceTodoId } : {}),
          receiptClientMessageId: handoffReceiptClientMessageId(handoffRequestId),
        }
      : {};
  const modeFields = {
    ...(effectiveTaskMode !== undefined ? { taskMode: effectiveTaskMode } : {}),
    ...(promotedFrom !== null ? { promotedFrom } : {}),
  };
  const machineId = freshRow?.machineId ?? row.machineId;
  if (liveBefore && followupRow?.state === 'relayed' && followupRow.targetEpoch === row.runEpoch) {
    return {
      ok: true,
      mode: 'live_steer',
      sessionId: targetSessionId,
      ...(linkedTask ?? {}),
      ...handoffFields,
      ...modeFields,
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
      ...handoffFields,
      ...modeFields,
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
    ...handoffFields,
    ...modeFields,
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
  role: AgentRole = 'coordinator',
) {
  assertRoleCapability(role, 'mutate_durable_state');
  assertRoleTrustTier(role, 'state_mutation');
  const { dispatchDeps, reopenSteeredTodo } = runtime;
  const target = sessionOrTodo(args);
  if (!target.sessionId && !target.todoId) throw new HttpError(400, 'ship_task requires sessionId');
  const targetSessionId = resolveTaskSessionId(deps.db, deps.teamId, target, 'ship_task');
  const headSha = str(args, 'headSha');
  const askMergeCard = async () => {
    const locale = resolveCoordinatorUser(deps).locale ?? 'zh';
    return handleAskUser(
      deps,
      { dispatchDeps },
      {
        mergeSessionId: targetSessionId,
        questions: [
          {
            header: serverText(locale, 'merge_card_header'),
            question: serverText(locale, 'merge_card_question'),
            options: [],
          },
        ],
      },
    );
  };
  const ownerMessageId = mergeAuthority(deps, args, targetSessionId);
  if (ownerMessageId === null) {
    return { confirmationRequired: true, ...(await askMergeCard()) };
  }
  let result: { shipId: string };
  try {
    result = startOarSessionShip(dispatchDeps, targetSessionId, {
      ownerMessageId,
      ...(headSha !== undefined ? { headSha } : {}),
    });
  } catch (error) {
    if (error instanceof HttpError && error.reason === 'head-moved') {
      const locale = resolveCoordinatorUser(deps).locale ?? 'zh';
      closeMergeCardsForSession(
        { db: deps.db, ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}) },
        targetSessionId,
        serverText(locale, 'merge_card_head_moved'),
        'replaced',
      );
      return {
        confirmationRequired: true,
        headMoved: true,
        conflictReason: 'head-moved',
        ...(await askMergeCard()),
      };
    }
    throw error;
  }
  closeMergeCardsForSession(
    { db: deps.db, ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}) },
    targetSessionId,
    'The merge has already started.',
    'task_ended',
  );
  reopenSteeredTodo(targetSessionId);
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
    ...(linkedTask ?? {}),
    summary: `Started ship/merge turn (${result.shipId}) for ${taskRef}; end your turn to wait for completion.`,
  };
}
export async function handleStopTask(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorDispatchRuntime,
  args: Record<string, unknown>,
  role: AgentRole = 'coordinator',
) {
  assertRoleCapability(role, 'mutate_durable_state');
  assertRoleTrustTier(role, 'state_mutation');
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
  const alreadyFinished =
    isEndedOarSessionStatus(stopped.status) &&
    (linkedTodoRow?.phase === 'done' || linkedTodoRow?.phase === 'closed');
  const summary =
    isEndedOarSessionStatus(stopped.status) && linkedTodoRow?.phase === 'waiting_merge'
      ? 'The worker already finished and the task has unmerged commits waiting for confirmation; call archive_tasks to close it without merging, or ship_task to merge it.'
      : alreadyFinished
        ? 'This task is already completed/finished; no stop or re-dispatch is needed. Tell the owner it is already finished.'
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
    ...(alreadyFinished ? { alreadyFinished: true } : {}),
    summary,
  };
}

export async function handleCompleteTask(
  deps: CoordinatorMcpDeps,
  _runtime: CoordinatorDispatchRuntime,
  args: Record<string, unknown>,
  role: AgentRole = 'coordinator',
) {
  assertRoleCapability(role, 'mutate_durable_state');
  assertRoleTrustTier(role, 'state_mutation');
  const todoId = str(args, 'todoId');
  if (!todoId) throw new HttpError(400, 'complete_task requires todoId');
  const summary = str(args, 'summary')?.trim() ?? '';
  if (summary === '') {
    throw new HttpError(409, 'complete_task requires a non-empty summary');
  }
  const row = deps.db
    .select()
    .from(todo)
    .where(and(eq(todo.teamId, deps.teamId), eq(todo.id, todoId)))
    .get();
  if (!row) throw notFound(`task ${todoId}`);
  if (
    row.archivedAt !== null ||
    row.supersededBy !== null ||
    row.phase === 'stopped' ||
    row.phase === 'closed'
  ) {
    throw new HttpError(409, 'Cannot complete an archived, superseded, stopped, or closed task');
  }
  if (row.phase === 'waiting_merge') {
    throw new HttpError(
      409,
      'Cannot complete a task with unmerged changes; merge or archive it instead',
    );
  }
  if (row.hasChanges) {
    const workerSession =
      row.latestBuildId !== null
        ? deps.db
            .select({ ship: session.ship })
            .from(session)
            .where(and(eq(session.id, row.latestBuildId), eq(session.teamId, deps.teamId)))
            .get()
        : undefined;
    const shipState = workerSession?.ship?.state;
    if (shipState !== 'shipped') {
      throw new HttpError(
        409,
        'Cannot complete a task with unmerged changes; merge or archive it instead',
      );
    }
  }
  if (row.latestBuildId !== null && hasPendingTaskCard(deps.db, row.latestBuildId)) {
    throw new HttpError(
      409,
      'Cannot complete a task while an ask_user or approval card is still pending',
    );
  }
  if (row.mode === 'plan') {
    let ownerQuoteId: string | null = null;
    try {
      ownerQuoteId = quotedOwnerMessage(deps, args, 'ownerQuote');
    } catch {
      throw new HttpError(
        409,
        'Cannot complete a plan task without a verified ownerQuote from the current turn',
      );
    }
    if (ownerQuoteId === null) {
      throw new HttpError(
        409,
        'Cannot complete a plan task without a verified ownerQuote from the current turn',
      );
    }
  }
  const at = Date.now();
  if (row.phase !== 'done') {
    writeTodoPhase(deps.db, {
      target: { todoId: row.id },
      phase: 'done',
      phaseAt: at,
      lastRunAt: at,
      nextVersion: row.v + 1,
    });
    deps.hub?.publish(deps.teamId, () => ({ type: 'todo.updated', todoId: row.id }));
  }
  return {
    ok: true,
    todoId: row.id,
    phase: 'done' as const,
    mode: row.mode,
    summary,
  };
}
