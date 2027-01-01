import {
  ACTIVE_WORKER_SLOT_STATUSES,
  type HoldingUpdatesReason,
  MARK_CLOSE,
  MARK_OPEN,
  REPLIES_TAIL_CLOSE,
  REPLIES_TAIL_OPEN,
  type ThreadReportContent,
} from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { databaseIdentity } from '../../db/identity.js';
import { chief, chiefMessage, project, session, todo } from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { readActiveTodoWatches } from '../../state/schedules/todo-watch-state.js';
import type { ConversationStreamHub } from '../../system/events.js';
import { restsOnResult } from '../tasks/phase.js';
import { upsertChiefMessage } from './coordinator-store.js';

export interface HeldWakeItem {
  readonly todoId: string;
  readonly status: 'completed' | 'failed' | 'stopped';
  readonly title?: string;
  readonly detail?: string;
  readonly receivedAt?: number;
}

export type HoldingFlushReason =
  'active_chat_quiet' | 'concurrent_batch' | 'presence_back' | 'away_threshold' | 'manual';

export interface BatchSummaryItem {
  readonly todoId: string;
  readonly title: string;
  readonly group: 'done' | 'failed' | 'still_working' | 'needs_you';
  readonly detail?: string;
}

const GROUP_STATE: Record<BatchSummaryItem['group'], string> = {
  needs_you: 'needs the owner',
  failed: 'failed',
  done: 'done',
  still_working: 'still working, needs nothing',
};

const GROUP_PRIORITY: Record<BatchSummaryItem['group'], number> = {
  needs_you: 0,
  failed: 1,
  done: 2,
  still_working: 3,
};

export function formatHeldUpdatesSummary(input: {
  readonly reason: HoldingUpdatesReason | HoldingFlushReason;
  readonly items: readonly BatchSummaryItem[];
}): string {
  const ordered = [...input.items].sort(
    (a, b) => GROUP_PRIORITY[a.group] - GROUP_PRIORITY[b.group],
  );
  const done = ordered.filter((i) => i.group === 'done').length;
  const failed = ordered.filter((i) => i.group === 'failed').length;
  const working = ordered.filter((i) => i.group === 'still_working').length;
  const needsYou = ordered.filter((i) => i.group === 'needs_you').length;
  const refs = ordered
    .map((item) => `[${item.title}](todo:${item.todoId}): ${GROUP_STATE[item.group]}`)
    .join(', ');
  const refClause = refs ? ` (${refs})` : '';
  const markClause =
    needsYou > 0
      ? ` Wrap the sentence needing the owner decision in ${MARK_OPEN}...${MARK_CLOSE} and call \`ask_user\` if the owner must pick an option (never append ${REPLIES_TAIL_OPEN}[...]${REPLIES_TAIL_CLOSE} for decisions).`
      : '';
  if (ordered.length >= 4) {
    return `[holding_updates:summary reason=${input.reason} total=${ordered.length} done=${done} failed=${failed} still_working=${working} needs_you=${needsYou}] Deliver compact heading-free status lines in priority order (Needs you, Failed, Done, Still working in the owner's language, omitting empty groups), embedding every task via its [title](todo:id) link${refClause} with no markdown ## section headings.${markClause}`;
  }
  return `[holding_updates:summary reason=${input.reason} total=${ordered.length} done=${done} failed=${failed} still_working=${working} needs_you=${needsYou}] Deliver 1–2 concise natural sentences embedding every task via its [title](todo:id) link${refClause} with no markdown section headings.${markClause}`;
}

function reportPhaseOfGroup(group: BatchSummaryItem['group']): ThreadReportContent['phase'] {
  if (group === 'failed') return 'failed';
  if (group === 'needs_you') return 'needs-you';
  if (group === 'still_working') return 'working';
  return 'done';
}

