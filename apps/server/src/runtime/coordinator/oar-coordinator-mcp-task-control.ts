import { type AgentRole, assertRoleCapability, assertRoleTrustTier } from '@cairn/oar-runtime';
import {
  containsAttachmentToken,
  serverText,
  TODO_MODES,
  TOOL_NAMES,
  type TodoMode,
} from '@cairn/shared';
import { and, eq, gte, like, or } from 'drizzle-orm';
import { oarSessionFollowup, project, session, todo } from '../../db/schema.js';
import { sha256Hex } from '../../lib/crypto.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import {
  isLiveOarInputStatus,
  type OarWorkerDispatchDeps,
  relayOarWorkerInput,
} from '../../runtime/oar/oar-worker-dispatch.js';
import { stopOarWorker } from '../../runtime/tasks/build-stop.js';
import { isEndedOarSessionStatus } from '../../runtime/tasks/queued-send.js';
import { endMergeOfStoppedSession, startOarSessionShip } from '../../runtime/tasks/task-ship.js';
import { writeTodoPhase } from '../../runtime/tasks/todo-writers.js';
import { shipFollowupOwningEpoch } from '../oar/worker-dispatch-followup-store.js';
import { closeMergeCardsForSession } from './coordinator-question-store.js';
import { linkedTaskRefForSession, resolveTaskSessionId } from './coordinator-task-list.js';
import { describeSteerOutcome, describeStopOutcome } from './coordinator-tool-summary.js';
import { mergeAuthority, quotedOwnerMessage, recordMergeRequest } from './merge-authority.js';
import { handleAskUser } from './oar-coordinator-mcp-query.js';
import {
  resolvePrerequisiteDeferredStart,
  updateRecordedTodoWithoutStarting,
} from './oar-coordinator-mcp-todo-link.js';
import {
  buildCoordinatorDispatchDeps,
  type CoordinatorMcpDeps,
  currentTurnOwnerMessageIds,
  parseOwnerMessageIds,
  resolveCoordinatorMachineName,
  resolveCoordinatorUser,
  resolveOwnerMessages,
  resolveSteerOwnerAttachments,
  sessionOrTodo,
  str,
  validateTargetPaths,
} from './oar-coordinator-mcp-validation.js';
import { parseScopeQuotes } from './owner-quotes.js';
import { restoreChiefWatchForWorkerSession } from './wakes.js';

export interface OwnerFilesLeft {
  readonly ownerFilesNotSent: readonly string[];
  readonly ownerFilesNote: string;
}

const OWNER_FILES_NOTE = `These files of the owner's message have gone to no task in this turn. Look at each with \`${TOOL_NAMES.readAttachment}\` and send it to the task it is about: its line in scopeQuotes. Tell the owner about one that no task needs.`;
const ACTIVE_STEER_DEDUP_WINDOW_MS = 2 * 60_000;

