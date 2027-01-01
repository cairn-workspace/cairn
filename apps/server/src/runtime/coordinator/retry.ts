import type { ActiveRun, ChiefThread } from '@cairn/shared';
import { isChiefSideThreadId, TURN_ERROR_ID_PREFIX } from '@cairn/shared';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, chiefThread, coordinatorInput, imTurnOrigin } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { LATE_RETRY_NOTE } from '../../prompts/cut-off-turn.js';
import {
  foldWatchWakes,
  isWatchWake,
  watchWakeProvenances,
  withoutWatchBlocks,
} from '../../runtime/oar/oar-worker-wake-coalesce.js';
import { wakeCoordinator } from './coordinator-context.js';
import { askQuestionContentOf } from './coordinator-question-store.js';
import { CHIEF_MSG_ID_PREFIX } from './coordinator-rows.js';
import type { ChiefDeps } from './coordinator-store.js';
import { consumedSteers } from './cut-off-turn.js';
import {
  getChiefThread,
  requireUnarchivedProject,
  requireWritableThread,
  turnErrorRecordOf,
} from './helpers.js';
import {
  formatResumedAskUserPrompt,
  hotHoldAnsweredCoordinatorCardsForStep,
} from './settled-worker-decisions.js';
import { toLiveChiefThreadRecord } from './status.js';

export { TURN_ERROR_ID_PREFIX };

interface FailedTurn {
  readonly stepId: string;
  readonly initialContent: string;
  readonly steerContents: readonly string[];
  readonly content: string;
  readonly ownerMessageIds: readonly string[];
  readonly projectId: string | null;
}

interface RequeuedTurn {
  readonly content: string;
  readonly ownerMessageIds: readonly string[];
  readonly fromStepIds: readonly string[];
}

export function failedTurnsSinceLastRun(
  db: Db,
  threadId: string,
  opts: { endedStepId?: string; onLaterTurn?: (content: string) => void } = {},
): FailedTurn[] {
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
    if (input.stepId === opts.endedStepId) continue;
    if (input.state === 'pending') {
      if (opts.endedStepId !== undefined) continue;
      return [];
    }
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
      if (opts.onLaterTurn === undefined || failed.length > 0) break;
      opts.onLaterTurn(input.content);
      continue;
    }
    const steers = consumedSteers(db, input.stepId);
    const hotHold = hotHoldAnsweredCoordinatorCardsForStep(db, threadId, input.stepId);
    const baseContent = hotHold.length > 0 ? formatResumedAskUserPrompt(hotHold) : input.content;
    const ownerMessageIds = [...new Set([...input.ownerMessageIds, ...steers.ownerMessageIds])];
    failed.unshift({
      stepId: input.stepId,
      initialContent: baseContent,
      steerContents: steers.contents,
      content: [baseContent, ...steers.contents].join('\n\n'),
      ownerMessageIds,
      projectId: error.projectId,
    });
  }
  return failed;
}

/**
 * The newest failed turns with everything that ran after them stepped over, so an owner who wrote
 * again before pressing Retry can still retry them. Each carries a note that newer work ran since,
 * and a worker update that a later turn already handled is left out.
 */
function failedTurnsBehindLaterRuns(db: Db, threadId: string): FailedTurn[] {
  const covered = new Set<string>();
  const failed = failedTurnsSinceLastRun(db, threadId, {
    onLaterTurn: (content) => {
      for (const provenance of watchWakeProvenances(content)) covered.add(provenance);
    },
  });
  return failed.map((turn) => {
    const initialContent = isWatchWake(turn.initialContent)
      ? (withoutWatchBlocks(turn.initialContent, covered) ?? '')
      : turn.initialContent;
    const parts = [initialContent, ...turn.steerContents].filter((part) => part !== '');
    const late = { ...turn, initialContent, content: parts.join('\n\n') };
    return late.content === '' || isPureWatchWake(late) || late.content.endsWith(LATE_RETRY_NOTE)
      ? late
      : { ...late, content: `${late.content}\n\n${LATE_RETRY_NOTE}` };
  });
}

function requeuedTurns(failed: readonly FailedTurn[]): RequeuedTurn[] {
  const wakes = failed.filter(
    (turn) =>
      turn.ownerMessageIds.length === 0 &&
      turn.steerContents.length === 0 &&
      isWatchWake(turn.content),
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

function queueTurns(db: Db, threadId: string, turns: readonly RequeuedTurn[], now: number): void {
  turns.forEach((turn, index) => {
    const stepId = newRecordId();
    db.insert(coordinatorInput)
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
    carryTurnOrigin(db, turn.fromStepIds, stepId);
    if (turn.ownerMessageIds.length > 0) {
      db.update(chiefMessage)
        .set({ delivery: null })
        .where(inArray(chiefMessage.id, [...turn.ownerMessageIds]))
        .run();
    }
  });
}

function deleteTurnErrors(db: Db, threadId: string, failed: readonly FailedTurn[]): void {
  if (failed.length === 0) return;
  db.delete(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        inArray(
          chiefMessage.id,
          failed.map((turn) => `${TURN_ERROR_ID_PREFIX}${turn.stepId}`),
        ),
      ),
    )
    .run();
}

function isPureWatchWake(turn: FailedTurn): boolean {
  return (
    turn.ownerMessageIds.length === 0 &&
    turn.steerContents.length === 0 &&
    isWatchWake(turn.initialContent)
  );
}

function watchWakeAlreadyDelivered(db: Db, threadId: string, stepId: string): boolean {
  const rows = db
    .select({ id: chiefMessage.id, content: chiefMessage.content })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'assistant')))
    .all();
  const replyId = `${CHIEF_MSG_ID_PREFIX}${stepId}`;
  const segPrefix = `${replyId}-seg-`;
  for (const row of rows) {
    if (row.id === replyId || row.id.startsWith(segPrefix)) return true;
    const card = askQuestionContentOf(row.content);
    if (
      card !== null &&
      (card.status === 'pending' || card.status === 'answered') &&
      (card.askedFor ?? []).includes(stepId)
    ) {
      return true;
    }
  }
  return false;
}

