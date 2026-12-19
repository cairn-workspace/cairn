import { isChiefConversationId } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, chiefThread, project, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { listedProjects, projectNotFound } from '../projects/project-scope.js';

export type ToolParams = Record<string, unknown>;

export function teamProjectRow(db: Db, projectId: string, teamId: string) {
  return db
    .select()
    .from(project)
    .where(and(eq(project.id, projectId), listedProjects(teamId)))
    .get();
}

export function requireProjectRow(db: Db, projectId: string, teamId: string) {
  const row = teamProjectRow(db, projectId, teamId);
  if (!row) throw projectNotFound(db, teamId, projectId);
  return row;
}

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
  const row = db.select({ todoId: build.todoId }).from(build).where(eq(build.id, buildId)).get();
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
  return db
    .select({ teamId: todo.teamId })
    .from(build)
    .innerJoin(todo, eq(todo.id, build.todoId))
    .where(eq(build.id, conversationId))
    .get()?.teamId;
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
