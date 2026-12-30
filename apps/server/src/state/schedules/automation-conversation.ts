import {
  chiefAutomationThreadId,
  scheduleIdFromAutomationThreadId,
  type TopModel,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefThread, schedule } from '../../db/schema.js';
import { newRecordId } from '../../lib/ids.js';
import { CHIEF_MSG_ID_PREFIX } from '../../services/coordinator/coordinator-rows.js';
import { type MachineDeps, upsertChiefRow } from '../../services/machines/machine-deps.js';
import { getModelSources } from '../../services/providers/providers.js';

export interface ResolvedAutomationModel {
  readonly effectiveModelChoice: TopModel | null;
  readonly fallbackNotice: string | null;
}

export function resolveAutomationModelChoice(
  db: Db,
  teamId: string,
  modelChoice: TopModel | null | undefined,
): ResolvedAutomationModel {
  if (modelChoice == null) {
    return { effectiveModelChoice: null, fallbackNotice: null };
  }
  const offered = getModelSources({ db }, teamId).sources.some(
    (source) =>
      (source.provider ?? source.runtime) === modelChoice.provider &&
      source.runnable === true &&
      source.auth?.state !== 'not-logged-in' &&
      source.models.some(
        (m) =>
          m.id === modelChoice.modelId && m.liveness !== 'dead' && m.updateRequired === undefined,
      ),
  );
  if (offered) {
    return { effectiveModelChoice: modelChoice, fallbackNotice: null };
  }
  return {
    effectiveModelChoice: null,
    fallbackNotice: `Model ${modelChoice.provider}/${modelChoice.modelId} is no longer offered; fell back to the default model.`,
  };
}

export function ensureAutomationChiefThread(
  db: Db,
  schedRow: {
    readonly id: string;
    readonly prompt: string;
    readonly projectId: string | null;
    readonly modelChoice?: TopModel | null;
  },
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
  const { effectiveModelChoice } = resolveAutomationModelChoice(
    db,
    targetThread.teamId,
    schedRow.modelChoice ?? null,
  );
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
      modelChoice: effectiveModelChoice,
      activeRun: null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
  db.update(chiefThread)
    .set({ updatedAt: now, modelChoice: effectiveModelChoice })
    .where(eq(chiefThread.id, runThreadId))
    .run();
  return runThreadId;
}

function findActiveReportThread(
  db: Db,
  teamId: string,
  threadId: string | null,
  runThreadId: string,
) {
  if (!threadId || threadId === runThreadId) return null;
  const targetThread = db
    .select({
      id: chiefThread.id,
      teamId: chiefThread.teamId,
      projectId: chiefThread.projectId,
      archivedAt: chiefThread.archivedAt,
    })
    .from(chiefThread)
    .where(eq(chiefThread.id, threadId))
    .get();
  if (
    targetThread === undefined ||
    targetThread.teamId !== teamId ||
    targetThread.archivedAt !== null
  ) {
    return null;
  }
  return targetThread;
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
    .select({
      chiefThreadId: schedule.chiefThreadId,
      reportThreadId: schedule.reportThreadId,
      teamId: schedule.teamId,
    })
    .from(schedule)
    .where(eq(schedule.id, scheduleId))
    .get();
  if (!schedRow) return null;
  const targetThread =
    findActiveReportThread(deps.db, schedRow.teamId, schedRow.reportThreadId, input.runThreadId) ??
    findActiveReportThread(deps.db, schedRow.teamId, schedRow.chiefThreadId, input.runThreadId);
  if (targetThread === null) return null;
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
