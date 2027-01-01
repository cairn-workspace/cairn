import { isChiefConversationId } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, chiefThread, todo, todoRun } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';

export function requireTeamTodo(db: Db, todoId: string, teamId: string) {
  const row = db
    .select()
    .from(todo)
    .where(and(eq(todo.id, todoId), eq(todo.teamId, teamId)))
    .get();
  if (!row) throw new HttpError(404, `todo ${todoId}`);
  return row;
}

export function requireTeamBuild(db: Db, buildId: string, teamId: string) {
  const row =
    db.select({ todoId: build.todoId }).from(build).where(eq(build.id, buildId)).get() ??
    db.select({ todoId: todoRun.todoId }).from(todoRun).where(eq(todoRun.runId, buildId)).get();
  if (!row) throw new HttpError(404, `build ${buildId}`);
  const owned = db
    .select({ id: todo.id })
    .from(todo)
    .where(and(eq(todo.id, row.todoId), eq(todo.teamId, teamId)))
    .get();
  if (!owned) throw new HttpError(404, `build ${buildId}`);
  return row;
}

export function conversationTeamId(db: Db, conversationId: string): string | undefined {
  if (isChiefConversationId(conversationId)) {
    return db
      .select({ teamId: chiefThread.teamId })
      .from(chiefThread)
      .where(eq(chiefThread.id, conversationId))
      .get()?.teamId;
  }
  return (
    db
      .select({ teamId: todo.teamId })
      .from(build)
      .innerJoin(todo, eq(todo.id, build.todoId))
      .where(eq(build.id, conversationId))
      .get()?.teamId ??
    db
      .select({ teamId: todo.teamId })
      .from(todoRun)
      .innerJoin(todo, eq(todo.id, todoRun.todoId))
      .where(eq(todoRun.runId, conversationId))
      .get()?.teamId
  );
}

export function ownsConversation(db: Db, conversationId: string, teamId: string): boolean {
  return conversationTeamId(db, conversationId) === teamId;
}

export function requireTeamConversation(db: Db, conversationId: string, teamId: string): void {
  if (!isChiefConversationId(conversationId)) {
    requireTeamBuild(db, conversationId, teamId);
    return;
  }
  if (!ownsConversation(db, conversationId, teamId)) {
    throw new HttpError(404, `conversation ${conversationId}`);
  }
}
