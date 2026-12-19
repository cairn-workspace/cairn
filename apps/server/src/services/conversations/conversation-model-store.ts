import type { TopModel } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefThread, todo } from '../../db/schema.js';

export type TodoRow = typeof todo.$inferSelect;

export function withoutTaskModel(row: TodoRow): TodoRow {
  if (row.routeOverride?.model === undefined) return row;
  const { model: _model, ...rest } = row.routeOverride;
  return { ...row, routeOverride: rest };
}

export function saveThreadModel(db: Db, threadId: string, model: TopModel | null): void {
  db.update(chiefThread).set({ modelChoice: model }).where(eq(chiefThread.id, threadId)).run();
}

export function saveTaskModel(db: Db, row: TodoRow, model: TopModel | null): void {
  const rest = withoutTaskModel(row).routeOverride ?? null;
  const routeOverride =
    model === null
      ? rest === null || Object.keys(rest).length === 0
        ? null
        : rest
      : { ...rest, model };
  db.update(todo)
    .set({ routeOverride, v: row.v + 1 })
    .where(eq(todo.id, row.id))
    .run();
}
