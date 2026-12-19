import type { ActiveRun, ChiefThread } from '@cairn/shared';
import { isChiefSideThreadId } from '@cairn/shared';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, chiefThread, coordinatorInput, imTurnOrigin } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { ChiefDeps } from '../chief-store.js';
import { wakeCoordinator } from '../coordinator-context.js';
import { foldWatchWakes, isWatchWake } from '../oar-worker-wake-coalesce.js';
import { getChiefThread, requireUnarchivedProject, requireWritableThread } from './helpers.js';
import { toLiveChiefThreadRecord } from './status.js';

export const TURN_ERROR_ID_PREFIX = 'chief-err-';

interface FailedTurn {
  readonly stepId: string;
  readonly content: string;
  readonly ownerMessageIds: readonly string[];
  readonly projectId: string | null;
}

interface RequeuedTurn {
  readonly content: string;
  readonly ownerMessageIds: readonly string[];
  readonly fromStepIds: readonly string[];
}

function turnText(db: Db, stepId: string, initial: string): string {
  const steers = db
    .select({ content: coordinatorInput.content })
    .from(coordinatorInput)
    .where(
      and(
        eq(coordinatorInput.stepId, stepId),
        eq(coordinatorInput.kind, 'steer'),
        eq(coordinatorInput.state, 'consumed'),
      ),
    )
    .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
    .all();
  return [initial, ...steers.map((steer) => steer.content)].join('\n\n');
}

export function failedTurnsSinceLastRun(db: Db, threadId: string): FailedTurn[] {
  const inputs = db
    .select()
    .from(coordinatorInput)
    .where(and(eq(coordinatorInput.threadId, threadId), eq(coordinatorInput.kind, 'initial')))
    .orderBy(desc(coordinatorInput.createdAt), sql`rowid desc`)
    .all();
  const failed: FailedTurn[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    if (seen.has(input.stepId)) continue;
    seen.add(input.stepId);
    if (input.state === 'pending') return [];
    const error = db
      .select({ projectId: chiefMessage.projectId })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.id, `${TURN_ERROR_ID_PREFIX}${input.stepId}`),
          eq(chiefMessage.threadId, threadId),
        ),
      )
      .get();
    if (error === undefined) {
      if (input.state === 'released') continue;
      break;
    }
    failed.unshift({
      stepId: input.stepId,
      content: turnText(db, input.stepId, input.content),
      ownerMessageIds: input.ownerMessageIds,
      projectId: error.projectId,
    });
  }
  return failed;
}

function requeuedTurns(failed: readonly FailedTurn[]): RequeuedTurn[] {
  const wakes = failed.filter(
    (turn) => turn.ownerMessageIds.length === 0 && isWatchWake(turn.content),
  );
  const folded = wakes.length > 1 ? foldWatchWakes(wakes.map((turn) => turn.content)) : null;
  const out: RequeuedTurn[] = [];
  for (const turn of failed) {
    if (folded !== null && wakes.includes(turn)) {
      if (turn === wakes[0]) {
        out.push({
          content: folded,
          ownerMessageIds: [],
          fromStepIds: wakes.map((wake) => wake.stepId),
        });
      }
      continue;
    }
    out.push({
      content: turn.content,
      ownerMessageIds: turn.ownerMessageIds,
      fromStepIds: [turn.stepId],
    });
  }
  return out;
}

function carryTurnOrigin(db: Db, fromStepIds: readonly string[], stepId: string): void {
  const origins = db
    .select()
    .from(imTurnOrigin)
    .where(inArray(imTurnOrigin.stepId, [...fromStepIds]))
    .all();
  const first = origins[0];
  if (first === undefined) return;
  const sameChat = origins.every(
    (origin) =>
      origin.connId === first.connId &&
      origin.chatKey === first.chatKey &&
      origin.senderId === first.senderId,
  );
  if (!sameChat) return;
  db.insert(imTurnOrigin)
    .values({ ...first, stepId, createdAt: nowMs() })
    .onConflictDoNothing()
    .run();
}

export function retryFailedChiefTurns(
  deps: ChiefDeps,
  teamId: string,
  threadId: string,
): { retried: number; thread: ChiefThread } {
  const result = deps.db.transaction((tx) => {
    const threadRow = getChiefThread({ db: tx }, threadId);
    if (!threadRow || threadRow.teamId !== teamId || isChiefSideThreadId(threadRow.id)) {
      throw new HttpError(404, `chief thread ${threadId}`);
    }
    requireWritableThread(threadRow);
    if (threadRow.activeRun !== null) {
      throw new HttpError(409, 'chief thread turn in flight');
    }
    const failed = failedTurnsSinceLastRun(tx, threadId);
    if (failed.length === 0) {
      throw new HttpError(409, 'no failed Coordinator turn to retry', 'conflict');
    }
    for (const turn of failed) {
      if (turn.projectId !== null) requireUnarchivedProject(tx, turn.projectId);
    }
    const now = nowMs();
    requeuedTurns(failed).forEach((turn, index) => {
      const stepId = newRecordId();
      tx.insert(coordinatorInput)
        .values({
          id: stepId,
          threadId,
          stepId,
          kind: 'initial',
          ownerMessageIds: [...turn.ownerMessageIds],
          content: turn.content,
          conversationId: null,
          state: 'pending',
          attempt: 1,
          entryId: null,
          successorStepId: null,
          createdAt: now + index,
        })
        .run();
      carryTurnOrigin(tx, turn.fromStepIds, stepId);
      if (turn.ownerMessageIds.length > 0) {
        tx.update(chiefMessage)
          .set({ delivery: null })
          .where(inArray(chiefMessage.id, [...turn.ownerMessageIds]))
          .run();
      }
    });
    tx.delete(chiefMessage)
      .where(
        inArray(
          chiefMessage.id,
          failed.map((turn) => `${TURN_ERROR_ID_PREFIX}${turn.stepId}`),
        ),
      )
      .run();
    tx.update(chiefThread)
      .set({ activeRun: { phase: 'chief' } satisfies ActiveRun, updatedAt: now })
      .where(eq(chiefThread.id, threadId))
      .run();
    const fresh = getChiefThread({ db: tx }, threadId);
    if (!fresh) throw new Error('chief thread missing after retry');
    return { retried: failed.length, thread: toLiveChiefThreadRecord(tx, teamId, fresh) };
  });
  deps.hub.publish(teamId, () => ({ type: 'chief.updated' }));
  wakeCoordinator(threadId);
  return result;
}
