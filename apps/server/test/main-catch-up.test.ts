import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, session as sessionTable, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { sweepWaitingTaskTests } from '../src/services/projects/main-catch-up.js';
import { advanceMergeQueues } from '../src/services/tasks/task-ship.js';
import {
  board,
  CLEAN_A,
  CONFLICT_A,
  catchUpAt,
  conflictAt,
  LOCAL_PATH,
  MAIN_A,
  MAIN_B,
} from './task-merge-harness.js';

describe('when main moves, a waiting task is only test-merged and marked', () => {
  test('a conflicting task gets a quiet mark and nothing is handed back; a clean test clears it', async () => {
    const t = await board();
    let from = t.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    const request = await t.answerTestMerge(CONFLICT_A, from);
    expect(request).toMatchObject({ baseBranch: 'main', source: { kind: 'origin' } });
    await expect
      .poll(() => t.task().mergeConflict)
      .toEqual({ state: 'conflict', files: ['src/board.tsx'] });
    expect(t.task().phase).toBe('waiting_merge');
    expect(t.catchUps()).toHaveLength(0);

    from = t.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    expect(t.sent.slice(from).some((e) => e.type === 'workspace.test_merge')).toBe(false);
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs() + 6 * 60_000);
    await t.answerTestMerge(CLEAN_A, from);
    await expect.poll(() => t.task().mergeConflict).toBeUndefined();
  });

  test('an archived task or one whose runner is offline is not tested', async () => {
    const t = await board();
    t.srv.db.update(todo).set({ archivedAt: nowMs() }).where(eq(todo.id, 'todo_box')).run();
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    t.srv.db.update(todo).set({ archivedAt: null }).where(eq(todo.id, 'todo_box')).run();
    t.disconnect();
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs() + 6 * 60_000);
    expect(t.sent.some((e) => e.type === 'workspace.test_merge')).toBe(false);
  });
});

describe('a waiting task whose branch is already in main', () => {
  test('is settled to done by the next background test', async () => {
    const t = await board();
    const from = t.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    await t.answerTestMerge({ status: 'contained', baseSha: MAIN_A }, from);
    await expect.poll(() => t.task().phase).toBe('done');
  });

  test('settles eligible needs_input without parked question, but spares prior-landed needs_input discussions', async () => {
    const t = await board();
    t.srv.db
      .update(todo)
      .set({ phase: 'needs_input', hasChanges: true })
      .where(eq(todo.id, 'todo_box'))
      .run();
    const from = t.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    await t.answerTestMerge({ status: 'contained', baseSha: MAIN_A }, from);
    await expect.poll(() => t.task().phase).toBe('done');

    const t2 = await board();
    t2.srv.db
      .update(todo)
      .set({ phase: 'needs_input', hasChanges: true })
      .where(eq(todo.id, 'todo_box'))
      .run();
    t2.srv.db
      .update(sessionTable)
      .set({ ship: { state: 'shipped', target: 'main', headSha: MAIN_A, at: nowMs() } })
      .where(eq(sessionTable.id, 'sess_box'))
      .run();
    const from2 = t2.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t2.srv.ctx), nowMs() + 6 * 60_000);
    expect(t2.sent.slice(from2).some((e) => e.type === 'workspace.test_merge')).toBe(false);
    expect(t2.task().phase).toBe('needs_input');

    const t3 = await board();
    t3.srv.db
      .update(todo)
      .set({ phase: 'needs_input', hasChanges: true })
      .where(eq(todo.id, 'todo_box'))
      .run();
    const coordThreadId = t3.srv.db.select().from(chiefThread).all()[0]?.id ?? '';
    if (!coordThreadId) throw new Error('expected seeded chiefThread');
    t3.srv.db
      .insert(chiefMessage)
      .values({
        id: 'parked-q-box',
        threadId: coordThreadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: 'ask_user_question',
          requestId: 'parked-q-box',
          status: 'pending',
          parkedAt: nowMs(),
          questions: [{ header: 'Design', question: 'Which option?', options: [{ label: 'A' }] }],
          answers: null,
          askedFor: ['oar-question-session:sess_box'],
        }),
        projectId: null,
        createdAt: nowMs(),
      })
      .run();
    const from3 = t3.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t3.srv.ctx), nowMs() + 12 * 60_000);
    expect(t3.sent.slice(from3).some((e) => e.type === 'workspace.test_merge')).toBe(false);
    expect(t3.task().phase).toBe('needs_input');
  });
});

