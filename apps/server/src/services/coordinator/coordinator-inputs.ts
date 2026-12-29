import { WAKE_PROMPT_PREFIX } from '@cairn/shared';
import { and, asc, eq, inArray, like, ne, notInArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, chiefThread, coordinatorInput } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { StepRow } from '../machines/step-row.js';
import type { StepQuota } from '../step-groups/quota.js';
import type { StepSkillInjection } from '../step-groups/skill-injection.js';
import { restrictedTurnKind } from './report-turn.js';

export const STEER_WITHDRAW_HOLD = 'steer_withdraw';

export function formatCoalescedUserMessages(messages: readonly string[]): string {
  const items = messages.map((text) => text.trim()).filter((text) => text.length > 0);
  if (items.length <= 1) return items[0] ?? messages[0] ?? '';
  return items.join('\n\n');
}

export interface StoppedTurn {
  stepId: string;
  requestIds: string[];
}

export type CoordinatorTurnRow = StepRow;
export type CoordinatorInput = typeof coordinatorInput.$inferSelect;

export type CoordinatorTurnSource = {
  id: string;
  stepId: string;
  threadId: string;
  content: string;
  ownerMessageIds: string[];
  createdAt: number;
  state: CoordinatorInput['state'];
};

/**
 * Coordinator turns used to live in the dropped `step` queue. The turn queue is
 * now the live `coordinator_input` table; this maps a queued input onto the
 * step-shaped row that the run-loop and migrated helpers still consume.
 */
export function coordinatorTurnRow(
  input: CoordinatorTurnSource,
  thread: { projectId: string | null } | undefined,
  opts: {
    status?: CoordinatorTurnRow['status'];
    claimedAt?: number | null;
    freshSession?: boolean;
    mcpGrant?: string[] | null;
  } = {},
): CoordinatorTurnRow {
  return {
    id: input.stepId,
    buildId: input.threadId,
    kind: 'chief',
    machineId: null,
    status: opts.status ?? (input.state === 'pending' ? 'pending' : 'done'),
    archiveStop: null,
    stallState: null,
    sessionId: null,
    checkpointCommit: null,
    claimedAt: opts.claimedAt ?? null,
    lastHeartbeatAt: null,
    lastProgressAt: null,
    finishedAt: null,
    prompt: input.content,
    turnOrigin: null,
    promptOrigin: null,
    scopeProjectId: thread?.projectId ?? null,
    ownerMessageIds: input.ownerMessageIds,
    ownerSaid: null,
    byPerson: false,
    freshSession: opts.freshSession ?? false,
    holdReason: null,
    holdUntil: null,
    holdCount: 0,
    claimCount: 0,
    failureCode: null,
    mcpGrant: opts.mcpGrant ?? null,
    claimedRepo: null,
    claimedRepoId: null,
    targetMachineId: null,
    routedFromMachineId: null,
    routedReason: null,
    createdAt: input.createdAt,
  };
}

function turnInputOf(db: Db, stepId: string): CoordinatorInput | undefined {
  return db
    .select()
    .from(coordinatorInput)
    .where(and(eq(coordinatorInput.stepId, stepId), eq(coordinatorInput.kind, 'initial')))
    .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
    .get();
}

export function coordinatorInputs(db: Db, threadId: string): CoordinatorInput[] {
  return db
    .select()
    .from(coordinatorInput)
    .where(eq(coordinatorInput.threadId, threadId))
    .orderBy(sql`rowid`)
    .all();
}

export type LiveCoordinatorInput = {
  input: CoordinatorInput;
  /** True when this row belongs to the turn currently claimed by the in-server runtime. */
  active: boolean;
  /** Durable claim time carried by activeRun for newly claimed turns, when available. */
  claimedAt: number | null;
};

