import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefThread,
  coordinatorInput,
  schedule,
  session,
  todo as todoTable,
} from '../src/db/schema.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { buildSettleFallbackNotice } from '../src/runtime/coordinator/wake-state.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { syncOarWorkerTodoStatus } from '../src/runtime/oar/worker-todo-sync-lifecycle.js';
import { getTodo } from '../src/runtime/tasks/todo-read.js';
import { settleLandedWaitingMergeTodo } from '../src/state/projects/main-catch-up.js';
import { sectionOf } from '../src/system/owner-state.js';
import { bootServer, seedResearchProject, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function seedThread(s: TestServer, threadId: string): void {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
}

function seedPrWatch(s: TestServer, todoId: string, prNumber: number): void {
  const now = Date.now();
  s.db
    .insert(schedule)
    .values({
      id: `watch-${todoId}-${prNumber}`,
      teamId: s.team.id,
      todoId,
      kind: 'event',
      cron: null,
      at: null,
      tz: 'UTC',
      createdBy: s.user.id,
      prompt: 'Check PR CI status.',
      triggerSpec: {
        source: 'github',
        prSubscription: {
          repo: 'acme/repo',
          prNumber,
          events: ['merged', 'check_failed'],
          maxWakes: 5,
          wakeCount: 0,
          debounceMs: 0,
        },
      },
      enabled: true,
      nextRunAt: now + 60_000,
      createdAt: now,
    })
    .run();
}

describe('active PR watch prevents premature completed status and Done phase (#9481)', () => {
  test('syncOarWorkerTodoStatus keeps building and avoids status=completed. when PR #1 shipped but PR #2 watch is active', async () => {
    const s = await bootServer();
    disposables.push(() => s.dispose());
    const projectId = seedResearchProject(s.db, s.team.id).id;
    const threadId = 'thread-9481-shipped';
    seedThread(s, threadId);
    const dir = mkdtempSync(join(tmpdir(), 'cairn-9481-'));
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new OarStreamStore({ db: s.db, streamsDir: dir });
    const sessionId = 'ws-9481-shipped';
    const todoId = 'todo-9481-shipped';
    const now = Date.now();
    s.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        epochCursors: {},
        parentChiefThreadId: threadId,
        status: 'active',
        runEpoch: 1,
        ship: {
          state: 'shipped',
          target: 'main',
          headSha: 'abc1234',
          prUrl: 'https://github.com/acme/repo/pull/9041',
          at: now - 1000,
        },
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'Multi-PR task',
        spec: 'Watch PR #9042.',
        phase: 'building',
        seqNum: 1,
        phaseAt: now,
        latestBuildId: sessionId,
        hasChanges: true,
        output: 'code',
        mode: 'execute',
      })
      .run();
    seedPrWatch(s, todoId, 9042);
    await store.append({
      sessionId,
      runEpoch: 1,
      records: [
        { oarSeq: 0, at: now + 1, kind: 'assistant', payload: { text: 'PR #9042 watched.' } },
      ],
    });

    s.db.update(session).set({ status: 'completed' }).where(eq(session.id, sessionId)).run();
    const updated = await syncOarWorkerTodoStatus(
      { db: s.db, store, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runEpoch: 1,
        parentChiefThreadId: threadId,
      },
      'completed',
    );
    expect(updated?.phase).toBe('building');
    expect(updated?.section).toBe('working');
    const wakes = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.content).not.toContain('status=completed.');
    expect(wakes[0]?.content).toContain('status=waiting_watch.');
    expect(wakes[0]?.content).toContain('activeWatchSummary');
  });

  test('syncOarWorkerTodoStatus keeps activeWatchSummary and status=waiting_watch. with unmerged changes', async () => {
    const s = await bootServer();
    disposables.push(() => s.dispose());
    const projectId = seedResearchProject(s.db, s.team.id).id;
    const threadId = 'thread-9481-unmerged';
    seedThread(s, threadId);
    const dir = mkdtempSync(join(tmpdir(), 'cairn-9481-'));
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new OarStreamStore({ db: s.db, streamsDir: dir });
    const sessionId = 'ws-9481-unmerged';
    const todoId = 'todo-9481-unmerged';
    const now = Date.now();
    s.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        epochCursors: {},
        parentChiefThreadId: threadId,
        status: 'active',
        runEpoch: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'Unmerged watch task',
        spec: 'Push PR #9043.',
        phase: 'building',
        seqNum: 1,
        phaseAt: now,
        latestBuildId: sessionId,
        hasChanges: true,
        output: 'code',
        mode: 'execute',
      })
      .run();
    seedPrWatch(s, todoId, 9043);
    await store.append({
      sessionId,
      runEpoch: 1,
      records: [
        { oarSeq: 0, at: now + 1, kind: 'assistant', payload: { text: 'Opened PR #9043.' } },
      ],
    });

    s.db.update(session).set({ status: 'completed' }).where(eq(session.id, sessionId)).run();
    const updated = await syncOarWorkerTodoStatus(
      { db: s.db, store, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runEpoch: 1,
        parentChiefThreadId: threadId,
      },
      'completed',
    );
    expect(updated?.phase).toBe('waiting_merge');
    const wakes = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.content).not.toContain('status=completed.');
    expect(wakes[0]?.content).toContain('status=waiting_watch.');
    expect(wakes[0]?.content).toContain('activeWatchSummary');
  });

  test('settleLandedWaitingMergeTodo refuses to mark done when active PR watch remains', async () => {
    const s = await bootServer();
    disposables.push(() => s.dispose());
    const projectId = seedResearchProject(s.db, s.team.id).id;
    const todoId = 'todo-9481-settle';
    const sessionId = 'ws-9481-settle';
    const now = Date.now();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'Multi-PR task',
        spec: 'Two PRs.',
        phase: 'waiting_merge',
        seqNum: 1,
        phaseAt: now,
        latestBuildId: sessionId,
        hasChanges: true,
        output: 'code',
        mode: 'execute',
      })
      .run();
    seedPrWatch(s, todoId, 9044);

    const settled = settleLandedWaitingMergeTodo({ db: s.db, hub: s.hub }, sessionId);
    expect(settled).toBe(false);
    const row = s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get();
    expect(row?.phase).toBe('waiting_merge');
  });

  test('sectionOf, getTodo, and buildSettleFallbackNotice keep active watch out of done', async () => {
    const s = await bootServer();
    disposables.push(() => s.dispose());
    const projectId = seedResearchProject(s.db, s.team.id).id;
    const todoId = 'todo-9481-section';
    const now = Date.now();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'Done-phase watch task',
        spec: 'Watch PR #9045.',
        phase: 'done',
        seqNum: 1,
        phaseAt: now,
        hasChanges: false,
        output: 'code',
        mode: 'execute',
      })
      .run();
    seedPrWatch(s, todoId, 9045);

    const view = getTodo({ db: s.db }, todoId);
    expect(view?.waitingOn?.on).toBe('watch');
    expect(view?.section).toBe('working');
    expect(
      sectionOf(
        { phase: 'done', phaseAt: now, archivedAt: null },
        null,
        now,
        false,
        false,
        false,
        true,
      ),
    ).toBe('working');
    expect(
      sectionOf(
        { phase: 'done', phaseAt: now, archivedAt: now },
        null,
        now,
        false,
        false,
        false,
        true,
      ),
    ).toBe('resolved');
    expect(
      buildSettleFallbackNotice('Worker completed with status=completed. Task is NOT completed.'),
    ).toBeNull();
  });
});
