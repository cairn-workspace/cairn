import {
  CHIEF_MESSAGE_MERGED,
  CHIEF_MESSAGE_READ,
  CHIEF_TURN_STOPPED_KIND,
  type ChiefPendingMessage,
  type ChiefTurnStoppedContent,
  isChiefSideThreadId,
  NOTHING_TO_STOP,
  toolResultValue,
  unwrapCairnToolCall,
} from '@cairn/shared';
import { and, asc, desc, eq, gt, inArray, isNotNull, max, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { type CommitEffects, runAfterCommit } from '../../db/commit-effects.js';
import { chiefMessage, chiefThread, coordinatorInput, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { imTurnFinished } from '../im/runtime.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import { wakeDeferredChiefSchedules } from '../schedules/schedule-dispatch.js';
import type { ConversationStreamHub, TeamStreamHub } from '../system/events.js';
import { includingArchived } from '../tasks/active-records.js';
import { DEAD_TURN_MS } from '../tasks/dispatch-timeouts.js';
import { wakeCoordinator } from './coordinator-context.js';
import {
  liveCoordinatorInputs,
  promoteOrphanedPendingSteers,
  releaseAllPendingInputs,
  STEER_WITHDRAW_HOLD,
  steerQueuedCoordinatorTurns,
} from './coordinator-inputs.js';
import { CHIEF_TURN_END_REASON, cancelPendingQuestions } from './coordinator-question-store.js';
import { signalCoordinator } from './coordinator-signal.js';
import { requireWritableThread } from './helpers.js';
import { getThreadHoldingUpdates } from './holding-updates.js';

/**
 * The legacy chief `step` table is retired. Coordinator turns now live as `coordinator_input`
 * rows: a pending input is a queued/steered message, a consumed input is the running turn.
 * This structural shape mirrors the fields these helpers need from either a step or an input.
 */
export type StepRow = {
  id: string;
  buildId: string;
  kind: string;
  status: string;
  machineId: string | null;
  prompt: string | null;
  ownerMessageIds: readonly string[] | null;
  claimedAt: number | null;
  createdAt: number;
  finishedAt: number | null;
  holdReason: string | null;
};

const STEERED_HOLD = 'steer';
const STEER_SENT_HOLD = 'steer_sent';
export const STEER_HOLDS = [STEERED_HOLD, STEER_SENT_HOLD, STEER_WITHDRAW_HOLD];

export { CHIEF_ABANDONED_STEP_MS } from '../oar/turn-provenance.js';

export const CHIEF_TURN_MAX_MS = 30 * 60_000;
export const CHIEF_TURN_STOP_GRACE_MS = 120_000;

export type MachineWakePort = Pick<MachineWakeHub, 'wake'>;

export interface ChiefTurnDeps extends CommitEffects {
  db: Db;
  hub?: TeamStreamHub;
  machineHub?: MachineWakePort;
  convHub?: ConversationStreamHub;
  isCoordinatorThreadActive?: (threadId: string) => boolean | undefined;
}

type CoordinatorInputRow = typeof coordinatorInput.$inferSelect;

function inputToStepRow(
  input: CoordinatorInputRow,
  active: boolean,
  activeClaimedAt: number | null,
): StepRow {
  const claimed = active && input.kind === 'initial';
  return {
    id: input.id,
    buildId: input.threadId,
    kind: 'chief',
    status: claimed ? 'claimed' : 'pending',
    machineId: null,
    prompt: input.content,
    ownerMessageIds: input.ownerMessageIds,
    claimedAt: claimed ? (activeClaimedAt ?? input.createdAt) : null,
    createdAt: input.createdAt,
    finishedAt: null,
    holdReason:
      input.kind === 'steer' ? (input.state === 'consumed' ? STEER_SENT_HOLD : STEERED_HOLD) : null,
  };
}

export function liveChiefSteps(db: Db, threadId: string): StepRow[] {
  return liveCoordinatorInputs(db, threadId).map(({ input, active, claimedAt }) =>
    inputToStepRow(input, active, claimedAt),
  );
}

export function placeWaitedMessagesLast(
  deps: { db: Db; convHub?: ConversationStreamHub },
  threadId: string,
  ownerMessageIds: readonly string[],
): void {
  const waited = deps.db
    .select()
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        inArray(chiefMessage.id, [...ownerMessageIds]),
        eq(chiefMessage.delivery, 'queue'),
      ),
    )
    .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
    .all();
  const newest = deps.db
    .select({ at: max(chiefMessage.createdAt) })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .get()?.at;
  let createdAt = Math.max(nowMs(), newest ?? 0);
  for (const message of waited) {
    createdAt += 1;
    deps.db.update(chiefMessage).set({ createdAt }).where(eq(chiefMessage.id, message.id)).run();
    deps.convHub?.publishMessage(threadId, {
      id: message.id,
      role: message.role,
      content: message.content,
      createdAt,
      projectId: message.projectId,
      clientMessageId: message.clientMessageId,
      origin: message.origin,
    });
  }
}