function activeRunField(activeRun: unknown, field: 'stepId' | 'claimedAt'): string | number | null {
  if (activeRun === null || typeof activeRun !== 'object' || !(field in activeRun)) return null;
  const value = (activeRun as { stepId?: unknown; claimedAt?: unknown })[field];
  if (field === 'stepId') return typeof value === 'string' && value !== '' ? value : null;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Reconstructs the live turn queue from `coordinator_input`.
 *
 * Pending rows are queued work. Consumed rows are permanent receipts, not live work by
 * themselves: they only belong to the live surface while `chief_thread.activeRun` still
 * identifies (or, for rows written before activeRun carried a step id, plausibly corresponds
 * to) their producer turn. This distinction is what lets a finished turn release activeRun
 * even though its consumed input receipt remains durable history.
 */
export function liveCoordinatorInputs(db: Db, threadId: string): LiveCoordinatorInput[] {
  const rows = db
    .select()
    .from(coordinatorInput)
    .where(
      and(
        eq(coordinatorInput.threadId, threadId),
        inArray(coordinatorInput.state, ['pending', 'consumed']),
      ),
    )
    .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
    .all();
  if (rows.length === 0) return [];
  const thread = db
    .select({ activeRun: chiefThread.activeRun })
    .from(chiefThread)
    .where(eq(chiefThread.id, threadId))
    .get();
  let activeStepId = activeRunField(thread?.activeRun, 'stepId') as string | null;
  const activeClaimedAt = activeRunField(thread?.activeRun, 'claimedAt') as number | null;
  if (activeStepId === null && thread?.activeRun != null) {
    const initial = rows.filter((row) => row.kind === 'initial');
    const prepared = initial.find((row) => row.state === 'pending' && row.conversationId !== null);
    if (prepared !== undefined) {
      activeStepId = prepared.stepId;
    } else if (!initial.some((row) => row.state === 'pending')) {
      activeStepId = [...initial].reverse().find((row) => row.state === 'consumed')?.stepId ?? null;
    }
  }
  return rows.flatMap((input) => {
    const active = activeStepId !== null && input.stepId === activeStepId;
    if (input.state === 'pending' || (input.state === 'consumed' && active))
      return [{ input, active, claimedAt: active ? activeClaimedAt : null }];
    return [];
  });
}

export function inputRequestId(input: Pick<CoordinatorInput, 'id' | 'attempt'>): string {
  return input.attempt <= 1 ? input.id : `${input.id}#${input.attempt}`;
}

export function inputRequestIds(requestId: string): string[] {
  const { id, attempt } = parseInputRequestId(requestId);
  return Array.from({ length: attempt }, (_, index) => inputRequestId({ id, attempt: index + 1 }));
}

export function parseInputRequestId(requestId: string): { id: string; attempt: number } {
  const hash = requestId.lastIndexOf('#');
  if (hash === -1) return { id: requestId, attempt: 1 };
  const attempt = Number(requestId.slice(hash + 1));
  return Number.isSafeInteger(attempt) && attempt >= 1
    ? { id: requestId.slice(0, hash), attempt }
    : { id: requestId, attempt: 1 };
}

export function stoppedCoordinatorTurns(db: Db, threadId: string): StoppedTurn[] {
  const prefix = 'chief-stop-';
  const stops = db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), like(chiefMessage.id, `${prefix}%`)))
    .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
    .all();
  const out: StoppedTurn[] = [];
  for (const stop of stops) {
    const stepId = stop.id.slice(prefix.length);
    if (stepId === '') continue;
    const inputs = db
      .select()
      .from(coordinatorInput)
      .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.stepId, stepId)))
      .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
      .all();
    const requestIds = inputs
      .filter((input) => input.state === 'consumed')
      .flatMap((input) => inputRequestIds(inputRequestId(input)));
    if (requestIds.length > 0) out.push({ stepId, requestIds });
  }
  return out;
}

export function inputForRequestId(
  db: Db,
  requestId: string,
): { batch: CoordinatorInput | undefined; stale: boolean } {
  const ref = parseInputRequestId(requestId);
  const batch = db.select().from(coordinatorInput).where(eq(coordinatorInput.id, ref.id)).get();
  return { batch, stale: batch !== undefined && batch.attempt !== ref.attempt };
}

