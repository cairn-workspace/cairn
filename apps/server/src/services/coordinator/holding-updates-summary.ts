import { ACTIVE_WORKER_SLOT_STATUSES, type HoldingUpdatesReason } from '@cairn/shared';
import { inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { databaseIdentity } from '../../db/identity.js';
import { chief, session, todo } from '../../db/schema.js';

export interface HeldWakeItem {
  readonly todoId: string;
  readonly status: 'completed' | 'failed' | 'stopped';
  readonly title?: string;
  readonly detail?: string;
}

export type HoldingFlushReason =
  'active_chat_quiet' | 'concurrent_batch' | 'presence_back' | 'away_threshold' | 'manual';

export interface BatchSummaryItem {
  readonly todoId: string;
  readonly title: string;
  readonly group: 'done' | 'failed' | 'still_working' | 'needs_you';
  readonly detail?: string;
}

const SUMMARY_GROUPS: ReadonlyArray<{
  readonly key: BatchSummaryItem['group'];
  readonly heading: string;
}> = [
  { key: 'done', heading: 'Done' },
  { key: 'failed', heading: 'Failed' },
  { key: 'still_working', heading: 'Still working' },
  { key: 'needs_you', heading: 'Needs you' },
];

export function formatHeldUpdatesSummary(input: {
  readonly reason: HoldingUpdatesReason | HoldingFlushReason;
  readonly items: readonly BatchSummaryItem[];
}): string {
  const lines: string[] = [
    `[holding_updates:summary reason=${input.reason} total=${input.items.length}]`,
    'Deliver ONE concise, structured catch-up update covering these 4 sections (use the exact [Title](todo:<id>) links):',
  ];
  for (const section of SUMMARY_GROUPS) {
    const matches = input.items.filter((item) => item.group === section.key);
    lines.push('', `## ${section.heading}`);
    if (matches.length === 0) {
      lines.push('- (none)');
    } else {
      for (const item of matches) {
        const suffix = item.detail && item.detail.trim() !== '' ? ` — ${item.detail.trim()}` : '';
        lines.push(`- [${item.title}](todo:${item.todoId})${suffix}`);
      }
    }
  }
  return lines.join('\n');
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
    { id: string; title: string; phase: string; latestBuildId: string | null }
  >();
  if (allTodoIds.length > 0) {
    for (const row of root
      .select({
        id: todo.id,
        title: todo.title,
        phase: todo.phase,
        latestBuildId: todo.latestBuildId,
      })
      .from(todo)
      .where(inArray(todo.id, allTodoIds))
      .all()) {
      todosById.set(row.id, row);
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

  const items: BatchSummaryItem[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    seen.add(entry.todoId);
    const row = todosById.get(entry.todoId);
    const title = row?.title ?? entry.title ?? entry.todoId;
    const phase = row?.phase;
    let group: BatchSummaryItem['group'];
    if (phase === 'needs_input' || phase === 'waiting_merge') {
      group = 'needs_you';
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
    if (row === undefined) continue;
    if (row.phase === 'needs_input' || row.phase === 'waiting_merge') {
      items.push({
        todoId: row.id,
        title: row.title,
        group: 'needs_you',
        detail: row.phase === 'waiting_merge' ? 'Ready to merge' : 'Waiting for your input',
      });
    } else if (
      row.phase === 'building' ||
      row.phase === 'queued' ||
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