export function hasRunningChiefTurn(db: Db, threadId: string): boolean {
  return liveChiefSteps(db, threadId).some((row) => row.status === 'claimed');
}

function hasStarted(row: StepRow): boolean {
  return row.claimedAt !== null;
}

const READ_ALREADY = 'message already read by the running turn (Coordinator 已经读到这条了)';

export function hasEarlierLiveChiefStep(db: Db, candidate: StepRow): boolean {
  // Queued turns are `coordinator_input` rows; consumed rows are finished turns,
  // not live claims, so only an earlier *pending* initial turn can block a claim.
  const pending = db
    .select({ stepId: coordinatorInput.stepId })
    .from(coordinatorInput)
    .where(
      and(
        eq(coordinatorInput.threadId, candidate.buildId),
        eq(coordinatorInput.kind, 'initial'),
        eq(coordinatorInput.state, 'pending'),
      ),
    )
    .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
    .all();
  const at = pending.findIndex((row) => row.stepId === candidate.id);
  return at > 0;
}

export function chiefPendingMessages(db: Db, threadId: string): ChiefPendingMessage[] {
  const live = liveChiefSteps(db, threadId);
  const running = live.some((row) => row.status === 'claimed');
  const out: ChiefPendingMessage[] = [];
  live.forEach((row, index) => {
    if (row.status === 'claimed') return;
    if (row.holdReason === STEER_SENT_HOLD) return;
    if (hasStarted(row)) return;
    for (const messageId of stepOwners(row)) {
      const userRow = db
        .select({ id: chiefMessage.id })
        .from(chiefMessage)
        .where(
          and(
            eq(chiefMessage.id, messageId),
            eq(chiefMessage.threadId, threadId),
            eq(chiefMessage.role, 'user'),
          ),
        )
        .get();
      if (userRow === undefined) continue;
      if (row.holdReason === STEERED_HOLD) out.push({ messageId, state: 'steering' });
      else if (row.holdReason !== null || running || index > 0)
        out.push({ messageId, state: 'queued' });
    }
  });
  return out;
}

export function hasQueuedChiefInput(db: Db, threadId: string): boolean {
  return (
    db
      .select({ id: coordinatorInput.id })
      .from(coordinatorInput)
      .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'pending')))
      .limit(1)
      .get() !== undefined
  );
}

export function settleChiefActiveRun(db: Db, threadId: string): void {
  if (!hasQueuedChiefInput(db, threadId)) {
    db.update(chiefThread)
      .set({ activeRun: null, updatedAt: nowMs() })
      .where(eq(chiefThread.id, threadId))
      .run();
    wakeDeferredChiefSchedules(db, threadId);
    return;
  }
  // Strip the finished turn's stepId while keeping queued work visible until next claim.
  const thread = db
    .select({ activeRun: chiefThread.activeRun })
    .from(chiefThread)
    .where(eq(chiefThread.id, threadId))
    .get();
  if (
    thread?.activeRun != null &&
    typeof thread.activeRun === 'object' &&
    'stepId' in thread.activeRun
  ) {
    const phase = getThreadHoldingUpdates(db, threadId) !== null ? 'holding_updates' : 'chief';
    db.update(chiefThread)
      .set({ activeRun: { phase }, updatedAt: nowMs() })
      .where(eq(chiefThread.id, threadId))
      .run();
  }
}

