import { traceOwnerKindForRole } from '@cairn/oar-runtime';
import {
  chiefTurnErrorContentSchema,
  type RunListPage,
  type RunListRow,
  type RunStatus,
  runTracePath,
  type StreamRecord,
} from '@cairn/shared';
import { and, desc, eq, lt, or, type SQL, sql } from 'drizzle-orm';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { Db } from '../../db/client.js';
import {
  build,
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  message,
  project,
  session,
  todo,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { CHIEF_STOP_ROW_ID_PREFIX } from '../../services/coordinator/coordinator-turns.js';
import { type TeamSession, type TeamThread, teamThread } from './run-target.js';
import { plainObject } from './run-timeline.js';
import { firstLineOf, redactedFirstLine } from './run-timeline-shared.js';

import {
  CHIEF_ERROR_PREFIX,
  coordinatorTodoFilter,
  parentThreadOfTodo,
  VISIBLE_THREAD,
} from './run-trace-items.js';
import {
  isQuotaFailure,
  type RunTraceEnvironment,
  readSessionStream,
  sessionRunStatus,
  streamTraceOf,
} from './run-trace-stream.js';

export interface RunListQuery {
  thread?: string | undefined;
  todo?: string | undefined;
  limit: number;
  before?: string | undefined;
  problems: boolean;
  includeCounts?: boolean | undefined;
}

type Cursor = { at: number; id: string };

function olderThan(at: AnySQLiteColumn, id: AnySQLiteColumn, cursor: Cursor): SQL {
  return or(lt(at, cursor.at), and(eq(at, cursor.at), lt(id, cursor.id))) as SQL;
}

function parseCursor(value: string): Cursor {
  const match = /^(\d+):(.+)$/.exec(value);
  if (match === null) throw new HttpError(400, `cursor ${value}`);
  return { at: Number(match[1]), id: match[2] ?? '' };
}

export function buildStatus(owner: { stop: unknown; errorMessage: string | null }): RunStatus {
  if (owner.stop !== null) return 'stopped';
  if ((owner.errorMessage ?? '') !== '') return 'failed';
  return 'done';
}

type TaskRow = {
  id: string;
  at: number;
  stop: unknown;
  errorMessage: string | null;
  title: string;
  source: string | null;
};

function taskRowOf(db: Db, row: TaskRow): RunListRow {
  const toolCount =
    db
      .select({ n: sql<number>`count(*)` })
      .from(message)
      .where(
        and(
          eq(message.conversationId, row.id),
          sql`json_valid(${message.content}) and json_extract(${message.content}, '$.kind') = 'toolcall'`,
        ),
      )
      .get()?.n ?? 0;
  return {
    id: row.id,
    kind: 'task',
    runPath: runTracePath(row.id),
    threadId: null,
    at: row.at,
    status: buildStatus(row),
    quiet: false,
    firstLine: firstLineOf(row.title),
    woke: false,
    source: row.source ?? '',
    toolCount,
    durationMs: null,
  };
}

function selectTaskRows(db: Db, where: SQL, limit: number): RunListRow[] {
  return db
    .select({
      id: build.id,
      at: build.createdAt,
      stop: build.stop,
      errorMessage: build.errorMessage,
      title: todo.title,
      source: project.name,
    })
    .from(build)
    .innerJoin(todo, eq(todo.id, build.todoId))
    .leftJoin(project, eq(project.id, todo.projectId))
    .where(where)
    .orderBy(desc(build.createdAt), desc(build.id))
    .limit(limit)
    .all()
    .map((row) => taskRowOf(db, row));
}

function taskRows(
  db: Db,
  teamId: string,
  query: RunListQuery,
  cursor: Cursor | null,
): RunListRow[] {
  const conditions: SQL[] = [
    eq(todo.teamId, teamId),
    ...(query.todo === undefined ? [] : [eq(todo.id, query.todo)]),
  ];
  if (query.problems)
    conditions.push(
      sql`(${build.stop} is not null or (${build.errorMessage} is not null and ${build.errorMessage} <> ''))`,
    );
  if (cursor !== null) conditions.push(olderThan(build.createdAt, build.id, cursor));
  return selectTaskRows(db, and(...conditions) as SQL, query.limit + 1);
}

type WorkerListing = {
  owner: TeamSession;
  taskId: string | null;
  taskTitle: string | null;
  taskSeqNum: number | null;
  sourceRef: string | null;
  sourceBuildId: string | null;
  projectName: string | null;
};

type ThreadListing = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  activeRun: unknown;
  projectName: string | null;
};

