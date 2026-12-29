import {
  IN_PROGRESS_PHASES,
  isEndedPhase,
  type ProjectRepoKind,
  resolveDefaultBranch,
  type TaskShip,
} from '@cairn/shared';
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project, session, todo } from '../../db/schema.js';
import type { OarStreamStore } from '../oar/oar-stream-store.js';

export type MergeQueueEntry = {
  sessionId: string;
  projectId: string;
  repoKind?: ProjectRepoKind | null;
  target: string;
  ship: TaskShip & { state: 'queued' | 'shipping' };
  machineId: string | null;
  status: string;
  todoPhase: string;
  archived: boolean;
};

export function serializesMergeQueue(entry: Pick<MergeQueueEntry, 'repoKind'>): boolean {
  return entry.repoKind !== 'github';
}

export function isMerging(ship: TaskShip | null | undefined): boolean {
  return ship?.state === 'queued' || ship?.state === 'shipping';
}

export function mergeQueueEntries(db: Db, teamId: string, projectId?: string): MergeQueueEntry[] {
  return db
    .select({
      sessionId: session.id,
      projectId: todo.projectId,
      repoKind: project.repoKind,
      ship: session.ship,
      machineId: session.machineId,
      status: session.status,
      todoPhase: todo.phase,
      archivedAt: todo.archivedAt,
    })
    .from(session)
    .innerJoin(todo, eq(todo.latestBuildId, session.id))
    .leftJoin(project, eq(project.id, todo.projectId))
    .where(
      and(
        eq(session.teamId, teamId),
        eq(session.kind, 'worker'),
        sql`json_extract(${session.ship}, '$.state') in ('queued', 'shipping')`,
        ...(projectId !== undefined ? [eq(todo.projectId, projectId)] : []),
      ),
    )
    .all()
    .flatMap((row) =>
      row.ship !== null && isMerging(row.ship) && row.projectId !== null
        ? [
            {
              sessionId: row.sessionId,
              projectId: row.projectId,
              repoKind: row.repoKind ?? null,
              target: resolveDefaultBranch(row.ship.target),
              ship: row.ship as MergeQueueEntry['ship'],
              machineId: row.machineId,
              status: row.status,
              todoPhase: row.todoPhase,
              archived: row.archivedAt !== null,
            },
          ]
        : [],
    )
    .sort((a, b) => a.ship.at - b.ship.at);
}

export function waitsInMergeQueue(todoPhase: string, archived: boolean): boolean {
  return !archived && !(IN_PROGRESS_PHASES as readonly string[]).includes(todoPhase);
}

const DEAD_SHIPPING_STATUSES: ReadonlySet<string> = new Set(['needs_attention', 'interrupted']);

export function shippingCanProgress(entry: MergeQueueEntry): boolean {
  return (
    !entry.archived && !isEndedPhase(entry.todoPhase) && !DEAD_SHIPPING_STATUSES.has(entry.status)
  );
}

export function inLine(entry: MergeQueueEntry): boolean {
  return entry.ship.state === 'shipping'
    ? shippingCanProgress(entry)
    : waitsInMergeQueue(entry.todoPhase, entry.archived);
}

export function leaveMergeQueue(deps: { db: Db; store: OarStreamStore }, sessionId: string): void {
  deps.db
    .update(session)
    .set({ ship: null })
    .where(and(eq(session.id, sessionId), sql`json_extract(${session.ship}, '$.state') = 'queued'`))
    .run();
  const metadata = deps.store.readSessionMetadata(sessionId);
  if (metadata?.pendingShip != null) {
    deps.store.writeSessionMetadata(sessionId, { ...metadata, pendingShip: null });
  }
}

export function aheadInMergeQueue(
  entries: readonly MergeQueueEntry[],
  sessionId: string,
): number | null {
  const self = entries.find((entry) => entry.sessionId === sessionId);
  if (self === undefined || self.ship.state !== 'queued') return null;
  if (!serializesMergeQueue(self)) return 0;
  return entries.filter(
    (entry) =>
      entry.sessionId !== sessionId &&
      entry.projectId === self.projectId &&
      entry.target === self.target &&
      inLine(entry) &&
      (entry.ship.state === 'shipping' || entry.ship.at < self.ship.at),
  ).length;
}
