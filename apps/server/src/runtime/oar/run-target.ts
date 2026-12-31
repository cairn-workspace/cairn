import { turnErrorId } from '@cairn/shared';
import { and, desc, eq, inArray, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, chiefMessage, chiefThread, session, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';

export function teamBuild(db: Db, buildId: string, teamId: string) {
  return db
    .select({
      id: build.id,
      todoId: build.todoId,
      seqNum: todo.seqNum,
      title: todo.title,
      createdAt: build.createdAt,
      errorMessage: build.errorMessage,
      stop: build.stop,
      failureCode: build.failureCode,
      failureDetail: build.failureDetail,
      prNumber: build.prNumber,
      prUrl: build.prUrl,
    })
    .from(build)
    .innerJoin(todo, eq(todo.id, build.todoId))
    .where(and(eq(build.id, buildId), eq(todo.teamId, teamId)))
    .get();
}

export function teamThread(db: Db, threadId: string, teamId: string) {
  return db
    .select({
      id: chiefThread.id,
      chiefId: chiefThread.chiefId,
      title: chiefThread.title,
      projectId: chiefThread.projectId,
      createdAt: chiefThread.createdAt,
      updatedAt: chiefThread.updatedAt,
      lastTurnAt: chiefThread.lastTurnAt,
      activeRun: chiefThread.activeRun,
    })
    .from(chiefThread)
    .where(and(eq(chiefThread.id, threadId), eq(chiefThread.teamId, teamId)))
    .get();
}

export function teamSession(db: Db, sessionId: string, teamId: string) {
  return db
    .select()
    .from(session)
    .where(and(eq(session.id, sessionId), eq(session.teamId, teamId)))
    .get();
}

export type TeamBuild = NonNullable<ReturnType<typeof teamBuild>>;
export type TeamThread = NonNullable<ReturnType<typeof teamThread>>;
export type TeamSession = NonNullable<ReturnType<typeof teamSession>>;

export type RunTarget =
  | { kind: 'thread'; thread: TeamThread }
  | { kind: 'turn'; thread: TeamThread; stepId: string }
  | { kind: 'build'; build: TeamBuild; stepId: string | null }
  | { kind: 'session'; session: TeamSession; build: TeamBuild; stepId: null }
  | { kind: 'unstarted-task'; todoId: string };

function notFound(id: string): never {
  throw new HttpError(404, `run ${id}`);
}

/**
 * A session target also carries the build shape its trace used to be opened by.
 * Session ids are not build ids; this synthetic row keeps legacy callers that
 * still read `target.build` working until they switch to the trace itself.
 */
function sessionBuild(db: Db, row: TeamSession): TeamBuild {
  const existing = teamBuild(db, row.id, row.teamId);
  const task =
    existing === undefined
      ? db
          .select()
          .from(todo)
          .where(and(eq(todo.latestBuildId, row.id), eq(todo.teamId, row.teamId)))
          .get()
      : db.select().from(todo).where(eq(todo.id, existing.todoId)).get();
  return {
    id: row.id,
    todoId: existing?.todoId ?? task?.id ?? '',
    seqNum: task?.seqNum ?? 0,
    title: task?.title ?? row.id,
    createdAt: existing?.createdAt ?? row.createdAt,
    errorMessage: existing?.errorMessage ?? null,
    stop: existing?.stop ?? null,
    failureCode: existing?.failureCode ?? null,
    failureDetail: existing?.failureDetail ?? null,
    prNumber: existing?.prNumber ?? null,
    prUrl: existing?.prUrl ?? null,
  };
}

function sessionTarget(db: Db, row: TeamSession): RunTarget {
  return { kind: 'session', session: row, build: sessionBuild(db, row), stepId: null };
}

/** The latest worker session a todo points at, whether by `latestBuildId` or a build row. */
function latestSessionForTodo(db: Db, teamId: string, taskId: string): TeamSession | undefined {
  const task = db
    .select({ latestBuildId: todo.latestBuildId })
    .from(todo)
    .where(and(eq(todo.id, taskId), eq(todo.teamId, teamId)))
    .get();
  if (task === undefined) return undefined;
  const buildIds = db
    .select({ id: build.id })
    .from(build)
    .where(eq(build.todoId, taskId))
    .all()
    .map((row) => row.id);
  const candidates = [task.latestBuildId, ...buildIds].filter(
    (id): id is string => id !== null && id !== '',
  );
  if (candidates.length === 0) return undefined;
  return db
    .select()
    .from(session)
    .where(and(eq(session.teamId, teamId), inArray(session.id, candidates)))
    .orderBy(desc(session.createdAt), desc(session.id))
    .get();
}

export function resolveRunTarget(db: Db, teamId: string, id: string): RunTarget {
  const thread = teamThread(db, id, teamId);
  if (thread !== undefined) return { kind: 'thread', thread };
  const directSession = teamSession(db, id, teamId);
  if (directSession !== undefined) return sessionTarget(db, directSession);
  const msg = db
    .select({ threadId: chiefMessage.threadId })
    .from(chiefMessage)
    .where(or(eq(chiefMessage.id, turnErrorId(id)), eq(chiefMessage.id, id)))
    .get();
  if (msg !== undefined) {
    const msgThread = teamThread(db, msg.threadId, teamId);
    if (msgThread !== undefined) return { kind: 'turn', thread: msgThread, stepId: id };
  }
  const direct = teamBuild(db, id, teamId);
  if (direct !== undefined) return { kind: 'build', build: direct, stepId: null };
  const task = db
    .select({ id: todo.id, latestBuildId: todo.latestBuildId })
    .from(todo)
    .where(and(eq(todo.id, id), eq(todo.teamId, teamId)))
    .get();
  if (task === undefined) notFound(id);
  const linkedSession = latestSessionForTodo(db, teamId, task.id);
  if (linkedSession !== undefined) return sessionTarget(db, linkedSession);
  const buildId =
    task.latestBuildId ??
    db
      .select({ id: build.id })
      .from(build)
      .where(eq(build.todoId, task.id))
      .orderBy(desc(build.createdAt))
      .get()?.id;
  const latest = buildId === undefined ? undefined : teamBuild(db, buildId, teamId);
  return latest === undefined
    ? { kind: 'unstarted-task', todoId: task.id }
    : { kind: 'build', build: latest, stepId: null };
}