function requireThread(db: Db, teamId: string, threadId: string) {
  const row = db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (!row || row.teamId !== teamId || isChiefSideThreadId(row.id))
    throw new HttpError(404, `chief thread ${threadId}`);
  return row;
}

function requireUserMessage(db: Db, threadId: string, messageId: string) {
  const row = db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.id, messageId), eq(chiefMessage.threadId, threadId)))
    .get();
  if (row?.role !== 'user') throw new HttpError(404, `chief message ${messageId}`);
  return row;
}

export function stepOwners(row: StepRow): string[] {
  return row.ownerMessageIds !== null && row.ownerMessageIds.length > 0
    ? [...row.ownerMessageIds]
    : [row.id];
}

export function waitingStepOf(db: Db, threadId: string, messageId: string): StepRow {
  const row = liveChiefSteps(db, threadId).find(
    (candidate) => !hasStarted(candidate) && stepOwners(candidate).includes(messageId),
  );
  if (row === undefined) {
    throw new HttpError(
      409,
      'chief turn already started (Coordinator 已经开始处理这条了)',
      CHIEF_MESSAGE_READ,
    );
  }
  return row;
}

function releaseInput(db: Db, inputId: string): void {
  // A consumed input already has its mirror receipt; stopping a turn does not
  // unplace it, and the receipt check forbids a released row from keeping an
  // entry id. Only a still-queued input can be released.
  db.update(coordinatorInput)
    .set({ state: 'released', successorStepId: null })
    .where(and(eq(coordinatorInput.id, inputId), eq(coordinatorInput.state, 'pending')))
    .run();
}

export async function withdrawChiefMessage(
  deps: ChiefTurnDeps,
  teamId: string,
  threadId: string,
  messageId: string,
): Promise<{ ok: true }> {
  const thread = requireThread(deps.db, teamId, threadId);
  requireWritableThread(deps.db, thread);
  requireUserMessage(deps.db, threadId, messageId);
  const row = liveChiefSteps(deps.db, threadId).find((live) =>
    stepOwners(live).includes(messageId),
  );
  if (row === undefined) {
    throw new HttpError(409, 'the turn for this message already ended', NOTHING_TO_STOP);
  }
  if (stepOwners(row).length > 1) {
    throw new HttpError(
      409,
      'message was merged with others (这条已经和其他消息合在一起了)',
      CHIEF_MESSAGE_MERGED,
    );
  }
  if (hasStarted(row) || row.holdReason === STEER_SENT_HOLD) {
    throw new HttpError(409, READ_ALREADY, CHIEF_MESSAGE_READ);
  }
  const message = requireUserMessage(deps.db, threadId, messageId);
  deps.db.transaction(() => {
    releaseInput(deps.db, row.id);
    deps.db.delete(chiefMessage).where(eq(chiefMessage.id, messageId)).run();
  });
  settleChiefActiveRun(deps.db, threadId);
  deps.convHub?.publishMessage(threadId, message);
  return { ok: true };
}

export function steerChiefMessage(
  deps: ChiefTurnDeps,
  teamId: string,
  threadId: string,
  messageId: string,
  how: 'steer' | 'interrupt',
): { steered: boolean } {
  const thread = requireThread(deps.db, teamId, threadId);
  requireWritableThread(deps.db, thread);
  requireUserMessage(deps.db, threadId, messageId);
  const live = liveChiefSteps(deps.db, threadId);
  const running = live.find((row) => row.status === 'claimed');
  if (running === undefined) return { steered: false };
  const waiting = live.find((row) => row.id !== running.id && stepOwners(row).includes(messageId));
  if (waiting === undefined) return { steered: false };
  // A newly queued owner turn has to become a steer of the running turn before the
  // runtime's steer drain can see it; `pullCoordinatorInput` only admits `steer` rows.
  steerQueuedCoordinatorTurns(deps.db, threadId, running.id, { messageId, how });
  signalCoordinator(threadId, 'steer');
  return { steered: true };
}

