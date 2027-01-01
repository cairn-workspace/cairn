import type { NeedsYouReason } from '@cairn/shared';
import { and, asc, eq, inArray, isNull, ne, or, sql, TransactionRollbackError } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { CommitEffects } from '../db/commit-effects.js';
import { coordinatorInput, dueEvent, todo } from '../db/schema.js';
import { notifyOwnership } from '../integrations/notifications/notifications.js';
import type { VapidKeys } from '../integrations/notifications/push.js';
import { nowMs } from '../lib/ids.js';
import type { ChiefDeps } from '../runtime/coordinator/coordinator-store.js';
import { settleChiefActiveRun } from '../runtime/coordinator/coordinator-turns.js';
import { enqueueOwnershipWake } from '../runtime/coordinator/service.js';
import { isTodoWatched } from '../runtime/coordinator/watched-todo.js';
import { getTodo } from '../runtime/tasks/todo-read.js';
import {
  adoptWakeStepId,
  COORDINATOR_TURN_DEADLINE_MS,
  OWNED_CANDIDATE,
  OWNERSHIP_HANDOFF_KIND,
  ownershipHandoffEventId,
  ownershipOf,
} from './owner-state.js';

export {
  type Ownership,
  ownershipHandoffEventId,
  ownershipsOf,
  sectionOf,
  TASKS_RECENT_MS,
} from './owner-state.js';

type TodoRow = typeof todo.$inferSelect;

export interface OwnerDeps extends ChiefDeps, CommitEffects {
  vapidKeys?: VapidKeys | null;
}

const NOBODY = 'none';

/** The Coordinator tells the owner about a task it follows; `handoff` means that it did not. */
function notifyOwner(deps: OwnerDeps, row: TodoRow, reason: NeedsYouReason): void {
  if (reason !== 'handoff' && isTodoWatched(deps.db, row.teamId, row.id)) return;
  notifyOwnership(deps, row, reason);
}

function claimCheckpoint(db: Db, row: TodoRow, owner: string, workKey: string): boolean {
  const unchanged =
    row.lastNotifiedOwner === null
      ? isNull(todo.lastNotifiedOwner)
      : and(
          eq(todo.lastNotifiedOwner, row.lastNotifiedOwner),
          row.lastNotifiedWork === null
            ? isNull(todo.lastNotifiedWork)
            : eq(todo.lastNotifiedWork, row.lastNotifiedWork),
        );
  return (
    db
      .update(todo)
      .set({ lastNotifiedOwner: owner, lastNotifiedWork: workKey })
      .where(and(eq(todo.id, row.id), unchanged))
      .run().changes === 1
  );
}

/** The queued wake is itself the turn: an `initial` coordinator input with a watch provenance. */
function ownershipWakeInput(
  db: Db,
  stepId: string,
): typeof coordinatorInput.$inferSelect | undefined {
  return db
    .select()
    .from(coordinatorInput)
    .where(and(eq(coordinatorInput.stepId, stepId), eq(coordinatorInput.kind, 'initial')))
    .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
    .get();
}

function cancelUnstartedWake(deps: OwnerDeps, row: TodoRow): void {
  if (row.coordinatorTurn === null) return;
  const stepId = row.coordinatorTurn.stepId;
  const wake = ownershipWakeInput(deps.db, stepId);
  if (wake === undefined || wake.state !== 'pending' || wake.conversationId !== null) return;
  deps.db.transaction(() => {
    deps.db
      .update(coordinatorInput)
      .set({ state: 'released', conversationId: null, successorStepId: null })
      .where(
        and(
          eq(coordinatorInput.id, wake.id),
          eq(coordinatorInput.state, 'pending'),
          isNull(coordinatorInput.conversationId),
        ),
      )
      .run();
    deps.db
      .delete(dueEvent)
      .where(eq(dueEvent.id, ownershipHandoffEventId(stepId)))
      .run();
  });
  settleChiefActiveRun(deps.db, wake.threadId);
  const record = getTodo(deps, row.id);
  if (record !== null) deps.hub.publishTodoDoc(record.teamId, record);
}

function wakeTurnIntact(db: Db, row: TodoRow, workKey: string): boolean {
  const turn = row.coordinatorTurn;
  if (turn === null || turn.workKey !== workKey) return false;
  const wake = ownershipWakeInput(db, turn.stepId);
  if (wake === undefined || wake.state === 'released') return false;
  return (
    db
      .select({ id: dueEvent.id })
      .from(dueEvent)
      .where(eq(dueEvent.id, ownershipHandoffEventId(turn.stepId)))
      .get() !== undefined
  );
}