export function traceDeliveredSteer(_db: Db, _runningId: string, _waiting: unknown): void {
  // Memory-trace side tables were dropped with the step queue; there is no
  // durable trace to merge.
}

export function queueCoordinatorInput(
  db: Db,
  target: { id: string; buildId: string; ownerMessageIds?: string[] | null },
  waiting: { id: string; buildId: string; ownerMessageIds?: string[] | null },
  content: string,
): void {
  if (waiting.buildId !== target.buildId || waiting.id === target.id) {
    throw new HttpError(409, 'Coordinator steer has no native claimed target');
  }
  const prior = db.select().from(coordinatorInput).where(eq(coordinatorInput.id, waiting.id)).get();
  if (
    prior !== undefined &&
    (prior.stepId !== target.id || prior.threadId !== target.buildId || prior.kind !== 'steer')
  )
    throw new HttpError(409, 'Coordinator batch identity changed');
  db.insert(coordinatorInput)
    .values({
      id: waiting.id,
      threadId: target.buildId,
      stepId: target.id,
      kind: 'steer',
      ownerMessageIds: waiting.ownerMessageIds ?? [],
      content,
      createdAt: nowMs(),
    })
    .onConflictDoNothing()
    .run();
}

/**
 * Retarget queued `initial` turns of a running turn as steers of that turn, so the
 * runtime can barge in on the in-flight generation instead of starting a second
 * turn. The queued turn row itself becomes the steer; no second input row is
 * inserted for the same message.
 */
export function steerQueuedCoordinatorTurns(
  db: Db,
  threadId: string,
  runningStepId: string,
  chosen?: { messageId: string; how: 'steer' | 'interrupt' },
): number {
  return db.transaction(() => {
    const running = turnInputOf(db, runningStepId);
    if (running !== undefined && restrictedTurnKind(db, running.content) !== null) return 0;
    const waitsItsTurn = (owners: readonly string[]) =>
      db
        .select({ id: chiefMessage.id })
        .from(chiefMessage)
        .where(and(inArray(chiefMessage.id, [...owners]), eq(chiefMessage.delivery, 'queue')))
        .limit(1)
        .get() !== undefined;
    const isChosen = (owners: readonly string[]) =>
      chosen !== undefined && owners.includes(chosen.messageId);
    const queued = db
      .select()
      .from(coordinatorInput)
      .where(
        and(
          eq(coordinatorInput.threadId, threadId),
          eq(coordinatorInput.kind, 'initial'),
          eq(coordinatorInput.state, 'pending'),
        ),
      )
      .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
      .all()
      .filter(
        (row) =>
          row.stepId !== runningStepId &&
          (row.ownerMessageIds?.length ?? 0) > 0 &&
          !(row.content ?? '').startsWith(WAKE_PROMPT_PREFIX) &&
          (isChosen(row.ownerMessageIds ?? []) || !waitsItsTurn(row.ownerMessageIds ?? [])),
      );
    for (const row of queued) {
      db.update(coordinatorInput)
        .set({ kind: 'steer', stepId: runningStepId, conversationId: null })
        .where(
          and(
            eq(coordinatorInput.id, row.id),
            eq(coordinatorInput.kind, 'initial'),
            eq(coordinatorInput.state, 'pending'),
          ),
        )
        .run();
      const owners = row.ownerMessageIds ?? [];
      if (owners.length > 0)
        db.update(chiefMessage)
          .set({
            delivery:
              chosen !== undefined && isChosen(owners)
                ? chosen.how
                : sql`case when ${chiefMessage.delivery} = 'interrupt' then 'interrupt' else 'steer' end`,
          })
          .where(inArray(chiefMessage.id, owners))
          .run();
    }
    return queued.length;
  });
}

export function requireCoordinatorConversation(
  _db: Db,
  _threadId: string,
  _conversationId: string,
): void {}

function frozenInitialOwners(
  _db: Db,
  turn: CoordinatorInput,
  _conversationId: string,
  _existingEntryId?: string,
): string[] {
  const owners = turn.ownerMessageIds ?? [];
  return owners.includes(turn.stepId) ? [turn.stepId] : owners;
}