export function addTurnOwnerMessage(db: Db, threadId: string, messageId: string): void {
  const running = liveChiefSteps(db, threadId).find((row) => row.status === 'claimed');
  if (running === undefined) return;
  const input = db.select().from(coordinatorInput).where(eq(coordinatorInput.id, running.id)).get();
  if (input === undefined) return;
  const current = input.ownerMessageIds ?? [];
  if (current.includes(messageId)) return;
  db.update(coordinatorInput)
    .set({ ownerMessageIds: [...current, messageId] })
    .where(eq(coordinatorInput.id, input.id))
    .run();
}

export function steeredMessageScopes(db: Db, running: StepRow): (string | null)[] {
  const native = db
    .select()
    .from(coordinatorInput)
    .where(eq(coordinatorInput.stepId, running.id))
    .all();
  const owners = [
    ...new Set(
      native
        .filter((input) => input.kind === 'steer' && input.state === 'consumed')
        .flatMap((input) => input.ownerMessageIds),
    ),
  ];
  if (owners.length === 0) return [];
  return db
    .select({ projectId: chiefMessage.projectId })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, running.buildId), inArray(chiefMessage.id, owners)))
    .all()
    .map((message) => message.projectId);
}

export function endDeadChiefTurn(
  deps: ChiefTurnDeps,
  teamId: string,
  threadId: string,
  now: number = nowMs(),
): boolean {
  const thread = deps.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (thread === undefined || thread.teamId !== teamId) return false;
  const head = liveChiefSteps(deps.db, threadId).find((row) => row.status === 'claimed');
  if (head === undefined) return false;
  // In-server Coordinator liveness has no step heartbeat: the durable claim time, the thread's
  // last write, the last committed assistant entry and the live stream activity are its signals.
  const lastAssistantAt =
    deps.db
      .select({ createdAt: chiefMessage.createdAt })
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'assistant')))
      .orderBy(desc(chiefMessage.createdAt))
      .get()?.createdAt ?? 0;
  const lastActivityAt = Math.max(
    head.claimedAt ?? head.createdAt,
    thread.updatedAt ?? 0,
    lastAssistantAt,
    deps.convHub?.getLastActivity(threadId)?.at ?? 0,
    deps.convHub?.getLastStreamAt(threadId) ?? 0,
  );
  if (now - lastActivityAt <= DEAD_TURN_MS) return false;
  endChiefStepAsStopped(deps, thread, head, now);
  promoteOrphanedPendingSteers(deps.db, threadId);
  // A dead turn has no live runtime left to settle the claim, so clear it here or the
  // message that triggered this check could never claim a new turn.
  settleChiefActiveRun(deps.db, threadId);
  wakeCoordinator(threadId);
  return true;
}

function chiefTurnToStop(live: StepRow[], messageId: string | undefined): StepRow | undefined {
  const claimed = live.find((row) => row.status === 'claimed');
  if (messageId === undefined) return claimed ?? live.find(hasStarted);
  const named = live.find((row) => stepOwners(row).includes(messageId));
  return claimed === undefined || claimed === named ? named : undefined;
}