describe('pressing 合并 tests against main at that moment', () => {
  test('a clean branch goes straight to the merge turn', async () => {
    const t = await board();
    const from = t.sent.length;
    expect((await t.pressMerge()).status).toBe(202);
    await t.answerTestMerge(CLEAN_A, from);
    await expect.poll(() => t.frameAt(2)?.clientMessageId).toMatch(/^ship-/);
    expect(t.catchUps()).toHaveLength(0);
  });

  test('a conflict catches up first, then merges, and a landing tests the other waiting tasks', async () => {
    const t = await board();
    await t.seedTask('other', 2);
    await t.catchUpThenAnswer();
    expect(t.catchUps()[0]?.text).toContain('git fetch origin main');
    expect(t.catchUps()[0]?.text).toContain('redesign the board page');
    expect(t.task()).toMatchObject({ phase: 'building', mergeConflict: { state: 'handing_back' } });
    expect((await t.pressMerge()).status).toBe(409);

    const wakesBefore = t.coordinatorWakes().length;
    const from = t.sent.length;
    await t.finishTurn(2, 'Merged main and rebuilt the count box on the new board.');
    expect(t.task().phase).toBe('waiting_merge');
    await t.answerTestMerge(CLEAN_A, from);
    await expect.poll(() => t.frameAt(3)?.clientMessageId).toMatch(/^ship-/);
    expect(t.task().mergeConflict).toBeUndefined();
    expect(t.coordinatorWakes()).toHaveLength(wakesBefore);

    const landed = t.sent.length;
    await t.finishShip(3);
    expect(t.sessionRow()?.ship).toMatchObject({ state: 'shipped', target: 'main' });
    const request = await t.answerTestMerge(CONFLICT_A, landed);
    expect(request.workspace).toContain('sess-other');
    await expect.poll(() => t.task('other').mergeConflict?.state).toBe('conflict');
  });

  test('an agent that needs the owner leaves the task stuck with one notice and ends the merge', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    await t.finishTurn(2, 'NEEDS_OWNER: main removed the board header the box sits in');
    expect(t.task()).toMatchObject({
      phase: 'waiting_merge',
      mergeConflict: {
        state: 'stuck',
        files: ['src/board.tsx'],
        reason: 'main removed the board header the box sits in',
      },
    });
    expect(t.sessionRow()?.ship).toBeNull();
    expect(t.stuckNotices()).toHaveLength(1);
    expect(t.frameAt(3)).toBeUndefined();

    const reply = await t.srv.app.request('/api/oar/sessions/sess_box/input', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Put the box in the new sidebar instead.',
        clientMessageId: 'cm-owner',
      }),
    });
    expect(reply.status).toBe(200);
    expect(t.task().mergeConflict).toBeUndefined();
  });

  test('a catch-up that still conflicts with the same main is stuck, naming the files', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    const from = t.sent.length;
    await t.finishTurn(2, 'Done.');
    await t.answerTestMerge(CONFLICT_A, from);
    await expect.poll(() => t.task().mergeConflict?.state).toBe('stuck');
    expect(t.task().mergeConflict).toMatchObject({ reason: 'src/board.tsx' });
    expect(t.stuckNotices()).toHaveLength(1);
    expect(t.sessionRow()?.ship).toBeNull();
  });

  test('main moving again during the catch-up catches up once more against the newer main', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    const from = t.sent.length;
    await t.finishTurn(2, 'Merged main.');
    await t.answerTestMerge({ status: 'conflict', ...conflictAt(MAIN_B) }, from);
    await expect.poll(() => t.frameAt(3)?.clientMessageId).toMatch(catchUpAt(MAIN_B));
    expect(t.catchUps()).toHaveLength(2);
    expect(t.stuckNotices()).toHaveLength(0);
    expect(t.task().mergeConflict).toEqual({ state: 'handing_back' });
  });

  test('a runner that goes offline during the catch-up leaves the task waiting on that machine', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    t.disconnect();
    expect(t.task()).toMatchObject({
      phase: 'building',
      mergeConflict: { state: 'handing_back' },
      waitingOn: { on: 'machine', waitingFor: { name: 'tw-dev' } },
    });
  });

  test('a catch-up that runs out of quota keeps catching up', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    await t.finishTurn(2, '', 'rate_limited');
    expect(t.task()).toMatchObject({ phase: 'building', mergeConflict: { state: 'handing_back' } });
    expect(t.stuckNotices()).toHaveLength(0);
    expect(t.catchUps()).toHaveLength(1);
  });

  test('the owner stopping the catch-up clears the mark and ends the merge', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    await t.postStatus(2, 'active');
    expect((await t.pressStop()).status).toBe(200);
    expect(t.task()).toMatchObject({ phase: 'waiting_merge' });
    expect(t.task().mergeConflict).toBeUndefined();
    expect(t.sessionRow()?.ship).toBeNull();
    expect(t.stuckNotices()).toHaveLength(0);
    expect((await t.pressMerge()).status).toBe(202);
  });

  test('pressing 合并 again after stopping a catch-up catches up again against the same main', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    await t.postStatus(2, 'active');
    expect((await t.pressStop()).status).toBe(200);
    const from = t.sent.length;
    expect((await t.pressMerge()).status).toBe(202);
    await t.answerTestMerge(CONFLICT_A, from);
    await expect.poll(() => t.frameAt(3)?.clientMessageId).toMatch(catchUpAt(MAIN_A));
    expect(t.catchUps()).toHaveLength(2);
  });

  test('the owner stopping the merge turn ends the merge so it can be pressed again', async () => {
    const t = await board();
    const from = t.sent.length;
    expect((await t.pressMerge()).status).toBe(202);
    await t.answerTestMerge(CLEAN_A, from);
    await expect.poll(() => t.frameAt(2)?.clientMessageId).toMatch(/^ship-/);
    await t.postStatus(2, 'active');
    expect((await t.pressStop()).status).toBe(200);
    expect(t.sessionRow()?.ship?.state).toBe('failed');
    expect(t.task().phase).toBe('waiting_merge');
    expect((await t.pressMerge()).status).toBe(202);
  });

  test('background testMerge returning contained does not mark todo done while a concurrent ship is active', async () => {
    const t = await board();
    const bgFrom = t.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    await expect
      .poll(() => t.sent.slice(bgFrom).some((f) => f.type === 'workspace.test_merge'))
      .toBe(true);

    expect((await t.pressMerge()).status).toBe(202);
    expect(t.sessionRow()?.ship?.state).toBe('shipping');

    await t.answerTestMerge({ status: 'contained', baseSha: MAIN_A }, bgFrom);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(t.task().phase).toBe('waiting_merge');
    expect(t.sessionRow()?.ship?.state).toBe('shipping');

    advanceMergeQueues(oarWorkerDispatchOf(t.srv.ctx));
    expect(t.task().phase).toBe('waiting_merge');
    expect(t.sessionRow()?.ship?.state).toBe('shipping');
  });

  test('a local project is tested against and caught up from the owner’s checkout', async () => {
    const t = await board({ repoKind: 'local' });
    const from = t.sent.length;
    expect((await t.pressMerge()).status).toBe(202);
    const request = await t.answerTestMerge(CONFLICT_A, from);
    expect(request.source).toEqual({ kind: 'local', path: LOCAL_PATH });
    await expect.poll(() => t.catchUps()[0]?.text).toContain(`git fetch "${LOCAL_PATH}" main`);
  });
});