export function prepareCoordinatorInput(
  db: Db,
  stepId: string,
  conversationId: string,
  content: string,
  existingEntryId?: string,
  renew = false,
): CoordinatorInput {
  const queued = db
    .select()
    .from(coordinatorInput)
    .where(and(eq(coordinatorInput.stepId, stepId), eq(coordinatorInput.kind, 'initial')))
    .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
    .all();
  const prior = queued.find((row) => row.conversationId === conversationId);
  const turn = turnInputOf(db, stepId);
  if (turn === undefined) throw new HttpError(409, 'Coordinator input has no native claimed step');
  requireCoordinatorConversation(db, turn.threadId, conversationId);
  const frozen = frozenInitialOwners(db, turn, conversationId, existingEntryId);
  if (prior !== undefined && prior.state === 'consumed' && !renew)
    return { ...prior, id: inputRequestId(prior) };
  if (prior !== undefined && prior.state === 'pending') {
    db.update(coordinatorInput)
      .set({ content, ownerMessageIds: frozen })
      .where(eq(coordinatorInput.id, prior.id))
      .run();
    return { ...prior, content, ownerMessageIds: frozen, id: inputRequestId(prior) };
  }
  if (prior === undefined) {
    const unbound = queued.find((row) => row.state === 'pending' && row.conversationId === null);
    if (unbound !== undefined) {
      // The queued turn row is the turn itself; bind it to the conversation and
      // carry the prepared instruction (history marker, turn sections) instead of
      // inserting a second `initial` row for the same step.
      const canonicalId =
        unbound.id === stepId ||
        db.select().from(coordinatorInput).where(eq(coordinatorInput.id, stepId)).get() !==
          undefined
          ? unbound.id
          : stepId;
      db.update(coordinatorInput)
        .set({ id: canonicalId, conversationId, content, ownerMessageIds: frozen })
        .where(eq(coordinatorInput.id, unbound.id))
        .run();
      const bound = {
        ...unbound,
        id: canonicalId,
        conversationId,
        content,
        ownerMessageIds: frozen,
      };
      return { ...bound, id: inputRequestId(bound) };
    }
  }
  if (prior !== undefined) {
    const renewed: CoordinatorInput = {
      ...prior,
      attempt: prior.attempt + 1,
      ownerMessageIds: frozen,
      content,
      state: 'pending',
      entryId: null,
      successorStepId: null,
      createdAt: nowMs(),
    };
    db.update(coordinatorInput)
      .set({
        attempt: renewed.attempt,
        ownerMessageIds: renewed.ownerMessageIds,
        content: renewed.content,
        state: renewed.state,
        entryId: renewed.entryId,
        successorStepId: renewed.successorStepId,
        createdAt: renewed.createdAt,
      })
      .where(eq(coordinatorInput.id, prior.id))
      .run();
    return { ...renewed, id: inputRequestId(renewed) };
  }
  const input: CoordinatorInput = {
    id:
      db.select().from(coordinatorInput).where(eq(coordinatorInput.id, stepId)).get() === undefined
        ? stepId
        : newRecordId(),
    threadId: turn.threadId,
    stepId,
    kind: 'initial',
    ownerMessageIds: frozen,
    content,
    conversationId,
    state: 'pending',
    attempt: 1,
    entryId: null,
    successorStepId: null,
    createdAt: nowMs(),
  };
  db.insert(coordinatorInput).values(input).run();
  return { ...input, id: inputRequestId(input) };
}

