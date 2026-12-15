import type { ChiefThread, ModelRef } from '@cairn/shared';
import { isChiefSideThreadId, TRANSCRIPT_PROMPT_ROW_ID_PREFIX } from '@cairn/shared';
import { and, asc, desc, eq, gte, inArray, isNotNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, chiefThread, memoryCorrection, project } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { askQuestionContentOf } from '../chief-question-store.js';
import { existingCoordinatorThread } from '../chief-rows.js';
import {
  type ChiefDeps,
  ensureChief,
  insertCoordinatorThread,
  type ThreadRow,
} from '../chief-store.js';
import { wakeCoordinator } from '../coordinator-context.js';
import { coordinatorProfile } from '../routing-rules.js';
import { isValidTimezone } from '../schedules.js';
import {
  extractText,
  getChiefThread,
  pickedProjectOf,
  promptProjectName,
  promptWithPickedProject,
  rememberChiefTimeZone,
  requireUnarchivedProject,
  requireWritableThread,
} from './helpers.js';
import { channelGreetingPrompt } from './prompts.js';
import { chiefThreadView, toLiveChiefThreadRecord } from './status.js';
import { enqueueChiefStep } from './steps.js';

export function existingProjectChannelThread(
  deps: ChiefDeps,
  teamId: string,
  projectId: string,
): ThreadRow | null {
  const picked = pickedProjectOf(deps.db, teamId, projectId);
  if (picked === null) throw new HttpError(404, `project ${projectId}`);
  requireUnarchivedProject(deps.db, picked.id);
  const chiefRow = ensureChief(deps, teamId);
  const existing = existingCoordinatorThread(deps, chiefRow, picked.id);
  if (existing !== undefined) return existing;
  const archived = deps.db
    .select()
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.chiefId, chiefRow.id),
        eq(chiefThread.projectId, picked.id),
        isNotNull(chiefThread.archivedAt),
      ),
    )
    .orderBy(desc(chiefThread.updatedAt))
    .get();
  if (archived === undefined) return null;
  deps.db
    .update(chiefThread)
    .set({ archivedAt: null })
    .where(eq(chiefThread.id, archived.id))
    .run();
  deps.hub.publish(teamId, () => ({ type: 'chief.updated' }));
  return { ...archived, archivedAt: null };
}

function ensureProjectChannelThread(
  deps: ChiefDeps,
  teamId: string,
  projectId: string,
): {
  row: ThreadRow;
  picked: { id: string; name: string; repoKind: string | null };
  created: boolean;
} {
  const picked = pickedProjectOf(deps.db, teamId, projectId);
  if (picked === null) throw new HttpError(404, `project ${projectId}`);
  requireUnarchivedProject(deps.db, picked.id);
  const existing = existingProjectChannelThread(deps, teamId, projectId);
  if (existing !== null) return { row: existing, picked, created: false };
  const chiefRow = ensureChief(deps, teamId);
  return { row: insertCoordinatorThread(deps, chiefRow, picked).row, picked, created: true };
}

export function openProjectChannel(
  deps: ChiefDeps,
  teamId: string,
  projectId: string,
  tz?: string,
): { thread: ChiefThread; created: boolean } {
  if (tz !== undefined && !isValidTimezone(tz)) throw new HttpError(400, 'invalid time zone');
  const chiefRow = ensureChief(deps, teamId);
  rememberChiefTimeZone(deps.db, chiefRow, tz);
  const { row, picked, created } = ensureProjectChannelThread(deps, teamId, projectId);
  if (created && coordinatorProfile(deps.db, teamId, picked.id)?.modelId) {
    enqueueChiefStep(deps, row.id, {
      prompt: promptWithPickedProject(
        picked,
        channelGreetingPrompt(
          deps.user.displayName,
          promptProjectName(picked.name),
          picked.repoKind !== null,
        ),
      ),
      trigger: 'user',
      ownerMessageIds: [],
      turnOrigin: 'woken',
    });
  }
  const thread = getChiefThread(deps, row.id) ?? row;
  return { thread: chiefThreadView(deps, teamId, thread), created };
}

export function retryProjectGreeting(
  deps: ChiefDeps,
  teamId: string,
  threadId: string,
  _failedStepId: string,
): ChiefThread {
  const thread = getChiefThread(deps, threadId);
  if (
    !thread ||
    thread.teamId !== teamId ||
    thread.userId !== deps.user.id ||
    isChiefSideThreadId(thread.id)
  )
    throw new HttpError(404, `chief thread ${threadId}`);
  throw new HttpError(409, 'the initial greeting is no longer retryable');
}