export function emitHeldBatchThreadReports(
  db: Db,
  input: {
    readonly threadId: string;
    readonly stepId: string;
    readonly items: readonly BatchSummaryItem[];
    readonly convHub?: ConversationStreamHub;
  },
): void {
  if (input.items.length === 0) return;
  const root = databaseIdentity(db);
  const todoIds = [...new Set(input.items.map((item) => item.todoId))];
  const todoRows = new Map<
    string,
    {
      id: string;
      projectId: string | null;
      seqNum: number;
      latestBuildId: string | null;
      title: string;
    }
  >();
  for (const row of root
    .select({
      id: todo.id,
      projectId: todo.projectId,
      seqNum: todo.seqNum,
      latestBuildId: todo.latestBuildId,
      title: todo.title,
    })
    .from(todo)
    .where(inArray(todo.id, todoIds))
    .all()) {
    todoRows.set(row.id, row);
  }
  const storedMessages = root.transaction((tx) => {
    const existingRows = tx
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, input.threadId), eq(chiefMessage.role, 'system')))
      .all();
    const seen = new Set<string>();
    for (const row of existingRows) {
      if (typeof row.content !== 'string') continue;
      try {
        const parsed = JSON.parse(row.content) as Record<string, unknown>;
        if (parsed.kind !== 'thread-report' || typeof parsed.todoId !== 'string') continue;
        const buildKey = typeof parsed.buildId === 'string' ? parsed.buildId : '';
        seen.add(`${parsed.todoId}\0${String(parsed.phase ?? '')}\0${buildKey}`);
      } catch {}
    }
    const created = [];
    const baseTime = nowMs();
    for (const [index, item] of input.items.entries()) {
      const todoRow = todoRows.get(item.todoId);
      const phase = reportPhaseOfGroup(item.group);
      const buildId = todoRow?.latestBuildId ?? null;
      const dedupeKey = `${item.todoId}\0${phase}\0${buildId ?? ''}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const line = item.detail?.trim().slice(0, 200);
      const content: ThreadReportContent = {
        kind: 'thread-report',
        todoId: item.todoId,
        ...(buildId !== null ? { buildId } : {}),
        phase,
        seqNum: todoRow && todoRow.seqNum > 0 ? todoRow.seqNum : index + 1,
        title: todoRow?.title ?? item.title,
        wakeStepId: input.stepId,
        ...(line ? { line } : {}),
      };
      const stored = upsertChiefMessage(tx, {
        id: newRecordId(),
        threadId: input.threadId,
        role: 'system',
        content: JSON.stringify(content),
        projectId: todoRow?.projectId ?? null,
        createdAt: baseTime + index,
      });
      created.push(stored);
    }
    return created;
  });
  for (const stored of storedMessages) {
    input.convHub?.publishMessage(stored.threadId, stored);
  }
}

export function classifyBatchItemsFromDb(
  db: Db,
  threadId: string,
  entries: readonly HeldWakeItem[],
): BatchSummaryItem[] {
  const root = databaseIdentity(db);
  const watchedTodoIds = new Set<string>();
  for (const chiefRow of root.select({ watches: chief.watches }).from(chief).all()) {
    for (const w of chiefRow.watches) {
      if (w.threadId === threadId) watchedTodoIds.add(w.todoId);
    }
  }
  const allTodoIds = [...new Set([...entries.map((e) => e.todoId), ...watchedTodoIds])];
  const todosById = new Map<
    string,
    { id: string; title: string; mode: string; phase: string; latestBuildId: string | null }
  >();
  if (allTodoIds.length > 0) {
    for (const row of root
      .select({
        id: todo.id,
        title: todo.title,
        mode: todo.mode,
        phase: todo.phase,
        latestBuildId: todo.latestBuildId,
        archivedAt: todo.archivedAt,
        supersededBy: todo.supersededBy,
        projectId: todo.projectId,
        projectRowId: project.id,
        projectArchivedAt: project.archivedAt,
      })
      .from(todo)
      .leftJoin(project, eq(project.id, todo.projectId))
      .where(inArray(todo.id, allTodoIds))
      .all()) {
      if (row.archivedAt !== null || row.phase === 'closed' || row.supersededBy !== null) continue;
      if (row.projectId !== null && (row.projectRowId === null || row.projectArchivedAt !== null)) {
        continue;
      }
      todosById.set(row.id, {
        id: row.id,
        title: row.title,
        mode: row.mode,
        phase: row.phase,
        latestBuildId: row.latestBuildId,
      });
    }
  }
  const sessionIds = [...todosById.values()]
    .map((t) => t.latestBuildId)
    .filter((id): id is string => id !== null && id !== '');
  const liveSessions = new Set(
    sessionIds.length === 0
      ? []
      : root
          .select({ id: session.id, status: session.status })
          .from(session)
          .where(inArray(session.id, sessionIds))
          .all()
          .filter((s) => (ACTIVE_WORKER_SLOT_STATUSES as readonly string[]).includes(s.status))
          .map((s) => s.id),
  );

  const selfWatching = readActiveTodoWatches(root, [...todosById.keys()]);
  const needsOwner = (row: { id: string; mode: string; phase: string }): boolean =>
    (row.phase === 'needs_input' && !restsOnResult(row)) ||
    (row.phase === 'waiting_merge' && !selfWatching.has(row.id));

  const items: BatchSummaryItem[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    seen.add(entry.todoId);
    const row = todosById.get(entry.todoId);
    if (row === undefined) continue;
    const title = row.title ?? entry.title ?? entry.todoId;
    const phase = row.phase;
    let group: BatchSummaryItem['group'];
    if (needsOwner(row)) {
      group = 'needs_you';
    } else if (phase === 'waiting_merge') {
      group = 'still_working';
    } else if (entry.status === 'failed' || entry.status === 'stopped' || phase === 'failed') {
      group = 'failed';
    } else {
      group = 'done';
    }
    items.push({
      todoId: entry.todoId,
      title,
      group,
      ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
    });
  }

  for (const watchedId of watchedTodoIds) {
    if (seen.has(watchedId)) continue;
    const row = todosById.get(watchedId);
    if (row === undefined || row.phase === 'stopped') continue;
    if (needsOwner(row)) {
      items.push({
        todoId: row.id,
        title: row.title,
        group: 'needs_you',
        detail: row.phase === 'waiting_merge' ? 'Ready to merge' : 'Waiting for your input',
      });
    } else if (
      row.phase === 'building' ||
      row.phase === 'queued' ||
      row.phase === 'waiting_merge' ||
      (row.latestBuildId !== null && liveSessions.has(row.latestBuildId))
    ) {
      items.push({
        todoId: row.id,
        title: row.title,
        group: 'still_working',
        detail: row.phase === 'queued' ? 'Queued' : 'In progress',
      });
    }
  }
  return items;
}