export function pullCoordinatorInput(
  db: Db,
  stepId: string,
  conversationId?: string,
  admittedRequestIds: readonly string[] = [],
): CoordinatorInput | null {
  const target =
    turnInputOf(db, stepId) ??
    db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.stepId, stepId))
      .orderBy(sql`rowid`)
      .get();
  if (target === undefined) return null;
  const bound = conversationId ?? target.conversationId ?? target.threadId;
  for (const id of admittedRequestIds) {
    const admitted = inputForRequestId(db, id).batch;
    if (
      admitted?.stepId !== stepId ||
      admitted.conversationId !== bound ||
      admitted.kind !== 'steer'
    )
      throw new HttpError(409, 'Invalid Coordinator admission exclusion');
  }

  const batch = db
    .select()
    .from(coordinatorInput)
    .where(
      and(
        eq(coordinatorInput.stepId, stepId),
        eq(coordinatorInput.kind, 'steer'),
        eq(coordinatorInput.state, 'pending'),
        admittedRequestIds.length === 0
          ? undefined
          : notInArray(coordinatorInput.id, [...admittedRequestIds]),
      ),
    )
    .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
    .get();
  if (batch === undefined) return null;
  if (batch.conversationId !== null && batch.conversationId !== bound)
    throw new HttpError(409, 'Coordinator steer is bound to a different conversation');
  db.update(coordinatorInput)
    .set({ conversationId: bound })
    .where(eq(coordinatorInput.id, batch.id))
    .run();
  return { ...batch, conversationId: bound };
}

export function consumeCoordinatorInput(
  db: Db,
  requestId: string,
  conversationId?: string,
  entryId?: string,
): { retired: (CoordinatorTurnRow & StepQuota & StepSkillInjection) | undefined } {
  const unchanged: { retired: (CoordinatorTurnRow & StepQuota & StepSkillInjection) | undefined } =
    { retired: undefined };
  const { batch, stale } = inputForRequestId(db, requestId);
  if (batch === undefined || stale) return unchanged;
  if (
    entryId !== undefined &&
    (!Number.isSafeInteger(Number(entryId)) ||
      Number(entryId) < 1 ||
      (conversationId !== undefined && batch.conversationId !== conversationId))
  )
    throw new HttpError(409, 'Invalid Coordinator consumption receipt');
  if (batch.state === 'consumed') {
    if (entryId !== undefined && batch.entryId !== entryId)
      throw new HttpError(409, 'Coordinator input already has a different receipt');
    return unchanged;
  }
  // A receipt only confirms work the runtime already accepted, so it must be idempotent.
  // The server's own teardown (`releasePendingInitialInputs`, `releaseCoordinatorInput`)
  // can release a still-pending row while that confirmation is in flight; failing the
  // whole turn on the late receipt throws away an answer the model already produced and
  // settles the turn as failed. Absorb it and leave the released row exactly as it is.
  if (batch.state !== 'pending') return unchanged;
  db.transaction(() => {
    const owners: string[] = [];
    for (const id of batch.ownerMessageIds) {
      const source = db
        .select()
        .from(chiefMessage)
        .where(and(eq(chiefMessage.id, id), eq(chiefMessage.threadId, batch.threadId)))
        .get();
      if (source === undefined) continue;
      owners.push(id);
    }
    const producer = turnInputOf(db, batch.stepId);
    if (producer !== undefined && owners.length > 0)
      db.update(coordinatorInput)
        .set({ ownerMessageIds: [...new Set([...(producer.ownerMessageIds ?? []), ...owners])] })
        .where(eq(coordinatorInput.id, producer.id))
        .run();
    db.update(coordinatorInput)
      .set({ state: 'consumed', entryId: entryId ?? requestId })
      .where(eq(coordinatorInput.id, batch.id))
      .run();
  });
  return unchanged;
}