function workerListings(
  db: Db,
  teamId: string,
  query: RunListQuery,
  cursor: Cursor | null,
): WorkerListing[] {
  const thread = query.thread === undefined ? undefined : teamThread(db, query.thread, teamId);
  if (thread === undefined && query.thread !== undefined) return [];
  const conditions: SQL[] = [eq(session.teamId, teamId)];
  if (query.todo !== undefined) conditions.push(eq(todo.id, query.todo));
  if (thread !== undefined) conditions.push(coordinatorTodoFilter(thread));
  if (cursor !== null) conditions.push(olderThan(session.createdAt, session.id, cursor));
  const rows = db
    .select({
      owner: session,
      taskId: todo.id,
      taskTitle: todo.title,
      taskSeqNum: todo.seqNum,
      sourceRef: todo.sourceRef,
      sourceBuildId: todo.sourceBuildId,
      projectName: project.name,
    })
    .from(session)
    .leftJoin(todo, and(eq(todo.latestBuildId, session.id), eq(todo.teamId, teamId)))
    .leftJoin(project, eq(project.id, todo.projectId))
    .where(and(...conditions))
    .orderBy(desc(session.createdAt), desc(session.id))
    .all();
  const seen = new Set<string>();
  const listings: WorkerListing[] = [];
  for (const row of rows) {
    if (seen.has(row.owner.id)) continue;
    seen.add(row.owner.id);
    listings.push({
      owner: row.owner,
      taskId: row.taskId ?? null,
      taskTitle: row.taskTitle ?? null,
      taskSeqNum: row.taskSeqNum ?? null,
      sourceRef: row.sourceRef ?? null,
      sourceBuildId: row.sourceBuildId ?? null,
      projectName: row.projectName ?? null,
    });
  }
  return listings;
}

function threadListings(
  db: Db,
  teamId: string,
  query: RunListQuery,
  cursor: Cursor | null,
): ThreadListing[] {
  if (query.todo !== undefined) return [];
  const conditions: SQL[] = [
    eq(chiefThread.teamId, teamId),
    sql`${chiefThread.archivedAt} is null`,
    VISIBLE_THREAD,
    ...(query.thread === undefined ? [] : [eq(chiefThread.id, query.thread)]),
  ];
  if (cursor !== null) conditions.push(olderThan(chiefThread.createdAt, chiefThread.id, cursor));
  return db
    .select({
      id: chiefThread.id,
      title: chiefThread.title,
      createdAt: chiefThread.createdAt,
      updatedAt: chiefThread.updatedAt,
      activeRun: chiefThread.activeRun,
      projectName: project.name,
    })
    .from(chiefThread)
    .leftJoin(project, eq(project.id, chiefThread.projectId))
    .where(and(...conditions))
    .orderBy(desc(chiefThread.createdAt), desc(chiefThread.id))
    .all()
    .map((row) => ({
      id: row.id,
      title: row.title,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      activeRun: row.activeRun,
      projectName: row.projectName ?? null,
    }));
}

function cheapSessionStatus(owner: TeamSession): RunStatus {
  if (owner.status === 'failed') return 'failed';
  if (owner.status === 'completed' || owner.status === 'warm_idle' || owner.status === 'disposed')
    return 'done';
  return 'running';
}

function listingParentThread(
  db: Db,
  teamId: string,
  listing: WorkerListing,
): TeamThread | undefined {
  return listing.sourceRef === null && listing.sourceBuildId === null
    ? undefined
    : parentThreadOfTodo(db, teamId, {
        sourceRef: listing.sourceRef,
        sourceBuildId: listing.sourceBuildId,
      });
}

function resolveWorkerStatus(
  db: Db,
  cache: Map<string, StreamRecord[]>,
  owner: TeamSession,
  env: RunTraceEnvironment | undefined,
): RunStatus {
  const cheap = cheapSessionStatus(owner);
  if (cheap !== 'failed') return cheap;
  const stream = streamTraceOf(recordsOf(db, cache, owner.id, env), false);
  return sessionRunStatus(owner, stream);
}

