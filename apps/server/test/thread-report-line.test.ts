import { threadReportContentSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { build, chiefMessage, chiefThread, todo } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { getTodo } from '../src/runtime/tasks/todo-read.js';
import { setTodoPhase } from '../src/runtime/tasks/todos.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import { addChiefWatch, postThreadReport } from '../src/services/coordinator/wakes.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

function deps() {
  return {
    db: H.s.db,
    hub: H.s.hub,
    convHub: H.s.convHub,
    machineHub: H.s.machineHub,
    user: H.s.user,
  };
}

function startSession() {
  const todoId = 'report-todo';
  H.s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: H.teamId,
      projectId: H.projectId,
      title: 'Export the board',
      spec: 'Add an export.',
      phase: 'todo',
      phaseAt: 1,
      seqNum: 3,
    })
    .run();
  const buildId = newRecordId();
  H.s.db
    .insert(build)
    .values({
      id: buildId,
      todoId,
      withPlan: false,
      prevPhase: 'todo',
      triggerSource: 'user',
      createdAt: nowMs(),
    })
    .run();
  H.s.db
    .update(todo)
    .set({ phase: 'building', latestBuildId: buildId })
    .where(eq(todo.id, todoId))
    .run();
  const stepRow = { id: newRecordId(), buildId, status: 'claimed' as const };
  return { todoId, buildId, stepRow };
}

function reportLineOf(buildId: string) {
  return H.s.db.select().from(build).where(eq(build.id, buildId)).get()!.reportLine;
}

function reports(threadId?: string) {
  return H.s.db
    .select()
    .from(chiefMessage)
    .all()
    .filter((row) => threadId === undefined || row.threadId === threadId)
    .filter((row) => String(row.content).includes('thread-report'))
    .map((row) => ({
      threadId: row.threadId,
      raw: JSON.parse(String(row.content)) as Record<string, unknown>,
      content: threadReportContentSchema.parse(JSON.parse(String(row.content))),
    }));
}

describe('D65 report line on every thread', () => {
  test('an unwatched thread reaching failed writes a coordinator report with the session own line', () => {
    const { todoId, buildId } = startSession();
    H.s.db
      .update(build)
      .set({
        reportLine: 'Export added; 12 tests pass, CSV and JSON verified.',
        errorMessage: '401 Unauthorized: invalid x-api-key',
        failureCode: 'auth',
      })
      .where(eq(build.id, buildId))
      .run();
    setTodoPhase(deps(), todoId, 'failed');
    const last = reports().at(-1)!;
    const coordinator = coordinatorThreadRow(deps(), ensureChief(deps(), H.teamId));
    expect(last.threadId).toBe(coordinator.id);
    expect(last.content.phase).toBe('failed');
    expect(last.content.todoId).toBe(todoId);
    expect(last.content.line).toBe('Export added; 12 tests pass, CSV and JSON verified.');
    expect(reportLineOf(buildId)).toBe('Export added; 12 tests pass, CSV and JSON verified.');
  });
});

describe('thread-report dedupe', () => {
  test('posts only one report for same todo/build/phase and no fromThreadId mirror duplicate', () => {
    const { todoId } = startSession();
    const record = getTodo({ db: H.s.db }, todoId);
    if (record === null) throw new Error('expected todo record');
    const chiefRow = ensureChief(deps(), H.teamId);

    // A second coordinator thread for the same project (would previously trigger mirror).
    const projectThreadId = `chief-thread-project-${H.projectId}`;
    H.s.db
      .insert(chiefThread)
      .values({
        id: projectThreadId,
        chiefId: chiefRow.id,
        userId: H.userId,
        teamId: H.teamId,
        projectId: H.projectId,
        title: 'Project thread',
        createdAt: 1,
        updatedAt: 1,
        sessionRuntime: 'pi',
        sessionId: `sess-${projectThreadId}`,
        sessionOpenedAt: 1,
        toolDefHashes: {},
        toolResultHashes: {},
        activeRun: null,
        archivedAt: null,
      })
      .onConflictDoNothing()
      .run();

    // Watch the todo from the main thread.
    addChiefWatch(deps(), {
      teamId: H.teamId,
      todo: record,
      projectName: 'proj',
      threadId: H.threadId,
      reason: 'test',
    });

    postThreadReport(deps(), record, 'done', 'done line');
    postThreadReport(deps(), record, 'done', 'done line');

    const all = H.s.db.select().from(chiefMessage).all();
    const reportRows = all.filter((row) => {
      try {
        const c = JSON.parse(String(row.content));
        return c?.kind === 'thread-report' && c?.todoId === todoId && c?.phase === 'done';
      } catch {
        return false;
      }
    });

    // Only one report total (no mirror duplicate, no double-post duplicate).
    expect(reportRows).toHaveLength(1);
    expect(reportRows[0]!.threadId).toBe(H.threadId);
    const content = JSON.parse(String(reportRows[0]!.content));
    expect(content.fromThreadId).toBeUndefined();
  });
});