function requireNoWaitingQuestion(db: Db, laterIds: string[]): void {
  if (laterIds.length === 0) return;
  const waiting = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(inArray(chiefMessage.id, laterIds))
    .all()
    .some((row) => askQuestionContentOf(row.content)?.status === 'pending');
  if (waiting) {
    throw new HttpError(
      409,
      'a later question is still waiting for an answer; answer or cancel it before rewinding',
    );
  }
}

function requireRewindStaysInProject(
  db: Db,
  anchor: typeof chiefMessage.$inferSelect,
  laterIds: string[],
): void {
  if (laterIds.length === 0) return;
  const others = db
    .selectDistinct({ id: chiefMessage.projectId, name: project.name })
    .from(chiefMessage)
    .leftJoin(project, eq(project.id, chiefMessage.projectId))
    .where(
      and(
        inArray(chiefMessage.id, laterIds),
        isNotNull(chiefMessage.projectId),
        sql`${chiefMessage.projectId} is not ${anchor.projectId}`,
      ),
    )
    .all();
  if (others.length === 0) return;
  const names = others.map((row) => `project ${row.name ?? row.id}`);
  throw new HttpError(
    409,
    `rewind would delete later turns of ${names.join(', ')}; rewind from a later message instead`,
  );
}

export function rewindChiefThread(
  deps: ChiefDeps,
  teamId: string,
  threadId: string,
  body: { messageId: string },
  _picked: ModelRef | null = null,
): { deletedCount: number; thread: ChiefThread } {
  const result = deps.db.transaction((tx) => {
    const txDeps: ChiefDeps = { ...deps, db: tx, machineHub: undefined };
    const threadRow = getChiefThread(txDeps, threadId);
    if (!threadRow || threadRow.teamId !== teamId || isChiefSideThreadId(threadRow.id)) {
      throw new HttpError(404, `chief thread ${threadId}`);
    }
    requireWritableThread(threadRow);
    const anchor = tx
      .select()
      .from(chiefMessage)
      .where(and(eq(chiefMessage.id, body.messageId), eq(chiefMessage.threadId, threadId)))
      .get();
    if (!anchor) throw new HttpError(404, `chief message ${body.messageId}`);
    if (
      anchor.role !== 'user' ||
      anchor.origin === 'task-prompt' ||
      anchor.id.startsWith(TRANSCRIPT_PROMPT_ROW_ID_PREFIX)
    ) {
      throw new HttpError(400, 'rewind anchor must be a user message');
    }
    if (anchor.projectId !== null) requireUnarchivedProject(tx, anchor.projectId);
    if (threadRow.activeRun !== null) {
      throw new HttpError(409, 'chief thread turn in flight (回合中不 rewind)');
    }
    const ordered = tx
      .select({
        id: chiefMessage.id,
        content: chiefMessage.content,
        createdAt: chiefMessage.createdAt,
      })
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
      .all();
    const doomed = ordered.slice(ordered.findIndex((row) => row.id === anchor.id) + 1);
    const doomedIds = doomed.map((row) => row.id);
    requireNoWaitingQuestion(tx, doomedIds);
    requireRewindStaysInProject(tx, anchor, doomedIds);
    if (anchor.origin === 'synthetic') {
      throw new HttpError(400, 'rewind anchor must be a user message');
    }
    const firstDoomedAt = doomed.at(0)?.createdAt;
    if (firstDoomedAt !== undefined) {
      tx.delete(memoryCorrection)
        .where(
          and(
            eq(memoryCorrection.buildId, threadId),
            gte(memoryCorrection.createdAt, firstDoomedAt),
          ),
        )
        .run();
      tx.delete(chiefMessage).where(inArray(chiefMessage.id, doomedIds)).run();
    }
    const now = nowMs();
    tx.update(chiefThread)
      .set({ sessionId: '', updatedAt: now })
      .where(eq(chiefThread.id, threadId))
      .run();
    tx.update(chiefMessage).set({ delivery: null }).where(eq(chiefMessage.id, anchor.id)).run();
    const content =
      typeof anchor.content === 'string' ? anchor.content : (extractText(anchor.content) ?? '');
    enqueueChiefStep(txDeps, threadId, {
      prompt: promptWithPickedProject(pickedProjectOf(tx, teamId, anchor.projectId), content),
      trigger: 'user',
      ownerMessageIds: [anchor.id],
      turnOrigin: 'woken',
      scopeProjectId: anchor.projectId,
      deferWake: true,
    });
    const fresh = getChiefThread(txDeps, threadId);
    if (!fresh) throw new Error('chief thread missing after rewind');
    return {
      deletedCount: doomedIds.length,
      thread: toLiveChiefThreadRecord(tx, teamId, fresh),
    };
  });
  deps.convHub?.clearConversationBuffer(threadId);
  wakeCoordinator(threadId);
  return result;
}
