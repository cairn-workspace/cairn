import {
  CHIEF_BACKGROUND_THREAD_ID_PREFIX,
  chiefDigestThreadId,
  chiefIdFormat,
  chiefMemoryThreadId,
} from '@cairn/shared';
import { and, eq, isNull, ne, notLike } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chief, chiefThread } from '../../db/schema.js';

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
