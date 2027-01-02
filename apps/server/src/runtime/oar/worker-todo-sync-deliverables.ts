import { oarSessionCreator, type TodoRecord } from '@cairn/shared';
import { and, asc, eq, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { runAfterCommit } from '../../db/commit-effects.js';
import { attachment, session } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { canTransitionPhase } from '../../runtime/tasks/phase.js';
import { deliverReplyDiagrams } from '../../runtime/tasks/reply-diagrams.js';
import { deliverReplyExternalOutputs } from '../../runtime/tasks/reply-external-outputs.js';
import { getTodo } from '../../runtime/tasks/todo-read.js';
import { setTodoPhase } from '../../runtime/tasks/todos.js';
import type { OarStreamStore } from './oar-stream-store.js';
import { grantWorkerAttachments } from './oar-worker-dispatch.js';
import {
  linkedTodo,
  type OarWorkerTodoSyncDeps,
  type SurfacedDeliverable,
  wakeThreadOf,
} from './worker-todo-sync-state.js';

export function grantThreadCoordinatorAttachments(
  deps: {
    db: Db;
    store: Pick<OarStreamStore, 'readSessionMetadata' | 'writeSessionMetadata'>;
    teamId: string;
  },
  threadId: string,
  attachmentIds: readonly string[],
): void {
  if (attachmentIds.length === 0) return;
  const coordSessions = deps.db
    .select({ id: session.id })
    .from(session)
    .where(
      and(
        eq(session.teamId, deps.teamId),
        eq(session.kind, 'coordinator'),
        or(
          eq(session.parentChiefThreadId, threadId),
          eq(session.dispatchClientMessageId, threadId),
        ),
      ),
    )
    .all();
  for (const coord of coordSessions) {
    grantWorkerAttachments(deps, coord.id, { attachmentIds });
  }
}

/** The files a Worker made; the Coordinator of its conversation may read and send them. */
export function shareWorkerFiles(
  deps: {
    db: Db;
    store?: Pick<OarStreamStore, 'readSessionMetadata' | 'writeSessionMetadata'>;
  },
  args: {
    sessionId: string;
    teamId: string;
    threadId: string | (() => string);
  },
): SurfacedDeliverable[] {
  const rows = deps.db
    .select({
      id: attachment.id,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      storageKey: attachment.storageKey,
    })
    .from(attachment)
    .where(
      and(
        eq(attachment.teamId, args.teamId),
        eq(attachment.createdBy, oarSessionCreator(args.sessionId)),
      ),
    )
    .orderBy(asc(attachment.createdAt))
    .all();
  if (rows.length > 0 && deps.store !== undefined) {
    grantThreadCoordinatorAttachments(
      { db: deps.db, store: deps.store, teamId: args.teamId },
      typeof args.threadId === 'function' ? args.threadId() : args.threadId,
      rows.map((file) => file.id),
    );
  }
  return rows;
}

export function announceDeliverables(
  store: Pick<OarStreamStore, 'readSessionMetadata' | 'writeSessionMetadata'>,
  sessionId: string,
  deliverables: readonly SurfacedDeliverable[],
): SurfacedDeliverable[] {
  if (deliverables.length === 0) return [];
  const metadata = store.readSessionMetadata(sessionId);
  const announced = new Set(metadata?.announcedAttachmentIds ?? []);
  const fresh = deliverables.filter((item) => !announced.has(item.id));
  if (fresh.length === 0) return fresh;
  store.writeSessionMetadata(sessionId, {
    ...(metadata ?? {}),
    announcedAttachmentIds: [...announced, ...fresh.map((item) => item.id)],
  });
  return fresh;
}

export function deliverWorkerReplyDiagrams(
  deps: OarWorkerTodoSyncDeps,
  reply: { sessionId: string; record: TodoRecord; text: string },
): void {
  const { attachmentsDir } = deps;
  if (attachmentsDir === undefined) return;
  try {
    runAfterCommit(deps, 'deliverReplyDiagrams', () =>
      deliverReplyDiagrams(
        { db: deps.db, attachmentsDir },
        { teamId: reply.record.teamId, todoId: reply.record.id, threadId: null },
        { text: reply.text, createdBy: `session:${reply.sessionId}` },
      ),
    );
    runAfterCommit(deps, 'deliverExternalOutputs', () =>
      deliverReplyExternalOutputs(
        { db: deps.db, attachmentsDir },
        { teamId: reply.record.teamId, todoId: reply.record.id, threadId: null },
        { text: reply.text, createdBy: `session:${reply.sessionId}` },
      ),
    );
  } catch (error) {
    deps.dispatchDeps?.logger?.warn(
      { err: error, sessionId: reply.sessionId },
      'turning a task reply diagram into a file failed',
    );
  }
}

export function parkOarWorkerTodoForQuestion(
  deps: Pick<OarWorkerTodoSyncDeps, 'db' | 'hub' | 'user' | 'machineHub' | 'convHub'> & {
    store?: Pick<OarStreamStore, 'readSessionMetadata' | 'writeSessionMetadata'>;
  },
  sessionRow: { id: string; teamId: string; parentChiefThreadId?: string | null },
): TodoRecord | null {
  const row = linkedTodo(deps.db, sessionRow.id);
  if (row === undefined || row.teamId !== sessionRow.teamId) return null;
  const record = getTodo(deps, row.id);
  if (record === null || record.archivedAt !== null || record.phase === 'closed') {
    return record;
  }
  let threadId: string | null = null;
  const resolveThreadId = () => {
    threadId ??= wakeThreadOf(deps, record, sessionRow.parentChiefThreadId);
    return threadId;
  };
  shareWorkerFiles(deps, {
    sessionId: sessionRow.id,
    teamId: record.teamId,
    threadId: resolveThreadId,
  });
  if (record.phase === 'needs_input' || !canTransitionPhase(record.phase, 'needs_input')) {
    return record;
  }
  setTodoPhase(
    deps,
    record.id,
    'needs_input',
    { lastRunAt: nowMs() },
    { silentNotification: true, silentSettleThreadId: resolveThreadId() },
  );
  return getTodo(deps, record.id);
}