function isProblemStatus(status: RunStatus): boolean {
  return status === 'failed' || status === 'stopped' || status === 'quota';
}

function cheapWorkerListRow(
  db: Db,
  teamId: string,
  listing: WorkerListing,
  status: RunStatus,
): RunListRow {
  const parent = listingParentThread(db, teamId, listing);
  const terminal = status !== 'running';
  return {
    id: listing.owner.id,
    kind: traceOwnerKindForRole(listing.owner.kind),
    runPath: runTracePath(listing.owner.id),
    threadId: parent?.id ?? null,
    at: listing.owner.createdAt,
    status,
    quiet: false,
    firstLine:
      listing.taskTitle === null || listing.taskTitle === ''
        ? listing.owner.id
        : redactedFirstLine(listing.taskTitle),
    woke: false,
    source: listing.projectName,
    toolCount: 0,
    durationMs: terminal
      ? Math.max(0, (listing.owner.closedAt ?? listing.owner.updatedAt) - listing.owner.createdAt)
      : null,
  };
}

function workerListRow(
  db: Db,
  teamId: string,
  listing: WorkerListing,
  status: RunStatus,
  records: readonly StreamRecord[],
): RunListRow {
  const stream = streamTraceOf(records, true);
  const parent = listingParentThread(db, teamId, listing);
  const prompt = stream.items.find((item) => item.kind === 'prompt');
  const firstPrompt =
    prompt !== undefined && prompt.kind === 'prompt' ? firstLineOf(prompt.text) : '';
  const terminal = status !== 'running';
  const lastAt = records.at(-1)?.at;
  return {
    id: listing.owner.id,
    kind: traceOwnerKindForRole(listing.owner.kind),
    runPath: runTracePath(listing.owner.id),
    threadId: parent?.id ?? null,
    at: listing.owner.createdAt,
    status,
    quiet: false,
    firstLine:
      listing.taskTitle !== null && listing.taskTitle !== ''
        ? redactedFirstLine(listing.taskTitle)
        : firstPrompt !== ''
          ? firstPrompt
          : listing.owner.id,
    woke: false,
    source: listing.projectName,
    toolCount: stream.items.filter((item) => item.kind === 'tool').length,
    models: stream.models,
    durationMs: terminal
      ? Math.max(
          0,
          (listing.owner.closedAt ?? lastAt ?? listing.owner.updatedAt) - listing.owner.createdAt,
        )
      : null,
  };
}

function threadStatusOf(db: Db, thread: ThreadListing): RunStatus {
  if (thread.activeRun !== null) return 'running';
  const last = db
    .select({ id: chiefMessage.id, content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, thread.id))
    .orderBy(desc(chiefMessage.createdAt), desc(sql`rowid`))
    .get();
  if (last === undefined) return 'done';
  if (last.id.startsWith(CHIEF_ERROR_PREFIX)) {
    const parsed = chiefTurnErrorContentSchema.safeParse(plainObject(last.content));
    return isQuotaFailure(parsed.success ? parsed.data.message : null, null) ? 'quota' : 'failed';
  }
  if (last.id.startsWith(CHIEF_STOP_ROW_ID_PREFIX)) return 'stopped';
  return 'done';
}

function threadListRow(db: Db, thread: ThreadListing, withCounts: boolean): RunListRow {
  const status = threadStatusOf(db, thread);
  const toolCount = withCounts
    ? (db
        .select({ n: sql<number>`count(*)` })
        .from(chiefMessage)
        .where(
          and(
            eq(chiefMessage.threadId, thread.id),
            sql`json_valid(${chiefMessage.content}) and json_extract(${chiefMessage.content}, '$.kind') = 'toolcall'`,
          ),
        )
        .get()?.n ?? 0)
    : 0;
  const models = withCounts
    ? db
        .selectDistinct({ model: chiefTurnUsage.model })
        .from(chiefTurnUsage)
        .where(eq(chiefTurnUsage.threadId, thread.id))
        .all()
        .map((row) => row.model)
    : [];
  return {
    id: thread.id,
    kind: 'coordinator',
    runPath: runTracePath(thread.id),
    threadId: thread.id,
    at: thread.createdAt,
    status,
    quiet: false,
    firstLine: redactedFirstLine(thread.title),
    woke: false,
    source: thread.projectName,
    toolCount,
    ...(models.length > 0 ? { models } : {}),
    durationMs: status === 'running' ? null : Math.max(0, thread.updatedAt - thread.createdAt),
  };
}