export function stopChiefTurn(
  deps: ChiefTurnDeps,
  teamId: string,
  threadId: string,
  messageId?: string,
): { delegated: boolean } {
  const thread = requireThread(deps.db, teamId, threadId);
  const target = chiefTurnToStop(liveChiefSteps(deps.db, threadId), messageId);
  if (target === undefined) {
    if (thread.activeRun == null) {
      throw new HttpError(
        409,
        'no chief turn in flight (Coordinator 当前没有在回复)',
        NOTHING_TO_STOP,
      );
    }
    promoteOrphanedPendingSteers(deps.db, threadId);
    const live = liveChiefSteps(deps.db, threadId);
    const now = nowMs();
    if (messageId !== undefined) {
      const named = live.find((row) => stepOwners(row).includes(messageId));
      if (named !== undefined) {
        endChiefStepAsStopped(deps, thread, named, now);
      } else if (live.length === 0) {
        settleChiefActiveRun(deps.db, threadId);
      }
    } else {
      for (const row of live) {
        endChiefStepAsStopped(deps, thread, row, now);
      }
      releaseAllPendingInputs(deps.db, threadId);
      settleChiefActiveRun(deps.db, threadId);
    }
    deps.hub?.publish(thread.teamId, () => ({ type: 'chief.updated' }));
    return { delegated: false };
  }
  endChiefStepAsStopped(deps, thread, target, nowMs());
  if (deps.isCoordinatorThreadActive?.(threadId) === false) {
    promoteOrphanedPendingSteers(deps.db, threadId);
    if (messageId === undefined) releaseAllPendingInputs(deps.db, threadId);
    settleChiefActiveRun(deps.db, threadId);
    deps.hub?.publish(thread.teamId, () => ({ type: 'chief.updated' }));
    return { delegated: false };
  }
  signalCoordinator(threadId, 'stop');
  return { delegated: false };
}

export function sweepOverlongChiefTurns(
  deps: ChiefTurnDeps,
  now: number = nowMs(),
  sleptSince: (from: number) => number = () => 0,
): void {
  const threads = deps.db.select().from(chiefThread).where(isNotNull(chiefThread.activeRun)).all();
  for (const thread of threads) {
    const head = liveChiefSteps(deps.db, thread.id).find((row) => row.status === 'claimed');
    if (head === undefined) {
      if (deps.isCoordinatorThreadActive?.(thread.id)) continue;
      promoteOrphanedPendingSteers(deps.db, thread.id);
      const hasPendingInput =
        deps.db
          .select({ id: coordinatorInput.id })
          .from(coordinatorInput)
          .where(
            and(eq(coordinatorInput.threadId, thread.id), eq(coordinatorInput.state, 'pending')),
          )
          .limit(1)
          .get() !== undefined;
      if (hasPendingInput) {
        wakeCoordinator(thread.id);
      } else {
        settleChiefActiveRun(deps.db, thread.id);
        deps.hub?.publish(thread.teamId, () => ({ type: 'chief.updated' }));
      }
      continue;
    }
    const claimedAt = head.claimedAt ?? now;
    const awakeMs = now - claimedAt - sleptSince(claimedAt);
    const stopRequestedAt = deps.db
      .select({ createdAt: chiefMessage.createdAt })
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `${CHIEF_STOP_ROW_ID_PREFIX}${head.id}`))
      .get()?.createdAt;
    const stopOverdue =
      stopRequestedAt !== undefined && stopRequestedAt <= now - CHIEF_TURN_STOP_GRACE_MS;
    if (awakeMs > CHIEF_TURN_MAX_MS || stopOverdue) {
      endChiefStepAsStopped(deps, thread, head, now);
      if (!deps.isCoordinatorThreadActive?.(thread.id)) {
        promoteOrphanedPendingSteers(deps.db, thread.id);
        settleChiefActiveRun(deps.db, thread.id);
        wakeCoordinator(thread.id);
        deps.hub?.publish(thread.teamId, () => ({ type: 'chief.updated' }));
      }
    }
  }
}

export function stopAbandonedChiefTurn(
  deps: ChiefTurnDeps,
  thread: typeof chiefThread.$inferSelect,
  head: StepRow,
  now: number,
): void {
  endChiefStepAsStopped(deps, thread, head, now);
}

export function stopProjectChiefTurns(
  deps: ChiefTurnDeps,
  teamId: string,
  projectId: string,
  now: number = nowMs(),
): void {
  const threads = deps.db
    .select()
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.teamId, teamId),
        eq(chiefThread.projectId, projectId),
        includingArchived(),
      ),
    )
    .all();
  for (const thread of threads) {
    const live = liveChiefSteps(deps.db, thread.id);
    for (const row of live) {
      endChiefStepAsStopped(deps, thread, row, now);
    }
  }
}