function normalizeSteerTextForDedup(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

function deriveOwnerSteerClientMessageId(input: {
  sessionId: string;
  ownerMessageIds: readonly string[];
  canonicalOwnerTexts: readonly string[];
  note: string;
  targetPaths: readonly string[] | undefined;
  promotedMode: TodoMode | null;
}): string {
  const payload = JSON.stringify([
    [...input.ownerMessageIds].sort(),
    input.canonicalOwnerTexts.map(normalizeSteerTextForDedup),
    normalizeSteerTextForDedup(input.note),
    [...(input.targetPaths ?? [])].sort(),
    input.promotedMode,
  ]);
  return `steer-followup-${input.sessionId}-${sha256Hex(payload).slice(0, 16)}`;
}

function findRecentDuplicateCoordinatorFollowup(
  db: CoordinatorMcpDeps['db'],
  sessionId: string,
  normalizedBody: string,
  now: number,
) {
  const cutoff = now - ACTIVE_STEER_DEDUP_WINDOW_MS;
  const rows = db
    .select({
      id: oarSessionFollowup.id,
      text: oarSessionFollowup.text,
      clientMessageId: oarSessionFollowup.clientMessageId,
    })
    .from(oarSessionFollowup)
    .where(
      and(
        eq(oarSessionFollowup.sessionId, sessionId),
        gte(oarSessionFollowup.createdAt, cutoff),
        or(
          eq(oarSessionFollowup.origin, 'coordinator'),
          like(oarSessionFollowup.clientMessageId, 'steer-followup-%'),
        ),
      ),
    )
    .all();
  return rows.find((item) => normalizeSteerTextForDedup(item.text) === normalizedBody);
}

export interface CoordinatorDispatchRuntime {
  readonly dispatchDeps: OarWorkerDispatchDeps;
  machineNameOf(id: string | null | undefined): string | null;
  dispatchOncePerTurn(args: Readonly<Record<string, unknown>>, run: () => unknown): unknown;
  messageOncePerTurn(args: Readonly<Record<string, unknown>>, run: () => unknown): unknown;
  getUnscopedTurnDispatch(turnId: string | null): { todoId: string; title: string } | undefined;
  recordUnscopedTurnDispatch(turnId: string | null, info: { todoId: string; title: string }): void;
  /** Notes the files that went to a task, and names the owner's files of this turn that went to none. */
  ownerFilesLeft(sentAttachmentIds: Iterable<string>): OwnerFilesLeft | Record<string, never>;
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
  const unscopedByTurn = new Map<string, { todoId: string; title: string }>();
  const getUnscopedTurnDispatch = (
    turnId: string | null,
  ): { todoId: string; title: string } | undefined =>
    turnId === null ? undefined : unscopedByTurn.get(turnId);
  const recordUnscopedTurnDispatch = (
    turnId: string | null,
    info: { todoId: string; title: string },
  ): void => {
    if (turnId === null) return;
    unscopedByTurn.set(turnId, info);
  };
  const filesSent: { turnId: string | null; ids: Set<string> } = { turnId: null, ids: new Set() };
  const ownerFilesLeft = (
    sentAttachmentIds: Iterable<string>,
  ): OwnerFilesLeft | Record<string, never> => {
    const turnId = deps.turnId?.() ?? null;
    if (deps.threadId == null) return {};
    if (turnId === null || filesSent.turnId !== turnId) {
      filesSent.turnId = turnId;
      filesSent.ids = new Set();
    }
    for (const id of sentAttachmentIds) filesSent.ids.add(id);
    const left = new Map<string, string>();
    for (const message of resolveOwnerMessages(
      deps,
      currentTurnOwnerMessageIds(deps, deps.threadId),
      false,
    )) {
      for (const [id, line] of message.attachmentTokens) {
        if (!filesSent.ids.has(id)) left.set(id, line);
      }
    }
    return left.size === 0
      ? {}
      : { ownerFilesNotSent: [...left.values()], ownerFilesNote: OWNER_FILES_NOTE };
  };
  const oncePerTurn = (key: string, run: () => unknown): unknown => {
    const turnId = deps.turnId?.() ?? null;
    if (turnId === null) return run();
    if (turnDispatches.turnId !== turnId) {
      turnDispatches.turnId = turnId;
      turnDispatches.calls = new Map();
    }
    const earlier = turnDispatches.calls.get(key);
    if (earlier !== undefined) return earlier;
    const pending = Promise.resolve(run());
    turnDispatches.calls.set(key, pending);
    pending.catch(() => {
      if (turnDispatches.calls.get(key) === pending) turnDispatches.calls.delete(key);
    });
    return pending;
  };
  const stringArrayKey = (value: unknown): string[] | null =>
    Array.isArray(value)
      ? value.map((item) => (typeof item === 'string' ? item.trim() : String(item)))
      : null;
  const dispatchOncePerTurn = (
    args: Readonly<Record<string, unknown>>,
    run: () => unknown,
  ): unknown => {
    const key = JSON.stringify([
      'dispatch_task',
      ...[
        'title',
        'prompt',
        'projectId',
        'taskId',
        'sourceTaskId',
        'supersedesTaskId',
        'autoStartAfterTaskId',
        'mode',
        'model',
        'effort',
        'thinkingLevel',
        'machineId',
        'accountId',
        'clientMessageId',
      ].map((name) => str(args, name) ?? null),
      stringArrayKey(args.targetPaths),
      stringArrayKey(args.scopeQuotes),
      stringArrayKey(args.ownerMessageIds),
      ...(args.start === false ? ['record'] : []),
    ]);
    return oncePerTurn(key, run);
  };
  const messageOncePerTurn = (
    args: Readonly<Record<string, unknown>>,
    run: () => unknown,
  ): unknown => {
    const key = JSON.stringify([
      'message_task',
      ...[
        'sessionId',
        'taskId',
        'text',
        'mode',
        'autoStartAfterTaskId',
        'mergeRequestQuote',
        'clientMessageId',
      ].map((name) => str(args, name) ?? null),
      stringArrayKey(args.targetPaths),
      stringArrayKey(args.scopeQuotes),
      stringArrayKey(args.ownerMessageIds),
    ]);
    return oncePerTurn(key, run);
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
    messageOncePerTurn,
    getUnscopedTurnDispatch,
    recordUnscopedTurnDispatch,
    ownerFilesLeft,
    reopenSteeredTodo,
    addChiefWatchForResumedTodo,
  };
}

export async function handleMessageTask(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorDispatchRuntime,
  args: Record<string, unknown>,
  role: AgentRole = 'coordinator',
) {
  assertRoleCapability(role, 'mutate_durable_state');
  assertRoleTrustTier(role, 'state_mutation');
  const { dispatchDeps, machineNameOf, reopenSteeredTodo, addChiefWatchForResumedTodo } = runtime;
  if (args.model !== undefined || args.accountId !== undefined) {
    throw new HttpError(
      400,
      'message_task cannot change model or account; call dispatch_task with supersedesTaskId and the target model/accountId instead',
    );
  }
  const rawText = str(args, 'text');
  if (rawText !== undefined && containsAttachmentToken(rawText)) {
    throw new HttpError(
      400,
      'message_task text must not contain attachment tokens; attachments bind automatically from owner messages',
    );
  }
  const targetPaths = validateTargetPaths(args.targetPaths);
  const text = rawText ?? '';
  const rawMode = args.mode;
  let explicitMode: TodoMode | undefined;
  if (rawMode !== undefined) {
    if (typeof rawMode !== 'string' || !(TODO_MODES as readonly string[]).includes(rawMode)) {
      throw new HttpError(400, `mode must be one of: ${TODO_MODES.join(', ')}`);
    }
    explicitMode = rawMode as TodoMode;
  }
  const target = sessionOrTodo(args);
  if (target.todoId !== undefined && target.sessionId === undefined) {
    const targetTodoRow = deps.db
      .select()
      .from(todo)
      .where(and(eq(todo.teamId, deps.teamId), eq(todo.id, target.todoId)))
      .get();
    if (targetTodoRow !== undefined) {
      if (targetTodoRow.archivedAt !== null) {
        throw new HttpError(
          409,
          'Task is archived and message_task never resumes archived tasks. To continue it, call list_tasks with includeArchived: true to find it and dispatch_task with sourceTaskId to hand it off (or unarchive first via archive_tasks with restore: true).',
        );
      }
      if (targetTodoRow.latestBuildId === null && targetTodoRow.phase === 'todo') {
        const explicitOwnerMessageIds = parseOwnerMessageIds(args);
        const mergeRequest = quotedOwnerMessage(deps, args, 'mergeRequestQuote');
        const promotedFrom: TodoMode | null =
          explicitMode !== undefined && targetTodoRow.mode !== explicitMode
            ? targetTodoRow.mode
            : null;
        const effectiveTaskMode: TodoMode | undefined = explicitMode ?? targetTodoRow.mode;
        const deferredStart = resolvePrerequisiteDeferredStart(
          deps,
          str(args, 'autoStartAfterTaskId'),
          targetTodoRow.id,
        );
        const updated = updateRecordedTodoWithoutStarting(deps, targetTodoRow, {
          ...(text !== '' ? { rawBriefing: text } : {}),
          ...(targetPaths !== undefined ? { targetPaths } : {}),
          ...(deferredStart !== undefined ? { deferredStart } : {}),
          ...(explicitOwnerMessageIds !== undefined ? { explicitOwnerMessageIds } : {}),
          ...(explicitMode !== undefined ? { mode: explicitMode } : {}),
        });
        if (mergeRequest !== null) {
          recordMergeRequest(deps, { todoId: targetTodoRow.id }, mergeRequest);
        }
        return {
          ok: true,
          started: false,
          mode: 'up_next_updated' as const,
          id: updated.id,
          taskId: updated.todoId,
          todoId: updated.todoId,
          seqNum: updated.seqNum,
          title: updated.title,
          link: updated.link,
          projectId: updated.projectId,
          ...(effectiveTaskMode !== undefined ? { taskMode: effectiveTaskMode } : {}),
          ...(promotedFrom !== null ? { promotedFrom } : {}),
          summary: updated.summary,
        };
      }
    }
  }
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
        'taskId and sessionId do not refer to the same task; pass only one identifier or a matching pair',
      );
    }
  }
  if (str(args, 'autoStartAfterTaskId') !== undefined) {
    throw new HttpError(400, 'autoStartAfterTaskId is only supported on unstarted Up next tasks');
  }
  const targetSessionId = resolveTaskSessionId(deps.db, deps.teamId, target, 'message_task');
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
    .select({ id: todo.id, archivedAt: todo.archivedAt })
    .from(todo)
    .where(and(eq(todo.teamId, deps.teamId), eq(todo.latestBuildId, targetSessionId)))
    .all();
  const allLinked = [...linkedTodos, ...linkedBySession];
  if (allLinked.some((item) => item.archivedAt !== null)) {
    throw new HttpError(
      409,
      'Task is archived and message_task never resumes archived tasks. To continue it, call list_tasks with includeArchived: true to find it and dispatch_task with sourceTaskId to hand it off (or unarchive first via archive_tasks with restore: true).',
    );
  }
  const clientMessageId = str(args, 'clientMessageId');
  const mergeRequest = quotedOwnerMessage(deps, args, 'mergeRequestQuote');

  const mergeQuote = str(args, 'mergeRequestQuote');
  const explicitOwnerMessageIds = parseOwnerMessageIds(args);
  const steerForward = resolveSteerOwnerAttachments(
    deps,
    text,
    targetSessionId,
    explicitOwnerMessageIds,
    parseScopeQuotes(args) ?? (text !== '' && mergeQuote !== undefined ? [mergeQuote] : undefined),
  );
  const turnId = deps.turnId?.() ?? null;
  const targetTaskId = allLinked[0]?.id ?? targetSessionId;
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
  const deduplicatedSteerResult = () => {
    const linkedTask = linkedTaskRefForSession(
      deps.db,
      deps.teamId,
      targetSessionId,
      target.todoId,
    );
    const filesLeft = runtime.ownerFilesLeft(steerForward.ownerAttachmentIds);
    return {
      ok: true,
      deduplicated: true,
      mode: 'deduplicated' as const,
      sessionId: targetSessionId,
      ...(linkedTask ?? {}),
      ...(targetTodoForMode?.mode !== undefined ? { taskMode: targetTodoForMode.mode } : {}),
      ...filesLeft,
      summary: describeSteerOutcome({ mode: 'deduplicated' }),
    };
  };
  const wholeTurnTaker = runtime.getUnscopedTurnDispatch(turnId);
  if (steerForward.wholeTurn && wholeTurnTaker !== undefined) {
    if (wholeTurnTaker.todoId !== targetTaskId) {
      throw new HttpError(
        400,
        `The whole owner message already went to task "${wholeTurnTaker.title}" (${wholeTurnTaker.todoId}) in this turn. Pass scopeQuotes with the words that are about this task.`,
      );
    }
    if (
      clientMessageId === undefined &&
      (targetPaths === undefined || targetPaths.length === 0) &&
      mergeRequest === null &&
      (explicitMode === undefined || targetTodoForMode?.mode === explicitMode)
    ) {
      return deduplicatedSteerResult();
    }
  }
  const pathsBlock =
    targetPaths !== undefined && targetPaths.length > 0
      ? `[Known paths]\n${targetPaths.map((p) => `- ${p}`).join('\n')}`
      : '';
  const bodyParts = [steerForward.text.trim(), pathsBlock].filter((p) => p !== '');
  if (bodyParts.length === 0) {
    throw new HttpError(
      400,
      'message_task requires text, targetPaths, or an owner message in this turn to forward',
    );
  }
  if (row.status === 'stopping') {
    throw new HttpError(409, 'Worker is stopping');
  }
  if (
    row.status === 'rate_limited' &&
    shipFollowupOwningEpoch(dispatchDeps, row.id, row.runEpoch) == null
  ) {
    throw new HttpError(
      409,
      'Task is paused on provider quota and message_task cannot change its model, account, or provider. To move it to another model or account, call dispatch_task with supersedesTaskId and the target model/accountId (this stops and archives the paused task automatically).',
    );
  }
  const combinedBody = bodyParts.join('\n\n');
  const wouldPromote =
    explicitMode !== undefined &&
    targetTodoForMode !== undefined &&
    targetTodoForMode.mode !== explicitMode;
  const forwardedText =
    wouldPromote && targetTodoForMode !== undefined && explicitMode !== undefined
      ? `[mode promoted: ${targetTodoForMode.mode} -> ${explicitMode}]\n\n${combinedBody}`
      : combinedBody;
  let inputClientMessageId: string;
  if (clientMessageId !== undefined) {
    inputClientMessageId = clientMessageId;
  } else if (steerForward.ownerMessageIds.length > 0) {
    inputClientMessageId = deriveOwnerSteerClientMessageId({
      sessionId: row.id,
      ownerMessageIds: steerForward.ownerMessageIds,
      canonicalOwnerTexts: steerForward.canonicalOwnerTexts,
      note: text,
      targetPaths,
      promotedMode: wouldPromote && explicitMode !== undefined ? explicitMode : null,
    });
    const existingFollowup = deps.db
      .select({ id: oarSessionFollowup.id })
      .from(oarSessionFollowup)
      .where(
        and(
          eq(oarSessionFollowup.sessionId, targetSessionId),
          eq(oarSessionFollowup.clientMessageId, inputClientMessageId),
        ),
      )
      .get();
    const parkedIds =
      row.machineId === null && row.status === 'parked_offline'
        ? (deps.store.readSessionMetadata(targetSessionId)?.parkedFollowupIds ?? [])
        : [];
    if (existingFollowup !== undefined || parkedIds.includes(inputClientMessageId)) {
      return deduplicatedSteerResult();
    }
  } else {
    const duplicate = findRecentDuplicateCoordinatorFollowup(
      deps.db,
      targetSessionId,
      normalizeSteerTextForDedup(forwardedText),
      nowMs(),
    );
    if (duplicate !== undefined) {
      return deduplicatedSteerResult();
    }
    inputClientMessageId = `steer-followup-${row.id}-${newRecordId()}`;
  }
  let promotedFrom: TodoMode | null = null;
  let effectiveTaskMode: TodoMode | undefined = targetTodoForMode?.mode;
  if (wouldPromote && targetTodoForMode !== undefined && explicitMode !== undefined) {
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
    effectiveTaskMode = explicitMode;
  } else if (explicitMode !== undefined && targetTodoForMode) {
    effectiveTaskMode = explicitMode;
  }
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
  if (steerForward.wholeTurn) {
    runtime.recordUnscopedTurnDispatch(turnId, {
      todoId: targetTaskId,
      title: targetTodoForMode?.title ?? targetTaskId,
    });
  }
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
  const modeFields = {
    ...(effectiveTaskMode !== undefined ? { taskMode: effectiveTaskMode } : {}),
    ...(promotedFrom !== null ? { promotedFrom } : {}),
  };
  const filesLeft = runtime.ownerFilesLeft(steerForward.ownerAttachmentIds);
  const machineId = freshRow?.machineId ?? row.machineId;
  if (liveBefore && followupRow?.state === 'relayed' && followupRow.targetEpoch === row.runEpoch) {
    return {
      ok: true,
      mode: 'live_steer',
      sessionId: targetSessionId,
      ...(linkedTask ?? {}),
      ...modeFields,
      ...filesLeft,
      summary: describeSteerOutcome({
        forwardedAttachments: steerForward.grantAttachmentIds.length,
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
      ...modeFields,
      ...filesLeft,
      runEpoch: freshRow.runEpoch,
      ...(machineId !== null ? { machineId } : {}),
      summary: describeSteerOutcome({
        forwardedAttachments: steerForward.grantAttachmentIds.length,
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
    ...modeFields,
    ...filesLeft,
    ...(machineId !== null ? { machineId } : {}),
    summary: describeSteerOutcome({
      forwardedAttachments: steerForward.grantAttachmentIds.length,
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