type ListedRun =
  | { kind: 'session'; listing: WorkerListing; row: RunListRow }
  | { kind: 'thread'; thread: ThreadListing; row: RunListRow };

function recordsOf(
  db: Db,
  cache: Map<string, StreamRecord[]>,
  sessionId: string,
  env: RunTraceEnvironment | undefined,
): StreamRecord[] {
  const cached = cache.get(sessionId);
  if (cached !== undefined) return cached;
  const records = readSessionStream(db, sessionId, env).records;
  cache.set(sessionId, records);
  return records;
}

function problemCounts(
  db: Db,
  teamId: string,
  env: RunTraceEnvironment | undefined,
): { threadId: string; count: number }[] {
  const cache = new Map<string, StreamRecord[]>();
  const counts = new Map<string, number>();
  const bump = (threadId: string | null): void => {
    if (threadId === null) return;
    counts.set(threadId, (counts.get(threadId) ?? 0) + 1);
  };
  for (const listing of workerListings(db, teamId, { limit: 50, problems: false }, null)) {
    if (!isProblemStatus(resolveWorkerStatus(db, cache, listing.owner, env))) continue;
    bump(listingParentThread(db, teamId, listing)?.id ?? null);
  }
  for (const thread of threadListings(db, teamId, { limit: 50, problems: false }, null)) {
    if (isProblemStatus(threadStatusOf(db, thread))) bump(thread.id);
  }
  return [...counts.entries()].map(([threadId, count]) => ({ threadId, count }));
}

const newestFirst = (a: RunListRow, b: RunListRow) =>
  b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

function dedupeNewestRuns(rows: readonly RunListRow[]): RunListRow[] {
  const seen = new Set<string>();
  return [...rows].sort(newestFirst).filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

export function listRuns(
  db: Db,
  teamId: string,
  query: RunListQuery,
  env?: RunTraceEnvironment,
): RunListPage {
  if (query.thread !== undefined && teamThread(db, query.thread, teamId) === undefined)
    throw new HttpError(404, `thread ${query.thread}`);
  const cursor = query.before === undefined ? null : parseCursor(query.before);
  const cache = new Map<string, StreamRecord[]>();

  const listings: ListedRun[] = workerListings(db, teamId, query, cursor).map((listing) => ({
    kind: 'session',
    listing,
    row: cheapWorkerListRow(
      db,
      teamId,
      listing,
      resolveWorkerStatus(db, cache, listing.owner, env),
    ),
  }));
  const threadRuns: ListedRun[] = threadListings(db, teamId, query, cursor).map((thread) => ({
    kind: 'thread',
    thread,
    row: threadListRow(db, thread, false),
  }));
  const legacy = query.thread === undefined ? taskRows(db, teamId, query, cursor) : [];
  const combined = dedupeNewestRuns(
    [...listings, ...threadRuns]
      .filter((entry) => !query.problems || isProblemStatus(entry.row.status))
      .map((entry) => entry.row)
      .concat(legacy),
  );
  const pageRows = combined.slice(0, query.limit);
  const pageIds = new Set(pageRows.map((row) => row.id));
  const runs = dedupeNewestRuns(
    [...listings, ...threadRuns]
      .filter((entry) => pageIds.has(entry.row.id))
      .map((entry) =>
        entry.kind === 'session'
          ? workerListRow(
              db,
              teamId,
              entry.listing,
              entry.row.status,
              recordsOf(db, cache, entry.listing.owner.id, env),
            )
          : threadListRow(db, entry.thread, true),
      )
      .concat(legacy.filter((row) => pageIds.has(row.id))),
  ).slice(0, query.limit);
  const last = pageRows.at(-1);
  return {
    runs,
    nextCursor:
      combined.length > query.limit && last !== undefined ? `${last.at}:${last.id}` : null,
    ...(query.includeCounts && cursor === null
      ? { problemCounts: problemCounts(db, teamId, env) }
      : {}),
  };
}