export function requeueMissedWorkerWakes(db: Db, threadId: string, endedStepId: string): number {
  const missed = failedTurnsSinceLastRun(db, threadId, { endedStepId }).filter((turn) =>
    isWatchWake(turn.initialContent),
  );
  if (missed.length === 0) return 0;
  const delivered = missed.filter(
    (turn) => isPureWatchWake(turn) && watchWakeAlreadyDelivered(db, threadId, turn.stepId),
  );
  const undelivered = missed.filter((turn) => !delivered.includes(turn));
  const ended = db
    .select({ content: coordinatorInput.content })
    .from(coordinatorInput)
    .where(and(eq(coordinatorInput.stepId, endedStepId), eq(coordinatorInput.kind, 'initial')))
    .get();
  const covered = new Set(watchWakeProvenances(ended?.content ?? ''));
  const unseen = undelivered.flatMap((turn) => {
    const content = withoutWatchBlocks(turn.initialContent, covered);
    return content === null
      ? []
      : [
          {
            ...turn,
            content,
            steerContents: [] as readonly string[],
            ownerMessageIds: [] as readonly string[],
          },
        ];
  });
  const pureWatchOnly = undelivered.filter(
    (turn) => turn.ownerMessageIds.length === 0 && turn.steerContents.length === 0,
  );
  const requeued = unseen.length === 0 ? [] : requeuedTurns(unseen);
  const now = nowMs();
  queueTurns(db, threadId, requeued, now);
  deleteTurnErrors(db, threadId, [...pureWatchOnly, ...delivered]);
  return requeued.length;
}

export function requeueParkedTurnsAhead(db: Db, threadId: string, headStepId: string): number {
  const parked = failedTurnsSinceLastRun(db, threadId, { endedStepId: headStepId }).filter(
    (turn) => turnErrorRecordOf(db, turn.stepId)?.error.block !== undefined,
  );
  if (parked.length === 0) return 0;
  const replayable = parked.filter(
    (turn) => !(isPureWatchWake(turn) && watchWakeAlreadyDelivered(db, threadId, turn.stepId)),
  );
  const head = db
    .select({ createdAt: coordinatorInput.createdAt })
    .from(coordinatorInput)
    .where(and(eq(coordinatorInput.stepId, headStepId), eq(coordinatorInput.kind, 'initial')))
    .get();
  if (head === undefined) return 0;
  const turns = replayable.length === 0 ? [] : requeuedTurns(replayable);
  if (turns.length > 0) {
    queueTurns(db, threadId, turns, head.createdAt - turns.length);
  }
  deleteTurnErrors(db, threadId, parked);
  return turns.length;
}

export function retryFailedChiefTurns(
  deps: ChiefDeps,
  teamId: string,
  threadId: string,
): { retried: number; clearedMessageIds: string[]; thread: ChiefThread } {
  const result = deps.db.transaction((tx) => {
    const threadRow = getChiefThread({ db: tx }, threadId);
    if (!threadRow || threadRow.teamId !== teamId || isChiefSideThreadId(threadRow.id)) {
      throw new HttpError(404, `chief thread ${threadId}`);
    }
    requireWritableThread(tx, threadRow);
    if (threadRow.activeRun !== null) {
      throw new HttpError(409, 'chief thread turn in flight');
    }
    const sinceLastRun = failedTurnsSinceLastRun(tx, threadId);
    const failed =
      sinceLastRun.length > 0 ? sinceLastRun : failedTurnsBehindLaterRuns(tx, threadId);
    if (failed.length === 0) {
      throw new HttpError(409, 'no failed Coordinator turn to retry', 'conflict');
    }
    const replayable = failed.filter(
      (turn) =>
        turn.content !== '' &&
        !(isPureWatchWake(turn) && watchWakeAlreadyDelivered(tx, threadId, turn.stepId)),
    );
    for (const turn of replayable) {
      if (turn.projectId !== null) requireUnarchivedProject(tx, turn.projectId);
    }
    const now = nowMs();
    if (replayable.length > 0) {
      queueTurns(tx, threadId, requeuedTurns(replayable), now);
    }
    deleteTurnErrors(tx, threadId, failed);
    if (replayable.length > 0) {
      tx.update(chiefThread)
        .set({ activeRun: { phase: 'chief' } satisfies ActiveRun, updatedAt: now })
        .where(eq(chiefThread.id, threadId))
        .run();
    }
    const fresh = getChiefThread({ db: tx }, threadId);
    if (!fresh) throw new Error('chief thread missing after retry');
    return {
      retried: replayable.length,
      clearedMessageIds: failed.map((turn) => `${TURN_ERROR_ID_PREFIX}${turn.stepId}`),
      thread: toLiveChiefThreadRecord(tx, teamId, fresh),
    };
  });
  deps.hub.publish(teamId, () => ({ type: 'chief.updated' }));
  if (result.retried > 0) {
    wakeCoordinator(threadId);
  }
  return result;
}
