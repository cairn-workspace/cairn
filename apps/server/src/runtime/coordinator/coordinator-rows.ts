import {
  CHIEF_BACKGROUND_THREAD_ID_PREFIX,
  chiefDigestThreadId,
  chiefIdFormat,
  chiefMemoryThreadId,
  type MessageTokenUsage,
} from '@cairn/shared';
import { and, eq, inArray, isNull, ne, notLike, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chief, chiefThread, chiefTurnUsage } from '../../db/schema.js';

type ChiefRow = typeof chief.$inferSelect;
type ThreadRow = typeof chiefThread.$inferSelect;

export function stepScopeProject(
  db: Pick<Db, 'select'>,
  stepRow: { buildId: string; scopeProjectId: string | null },
): string | null {
  if (stepRow.scopeProjectId !== null) return stepRow.scopeProjectId;
  return (
    db
      .select({ projectId: chiefThread.projectId })
      .from(chiefThread)
      .where(eq(chiefThread.id, stepRow.buildId))
      .get()?.projectId ?? null
  );
}

export function chiefRowOf(
  deps: { db: Db; user: { id: string } },
  teamId: string,
): ChiefRow | undefined {
  return deps.db
    .select()
    .from(chief)
    .where(eq(chief.id, chiefIdFormat(deps.user.id, teamId)))
    .get();
}

export function notChiefSideThread(chiefId: string) {
  return and(
    ne(chiefThread.id, chiefDigestThreadId(chiefId)),
    ne(chiefThread.id, chiefMemoryThreadId(chiefId)),
    notLike(chiefThread.id, `${CHIEF_BACKGROUND_THREAD_ID_PREFIX}%`),
  );
}

export function existingCoordinatorThread(
  deps: { db: Db },
  chiefRow: ChiefRow,
  projectId: string | null = null,
): ThreadRow | undefined {
  return deps.db
    .select()
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.chiefId, chiefRow.id),
        notChiefSideThread(chiefRow.id),
        isNull(chiefThread.archivedAt),
        projectId === null ? isNull(chiefThread.projectId) : eq(chiefThread.projectId, projectId),
      ),
    )
    .get();
}

export const CHIEF_MSG_ID_PREFIX = 'chief-msg-';

export function chiefTurnStepIdOfMessage(messageId: string): string | null {
  if (!messageId.startsWith(CHIEF_MSG_ID_PREFIX)) return null;
  const stepId = messageId.slice(CHIEF_MSG_ID_PREFIX.length);
  return stepId === '' ? null : stepId;
}

export function buildMessageTokenUsage(counts: {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}): MessageTokenUsage {
  const input = Math.max(0, Math.round(counts.input));
  const output = Math.max(0, Math.round(counts.output));
  const cacheRead = Math.max(0, Math.round(counts.cacheRead));
  const cacheWrite = Math.max(0, Math.round(counts.cacheWrite));
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
  };
}

export function chiefTurnTokenUsageByStep(
  db: Pick<Db, 'select'>,
  threadId: string,
  messageIds: readonly string[],
): Map<string, MessageTokenUsage> {
  const stepIds = [
    ...new Set(messageIds.map(chiefTurnStepIdOfMessage).filter((id): id is string => id !== null)),
  ];
  const out = new Map<string, MessageTokenUsage>();
  if (stepIds.length === 0) return out;
  const rows = db
    .select({
      stepId: chiefTurnUsage.stepId,
      input: sql<number>`coalesce(sum(${chiefTurnUsage.input}), 0)`,
      output: sql<number>`coalesce(sum(${chiefTurnUsage.output}), 0)`,
      cacheRead: sql<number>`coalesce(sum(${chiefTurnUsage.cacheRead}), 0)`,
      cacheWrite: sql<number>`coalesce(sum(${chiefTurnUsage.cacheWrite}), 0)`,
    })
    .from(chiefTurnUsage)
    .where(and(eq(chiefTurnUsage.threadId, threadId), inArray(chiefTurnUsage.stepId, stepIds)))
    .groupBy(chiefTurnUsage.stepId)
    .all();
  for (const row of rows) {
    const usage = buildMessageTokenUsage(row);
    if (usage.total > 0) {
      out.set(row.stepId, usage);
    }
  }
  return out;
}