export function releaseCoordinatorInput(
  db: Db,
  requestId: string,
  conversationId: string | null,
): void {
  const { batch, stale } = inputForRequestId(db, requestId);
  if (batch === undefined || stale || batch.state !== 'pending') return;
  if (batch.conversationId !== conversationId)
    throw new HttpError(409, 'Coordinator input release has the wrong conversation');
  if (conversationId !== null) requireCoordinatorConversation(db, batch.threadId, conversationId);
  db.transaction(() => {
    let successorStepId: string | null = null;
    if (batch.kind === 'steer') {
      const surviving = batch.ownerMessageIds.filter(
        (id) =>
          db
            .select()
            .from(chiefMessage)
            .where(and(eq(chiefMessage.id, id), eq(chiefMessage.threadId, batch.threadId)))
            .get() !== undefined,
      );
      if (surviving.length > 0) {
        db.update(chiefMessage)
          .set({ delivery: 'steer_missed' })
          .where(inArray(chiefMessage.id, surviving))
          .run();
        successorStepId = newRecordId();
        db.insert(coordinatorInput)
          .values({
            id: newRecordId(),
            threadId: batch.threadId,
            stepId: successorStepId,
            kind: 'initial',
            ownerMessageIds: surviving,
            content: batch.content,
            conversationId: batch.conversationId,
            state: 'pending',
            attempt: 1,
            entryId: null,
            successorStepId: null,
            createdAt: batch.createdAt,
          })
          .run();
      }
    }
    db.update(coordinatorInput)
      .set({ state: 'released', successorStepId })
      .where(eq(coordinatorInput.id, batch.id))
      .run();
  });
}

/**
 * Terminates any still-pending initial input for a claimed in-server turn that
 * failed or aborted early before the runtime settled its receipts, preventing
 * `drain()` from re-claiming the same row in a tight loop.
 */
export function releasePendingInitialInputs(db: Db, stepId: string): number {
  return db
    .update(coordinatorInput)
    .set({ state: 'released' })
    .where(
      and(
        eq(coordinatorInput.stepId, stepId),
        eq(coordinatorInput.kind, 'initial'),
        eq(coordinatorInput.state, 'pending'),
      ),
    )
    .run().changes;
}

function promotePendingSteerRows(db: Db, rows: readonly CoordinatorInput[]): number {
  for (const row of rows) {
    db.update(coordinatorInput)
      .set({ kind: 'initial', stepId: row.id, conversationId: null })
      .where(and(eq(coordinatorInput.id, row.id), eq(coordinatorInput.kind, 'steer')))
      .run();
    const owners = row.ownerMessageIds ?? [];
    if (owners.length > 0)
      db.update(chiefMessage).set({ delivery: null }).where(inArray(chiefMessage.id, owners)).run();
  }
  return rows.length;
}

/**
 * Turns a queued steer whose target turn ended without delivering it (a mail wake
 * never consumes steers) back into its own queued turn, so the next drain claims
 * and runs it on the restored conversation.
 */
export function promoteUndeliveredSteers(db: Db, threadId: string, finishedStepId: string): number {
  return db.transaction(() => {
    const rows = db
      .select()
      .from(coordinatorInput)
      .where(
        and(
          eq(coordinatorInput.threadId, threadId),
          eq(coordinatorInput.stepId, finishedStepId),
          eq(coordinatorInput.kind, 'steer'),
          eq(coordinatorInput.state, 'pending'),
        ),
      )
      .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
      .all();
    return promotePendingSteerRows(db, rows);
  });
}

export function promoteOrphanedPendingSteers(
  db: Db,
  threadId: string,
  activeStepId?: string | null,
): number {
  return db.transaction(() => {
    const conditions = [
      eq(coordinatorInput.threadId, threadId),
      eq(coordinatorInput.kind, 'steer'),
      eq(coordinatorInput.state, 'pending'),
    ];
    if (activeStepId !== undefined && activeStepId !== null) {
      conditions.push(ne(coordinatorInput.stepId, activeStepId));
    }
    const rows = db
      .select()
      .from(coordinatorInput)
      .where(and(...conditions))
      .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
      .all();
    return promotePendingSteerRows(db, rows);
  });
}

export function releaseAllPendingInputs(db: Db, threadId: string): number {
  return db
    .update(coordinatorInput)
    .set({ state: 'released' })
    .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.state, 'pending')))
    .run().changes;
}

export function coordinatorInputIsLive(db: Db, requestId: string): boolean | undefined {
  const { batch, stale } = inputForRequestId(db, requestId);
  if (batch === undefined) return undefined;
  if (stale) return false;
  return batch.state !== 'released';
}
