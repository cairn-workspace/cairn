import { chiefAutomationThreadId, scheduleIdFromAutomationThreadId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefThread, schedule } from '../../db/schema.js';
import { newRecordId } from '../../lib/ids.js';
import { CHIEF_MSG_ID_PREFIX } from '../coordinator/coordinator-rows.js';
import { type MachineDeps, upsertChiefRow } from '../machines/machine-deps.js';

export function ensureAutomationChiefThread(
  db: Db,
  schedRow: { readonly id: string; readonly prompt: string; readonly projectId: string | null },
  targetThread: {
    readonly chiefId: string;
    readonly userId: string;
    readonly teamId: string;
    readonly projectId: string | null;
  },
  now: number,
): string {
  const runThreadId = chiefAutomationThreadId(schedRow.id);
  const title = schedRow.prompt.trim().slice(0, 80) || 'Automation';
  db.insert(chiefThread)
    .values({
      id: runThreadId,
      chiefId: targetThread.chiefId,
      userId: targetThread.userId,
      teamId: targetThread.teamId,
      projectId: null,
      sessionId: newRecordId(),
      sessionOpenedAt: now,
      title,
      activeRun: null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
  db.update(chiefThread).set({ updatedAt: now }).where(eq(chiefThread.id, runThreadId)).run();
  return runThreadId;
}

export function relayAutomationResultToTarget(
  deps: Pick<MachineDeps, 'db' | 'convHub'>,
  input: {
    readonly runThreadId: string;
    readonly stepId: string;
    readonly answerText: string;
    readonly suppressed: boolean;
    readonly createdAt: number;
    readonly scopeProjectId: string | null;
    readonly fileSource?: Parameters<typeof upsertChiefRow>[1]['fileSource'];
  },
): string | null {
  if (input.suppressed || input.answerText.trim() === '') return null;
  const scheduleId = scheduleIdFromAutomationThreadId(input.runThreadId);
  if (scheduleId === null) return null;
  const schedRow = deps.db
    .select({ chiefThreadId: schedule.chiefThreadId, teamId: schedule.teamId })
    .from(schedule)
    .where(eq(schedule.id, scheduleId))
    .get();
  if (!schedRow?.chiefThreadId || schedRow.chiefThreadId === input.runThreadId) return null;
  const targetThread = deps.db
    .select({
      id: chiefThread.id,
      teamId: chiefThread.teamId,
      projectId: chiefThread.projectId,
      archivedAt: chiefThread.archivedAt,
    })
    .from(chiefThread)
    .where(eq(chiefThread.id, schedRow.chiefThreadId))
    .get();
  if (
    targetThread === undefined ||
    targetThread.teamId !== schedRow.teamId ||
    targetThread.archivedAt !== null
  ) {
    return null;
  }
  upsertChiefRow(
    deps,
    {
      id: `${CHIEF_MSG_ID_PREFIX}${input.stepId}:report`,
      threadId: targetThread.id,
      role: 'assistant',
      content: [{ type: 'text', text: input.answerText }],
      createdAt: input.createdAt,
      projectId: targetThread.projectId ?? input.scopeProjectId,
      ...(input.fileSource != null ? { fileSource: input.fileSource } : {}),
    },
    false,
  );
  deps.db
    .update(chiefThread)
    .set({ updatedAt: input.createdAt })
    .where(eq(chiefThread.id, targetThread.id))
    .run();
  return targetThread.id;
}