function reconcileRow(
  deps: OwnerDeps,
  row: TodoRow,
  options?: { adoptedWakeStepId?: string; skipOwnerNotify?: boolean },
): void {
  const ownership = ownershipOf(deps.db, row);
  const owner = ownership?.owner ?? NOBODY;
  const workKey = ownership?.workKey ?? '';
  const checkpointMatch = row.lastNotifiedOwner === owner && row.lastNotifiedWork === workKey;
  if (checkpointMatch && ownership?.reason === 'question') {
    return;
  }
  if (checkpointMatch && (owner !== 'coordinator' || wakeTurnIntact(deps.db, row, workKey))) return;
  if (ownership?.owner === 'coordinator') {
    try {
      deps.db.transaction((tx) => {
        if (!claimCheckpoint(deps.db, row, owner, workKey)) return tx.rollback();
        const adopted = adoptWakeStepId(deps.db, row, ownership.reason);
        const stepId =
          options?.adoptedWakeStepId ??
          adopted ??
          enqueueOwnershipWake(deps, row, ownership.reason);
        if (stepId === null) return tx.rollback();
        deps.db
          .update(todo)
          .set({ coordinatorTurn: { stepId, workKey } })
          .where(eq(todo.id, row.id))
          .run();
        // Anchor the handoff budget to the wake input's own creation time so a rescheduled
        // wake cannot extend the original 30-minute deadline.
        const queued = ownershipWakeInput(deps.db, stepId);
        deps.db
          .insert(dueEvent)
          .values({
            id: ownershipHandoffEventId(stepId),
            kind: OWNERSHIP_HANDOFF_KIND,
            dueAt: (queued?.createdAt ?? nowMs()) + COORDINATOR_TURN_DEADLINE_MS,
          })
          .onConflictDoNothing()
          .run();
        return stepId;
      });
    } catch (err) {
      if (err instanceof TransactionRollbackError) return;
      throw err;
    }
  } else if (!claimCheckpoint(deps.db, row, owner, workKey)) return;
  if (row.lastNotifiedOwner !== owner) {
    const record = getTodo(deps, row.id);
    if (record !== null) deps.hub.publishTodoDoc(record.teamId, record);
  }
  if (ownership === null || ownership.owner !== 'owner') return;
  if (ownership.reason === 'handoff') cancelUnstartedWake(deps, row);
  if (ownership.reason === 'question') {
    if (row.coordinatorTurn?.workKey.startsWith('question:') === true) {
      cancelUnstartedWake(deps, row);
    }
    if (ownership.workKey.startsWith('needs_input:') && options?.skipOwnerNotify !== true) {
      notifyOwner(deps, row, 'confirm');
    }
    return;
  }
  notifyOwner(deps, row, ownership.reason);
}

export function handoffUnclaimedOwnershipWake(
  deps: OwnerDeps,
  stepId: string,
  now: number,
): number | null {
  const wake = ownershipWakeInput(deps.db, stepId);
  if (wake === undefined || wake.state !== 'pending') return null;
  const dueAt = wake.createdAt + COORDINATOR_TURN_DEADLINE_MS;
  if (now < dueAt) return dueAt;
  const row = deps.db
    .select()
    .from(todo)
    .where(
      and(
        sql`json_extract(${todo.coordinatorTurn}, '$.stepId') = ${stepId}`,
        isNull(todo.archivedAt),
      ),
    )
    .get();
  if (row?.coordinatorTurn?.stepId !== stepId) return null;
  const current = deps.db.select().from(todo).where(eq(todo.id, row.id)).get();
  if (current === undefined) return null;
  const decided = ownershipOf(deps.db, current, now);
  if (decided?.owner !== 'owner' || decided.reason !== 'handoff') return null;
  const fresh = deps.db.select().from(todo).where(eq(todo.id, current.id)).get();
  if (fresh === undefined) return null;
  cancelUnstartedWake(deps, fresh);
  reconcileRow(deps, fresh);
  return null;
}

export function seedOwnerCheckpoints(db: Db): number {
  const rows = db
    .select()
    .from(todo)
    .where(and(isNull(todo.lastNotifiedOwner), isNull(todo.archivedAt)))
    .all();
  for (const row of rows) {
    const ownership = ownershipOf(db, row);
    db.update(todo)
      .set({
        lastNotifiedOwner: ownership?.owner ?? NOBODY,
        lastNotifiedWork: ownership?.workKey ?? '',
      })
      .where(and(eq(todo.id, row.id), isNull(todo.lastNotifiedOwner)))
      .run();
  }
  return rows.length;
}

export function reconcileOwners(
  deps: OwnerDeps,
  todoIds?: readonly string[],
  options?: { adoptedWakeStepId?: string; skipOwnerNotify?: boolean },
): void {
  const rows = deps.db
    .select()
    .from(todo)
    .where(
      todoIds === undefined
        ? and(
            or(OWNED_CANDIDATE, ne(todo.lastNotifiedOwner, NOBODY), isNull(todo.lastNotifiedOwner)),
            isNull(todo.archivedAt),
          )
        : inArray(todo.id, [...todoIds]),
    )
    .all();
  for (const row of rows) reconcileRow(deps, row, options);
}