export function endChiefStepAsStopped(
  deps: ChiefTurnDeps,
  thread: typeof chiefThread.$inferSelect,
  head: StepRow,
  now: number,
  _memoryEditReason?: string,
): void {
  const threadId = thread.id;
  deps.db.transaction(() => {
    releaseInput(deps.db, head.id);
  });
  const anotherTurnClaimed =
    head.status !== 'claimed' &&
    liveChiefSteps(deps.db, threadId).some((row) => row.status === 'claimed');
  // A claimed in-server turn is delegated to the runtime stop signal; keep activeRun pinned
  // until the runtime settles it. Queued inputs are removed immediately and can settle now.
  if (head.status !== 'claimed' && !anotherTurnClaimed) settleChiefActiveRun(deps.db, threadId);
  recordChiefStop(deps, head);
  // Signal after the stop row is committed: a running turn answers the signal by
  // reading `fetchStop`, which looks for this row.
  if (!anotherTurnClaimed) {
    signalCoordinator(threadId, 'stop');
    cancelPendingQuestions(deps, threadId, CHIEF_TURN_END_REASON, {
      includeParked: true,
      cancelKind: 'turn_ended',
    });
  }
  runAfterCommit(deps, 'imTurnFinished', () =>
    imTurnFinished({ ...head, status: 'stopped' }, deps.db),
  );
  void now;
}

export function createdTodoIdOf(content: unknown): string | null {
  if (content === null || typeof content !== 'object') return null;
  const rawCall = (content as { kind?: unknown; call?: Record<string, unknown> }).call;
  if ((content as { kind?: unknown }).kind !== 'toolcall' || rawCall == null) return null;
  if (rawCall.isError === true) return null;
  const call = unwrapCairnToolCall({
    name: typeof rawCall.name === 'string' ? rawCall.name : '',
    arguments: rawCall.arguments,
  });
  if (call.name !== 'create_todo') return null;
  const result = toolResultValue(rawCall.result);
  const id = (result as { id?: unknown } | null)?.id;
  return typeof id === 'string' && id !== '' ? id : null;
}

export const CHIEF_STOP_ROW_ID_PREFIX = 'chief-stop-';

export function recordChiefStop(
  deps: Pick<ChiefTurnDeps, 'db' | 'convHub'>,
  stepRow: StepRow,
): void {
  const { db } = deps;
  const since = stepRow.claimedAt;
  const toolRows =
    since === null
      ? []
      : db
          .select({ content: chiefMessage.content })
          .from(chiefMessage)
          .where(
            and(
              eq(chiefMessage.threadId, stepRow.buildId),
              eq(chiefMessage.role, 'assistant'),
              gt(chiefMessage.createdAt, since - 1),
            ),
          )
          .orderBy(asc(chiefMessage.createdAt))
          .all();
  const todos: ChiefTurnStoppedContent['todos'] = [];
  for (const row of toolRows) {
    const todoId = createdTodoIdOf(row.content);
    if (todoId === null || todos.some((t) => t.id === todoId)) continue;
    const todoRow = db.select().from(todo).where(eq(todo.id, todoId)).get();
    if (todoRow) todos.push({ id: todoRow.id, seq: todoRow.seqNum, title: todoRow.title });
  }
  const content: ChiefTurnStoppedContent = { kind: CHIEF_TURN_STOPPED_KIND, todos };
  const projectRow = db
    .select({ projectId: chiefThread.projectId })
    .from(chiefThread)
    .where(eq(chiefThread.id, stepRow.buildId))
    .get();
  const row = {
    id: `${CHIEF_STOP_ROW_ID_PREFIX}${stepRow.id}`,
    threadId: stepRow.buildId,
    role: 'system' as const,
    content: JSON.stringify(content),
    projectId: projectRow?.projectId ?? null,
    createdAt: nowMs(),
  };
  db.insert(chiefMessage)
    .values(row)
    .onConflictDoUpdate({
      target: chiefMessage.id,
      set: { content: row.content, createdAt: row.createdAt },
    })
    .run();
  deps.convHub?.publishMessage(stepRow.buildId, row);
}
