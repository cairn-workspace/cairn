import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { project, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { advanceMergeQueues } from '../src/services/tasks/task-ship.js';
import { board, CLEAN_A, CONFLICT_A, conflictAt, type Sent } from './task-merge-harness.js';

const MAIN_AFTER_BOX = 'c'.repeat(40);

async function twoWaiting(opts: Parameters<typeof board>[0] = {}) {
  const t = await board(opts);
  await t.seedTask('note', 2);
  return t;
}

describe('merges of one project and base run one at a time', () => {
  test('a second 合并 waits its turn, then merges onto main as the first one left it', async () => {
    const t = await twoWaiting();
    const from = t.sent.length;
    expect((await t.pressMerge('box')).status).toBe(202);
    await t.answerTestMerge(CLEAN_A, from, 'box');
    await expect.poll(() => t.frameAt(2, 'box')?.clientMessageId).toMatch(/^ship-/);
    expect(t.task('box')).toMatchObject({ section: 'working', ship: { state: 'shipping' } });

    expect((await t.pressMerge('note')).status).toBe(202);
    expect(t.task('note')).toMatchObject({
      phase: 'waiting_merge',
      section: 'working',
      ship: { state: 'queued', target: 'main', ahead: 1 },
    });
    expect(t.testMergeRequest(from, 'note')).toBeUndefined();
    expect((await t.pressMerge('note')).status).toBe(409);

    const landed = t.sent.length;
    await t.finishShip(2, 'box');
    expect(t.sessionRow('box')?.ship?.state).toBe('shipped');
    const request = await t.answerTestMerge(
      { status: 'clean', baseSha: MAIN_AFTER_BOX },
      landed,
      'note',
    );
    expect(request).toMatchObject({ baseBranch: 'main' });
    await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
    expect(t.task('note').ship).toMatchObject({ state: 'shipping' });
  });

  test('a catch-up started by 合并 holds the turn; when it is stuck the next task goes', async () => {
    const t = await twoWaiting();
    await t.catchUpThenAnswer();
    expect((await t.pressMerge('note')).status).toBe(202);
    expect(t.task('note').ship).toMatchObject({ state: 'queued', ahead: 1 });

    const from = t.sent.length;
    await t.finishTurn(2, 'NEEDS_OWNER: main removed the board header the box sits in');
    expect(t.task('box').mergeConflict?.state).toBe('stuck');
    await t.answerTestMerge(CLEAN_A, from, 'note');
    await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
  });

  test('the owner stopping the merging task lets the next one go', async () => {
    const t = await twoWaiting();
    const from = t.sent.length;
    expect((await t.pressMerge('box')).status).toBe(202);
    await t.answerTestMerge(CLEAN_A, from, 'box');
    await expect.poll(() => t.frameAt(2, 'box')).toBeDefined();
    expect((await t.pressMerge('note')).status).toBe(202);
    await t.postStatus(2, 'active', 'box');
    const stopped = t.sent.length;
    expect((await t.pressStop('box')).status).toBe(200);
    await t.answerTestMerge(CLEAN_A, stopped, 'note');
    await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
  });

  test('archiving a queued task takes it out of the line', async () => {
    const t = await twoWaiting();
    await t.seedTask('chip', 3);
    await t.catchUpThenAnswer();
    expect((await t.pressMerge('note')).status).toBe(202);
    expect((await t.pressMerge('chip')).status).toBe(202);
    expect(t.task('chip').ship).toMatchObject({ state: 'queued', ahead: 2 });

    t.srv.db.update(todo).set({ archivedAt: nowMs() }).where(eq(todo.id, 'todo_note')).run();
    advanceMergeQueues(oarWorkerDispatchOf(t.srv.ctx));
    expect(t.task('chip').ship).toMatchObject({ state: 'queued', ahead: 1 });
    expect(t.sessionRow('note')?.ship).toBeNull();
  });

  test('a message to a queued task takes it out of the line', async () => {
    const t = await twoWaiting();
    await t.catchUpThenAnswer();
    expect((await t.pressMerge('note')).status).toBe(202);
    const reply = await t.srv.app.request('/api/oar/sessions/sess_note/input', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Also round the corners.', clientMessageId: 'cm-note' }),
    });
    expect(reply.status).toBe(200);
    expect(t.task('note').ship).toBeUndefined();
    expect(t.sessionRow('note')?.ship).toBeNull();
  });

  test('a merging task whose runner goes offline lets the next one go; a queued task waits on its offline runner', async () => {
    const t = await board();
    await t.seedTask('note', 2, 'b');
    await t.seedTask('chip', 3, 'a');
    await t.catchUpThenAnswer();
    expect((await t.pressMerge('note')).status).toBe(202);
    expect((await t.pressMerge('chip')).status).toBe(202);

    t.disconnect('a');
    expect(t.task('chip')).toMatchObject({
      ship: { state: 'queued' },
      waitingOn: { on: 'machine', waitingFor: { name: 'tw-dev' } },
    });
    const from = t.sent.length;
    advanceMergeQueues(oarWorkerDispatchOf(t.srv.ctx));
    await t.answerTestMerge(CLEAN_A, from, 'note');
    await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
    expect(t.task('chip').ship).toMatchObject({ state: 'queued' });
  });

  test('a project that lands through its own ship instruction waits in the same line, and each turn runs that instruction', async () => {
    const t = await twoWaiting({
      shipInstruction: 'Run node scripts/ship.mjs, which queues landings.',
    });
    const from = t.sent.length;
    expect((await t.pressMerge('box')).status).toBe(202);
    await t.answerTestMerge(CLEAN_A, from, 'box');
    await expect.poll(() => t.frameAt(2, 'box')?.clientMessageId).toMatch(/^ship-/);
    expect(JSON.stringify(t.frameAt(2, 'box'))).toContain('scripts/ship.mjs');

    expect((await t.pressMerge('note')).status).toBe(202);
    expect(t.task('note')).toMatchObject({
      section: 'working',
      ship: { state: 'queued', target: 'main', ahead: 1 },
    });
    expect(t.testMergeRequest(from, 'note')).toBeUndefined();

    const landed = t.sent.length;
    await t.finishShip(2, 'box');
    await t.answerTestMerge({ status: 'clean', baseSha: MAIN_AFTER_BOX }, landed, 'note');
    await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
    expect(JSON.stringify(t.frameAt(2, 'note'))).toContain('scripts/ship.mjs');
  });

  test('the Coordinator shipping a task behind another says it is queued and leaves it waiting', async () => {
    const t = await twoWaiting();
    await t.catchUpThenAnswer();
    const { startOarSessionShip } = await import('../src/services/tasks/task-ship.js');
    const result = await startOarSessionShip(oarWorkerDispatchOf(t.srv.ctx), 'sess_note');
    expect(result).toMatchObject({ queued: true, ahead: 1 });
    expect(t.task('note').phase).toBe('waiting_merge');
  });
});

describe('conflict test of a queued task', () => {
  test('the queued task is tested against main when its turn starts, not when it is pressed', async () => {
    const t = await twoWaiting();
    const from = t.sent.length;
    expect((await t.pressMerge('box')).status).toBe(202);
    await t.answerTestMerge(CLEAN_A, from, 'box');
    expect((await t.pressMerge('note')).status).toBe(202);
    expect(t.testMergeRequest(from, 'note')).toBeUndefined();
    const landed = t.sent.length;
    await t.finishShip(2, 'box');
    await t.answerTestMerge(CONFLICT_A, landed, 'note');
    await expect.poll(() => t.task('note').mergeConflict).toEqual({ state: 'handing_back' });
  });

  test('failed catch-up hand-back in beginMerge releases shipping and advances the next queued task', async () => {
    const t = await twoWaiting();
    const from = t.sent.length;
    expect((await t.pressMerge('box')).status).toBe(202);
    expect((await t.pressMerge('note')).status).toBe(202);
    expect(t.task('note').ship).toMatchObject({ state: 'queued', ahead: 1 });

    const origSend = t.srv.ctx.machineHub.sendToMachine.bind(t.srv.ctx.machineHub);
    const spy = vi
      .spyOn(t.srv.ctx.machineHub, 'sendToMachine')
      .mockImplementation((machineId, payload) => {
        if (
          typeof payload === 'object' &&
          payload !== null &&
          'sessionId' in payload &&
          payload.sessionId === 'sess_box'
        ) {
          throw new Error('relay_failed');
        }
        return origSend(machineId, payload);
      });

    try {
      const beforeAdvance = t.sent.length;
      await t.answerTestMerge(CONFLICT_A, from, 'box');
      await expect.poll(() => t.sessionRow('box')?.ship).toBeNull();
      await expect.poll(() => t.sessionRow('note')?.ship?.state).toBe('shipping');
      await t.answerTestMerge(CLEAN_A, beforeAdvance, 'note');
      await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
    } finally {
      spy.mockRestore();
    }
  });

  test('failed catch-up hand-back in continueMergeAfterCatchUp releases shipping and advances the queue', async () => {
    const t = await twoWaiting();
    await t.catchUpThenAnswer();
    expect((await t.pressMerge('note')).status).toBe(202);
    expect(t.task('note').ship).toMatchObject({ state: 'queued', ahead: 1 });

    const from = t.sent.length;
    await t.finishTurn(2, 'Merged main and resolved conflicts.');

    const origSend = t.srv.ctx.machineHub.sendToMachine.bind(t.srv.ctx.machineHub);
    const spy = vi
      .spyOn(t.srv.ctx.machineHub, 'sendToMachine')
      .mockImplementation((machineId, payload) => {
        if (
          typeof payload === 'object' &&
          payload !== null &&
          'sessionId' in payload &&
          payload.sessionId === 'sess_box'
        ) {
          throw new Error('relay_failed');
        }
        return origSend(machineId, payload);
      });

    try {
      const beforeAdvance = t.sent.length;
      await t.answerTestMerge({ status: 'conflict', ...conflictAt(MAIN_AFTER_BOX) }, from, 'box');
      await expect.poll(() => t.sessionRow('box')?.ship).toBeNull();
      expect(t.task('box').mergeConflict).toBeUndefined();
      await expect.poll(() => t.sessionRow('note')?.ship?.state).toBe('shipping');
      await t.answerTestMerge(CLEAN_A, beforeAdvance, 'note');
      await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('a merge that ends before its turn settles still lets the next task go', () => {
  test('stopping a merge before its runner starts the turn', async () => {
    const t = await twoWaiting();
    const from = t.sent.length;
    expect((await t.pressMerge('box')).status).toBe(202);
    await t.answerTestMerge(CLEAN_A, from, 'box');
    await expect.poll(() => t.frameAt(2, 'box')?.clientMessageId).toMatch(/^ship-/);
    expect((await t.pressMerge('note')).status).toBe(202);
    const stopped = t.sent.length;
    expect((await t.pressStop('box')).status).toBe(200);
    expect(t.task('box').ship).toMatchObject({ state: 'failed' });
    await t.answerTestMerge(CLEAN_A, stopped, 'note');
    await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
  });

  test('archiving a task while it catches up with main', async () => {
    const t = await twoWaiting();
    await t.catchUpThenAnswer();
    expect((await t.pressMerge('note')).status).toBe(202);
    await t.postStatus(2, 'active', 'box');
    const archiving = t.sent.length;
    const archived = await t.srv.app.request('/api/todos/todo_box/archive', { method: 'POST' });
    expect(archived.status).toBe(200);
    await t.postStatus(2, 'disposed', 'box');
    expect(t.sessionRow('box')?.ship).toBeNull();
    await t.answerTestMerge(CLEAN_A, archiving, 'note');
    await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
  });

  test.each(['warm_idle', 'completed'])(
    'archiving a task (%s) while its merge is being tested',
    async (status) => {
      const t = await twoWaiting();
      if (status !== t.sessionRow('box')?.status) await t.postStatus(1, status, 'box');
      const from = t.sent.length;
      expect((await t.pressMerge('box')).status).toBe(202);
      await expect.poll(() => t.testMergeRequest(from, 'box') !== undefined).toBe(true);
      expect((await t.pressMerge('note')).status).toBe(202);
      const archived = await t.srv.app.request('/api/todos/todo_box/archive', { method: 'POST' });
      expect(archived.status).toBe(200);
      await t.answerTestMerge(CONFLICT_A, from, 'box');
      await t.answerTestMerge(CLEAN_A, from, 'note');
      await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
      expect(t.sessionRow('box')?.mergeConflict?.state).not.toBe('handing_back');
      const promptsToBox = t.sent
        .slice(from)
        .filter(
          (e) =>
            e.sessionId === 'sess_box' &&
            (e.type === 'oar.worker' || e.type === 'oar.worker.input'),
        );
      expect(promptsToBox).toEqual([]);
    },
  );

  test('a task that finished a follow-up moments ago catches up with main and merges', async () => {
    const t = await twoWaiting();
    const followup = await t.srv.app.request('/api/oar/sessions/sess_box/input', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Make the count box blue.', clientMessageId: 'cm-box-blue' }),
    });
    expect(followup.status).toBe(200);
    await expect.poll(() => t.frameAt(2, 'box') !== undefined).toBe(true);
    await t.postStatus(2, 'active', 'box');
    await t.appendAsRunner(2, [
      { kind: 'assistant', payload: { text: 'Made the count box blue.' } },
    ]);
    await t.postStatus(2, 'completed', 'box');
    await t.postStatus(2, 'warm_idle', 'box');
    expect(t.task('box').phase).toBe('waiting_merge');

    const from = t.sent.length;
    expect((await t.pressMerge('box')).status).toBe(202);
    await t.answerTestMerge(CONFLICT_A, from, 'box');
    const catchUpInput = () =>
      t.sent
        .slice(from)
        .find(
          (e) =>
            e.type === 'oar.worker.input' &&
            e.sessionId === 'sess_box' &&
            String(e.clientMessageId).startsWith('main-catch-up-'),
        );
    await expect.poll(() => catchUpInput() !== undefined).toBe(true);
    const { text, clientMessageId } = catchUpInput() as Sent & {
      text: string;
      clientMessageId: string;
    };
    await t.postStatus(2, 'active', 'box');
    await t.appendAsRunner(2, [
      { kind: 'user', payload: { text, clientMessageId } },
      {
        kind: 'lifecycle',
        payload: {
          event: 'input_delivery',
          clientMessageId,
          outcome: 'landed',
        },
      },
      { kind: 'assistant', payload: { text: 'Merged main in; the box sits in the new header.' } },
    ]);
    const caughtUp = t.sent.length;
    await t.postStatus(2, 'completed', 'box');
    await t.answerTestMerge(CLEAN_A, caughtUp, 'box');
    await expect.poll(() => t.frameAt(3, 'box')?.clientMessageId).toMatch(/^ship-/);
  });

  test('a catch-up that cannot be handed back', async () => {
    const t = await twoWaiting();
    const from = t.sent.length;
    expect((await t.pressMerge('box')).status).toBe(202);
    await expect.poll(() => t.testMergeRequest(from, 'box') !== undefined).toBe(true);
    t.srv.db.update(project).set({ archivedAt: nowMs() }).where(eq(project.id, 'proj_board')).run();
    await t.answerTestMerge(CONFLICT_A, from, 'box');
    await expect.poll(() => t.sessionRow('box')?.ship ?? null).toBeNull();
    t.srv.db.update(project).set({ archivedAt: null }).where(eq(project.id, 'proj_board')).run();
    const pressed = t.sent.length;
    expect((await t.pressMerge('note')).status).toBe(202);
    await t.answerTestMerge(CLEAN_A, pressed, 'note');
    await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
  });

  test('the Coordinator shipping a run that a newer run of its task replaced', async () => {
    const t = await twoWaiting();
    t.srv.db
      .update(todo)
      .set({ latestBuildId: 'sess_note_rework' })
      .where(eq(todo.id, 'todo_note'))
      .run();
    const { startOarSessionShip } = await import('../src/services/tasks/task-ship.js');
    await expect(startOarSessionShip(oarWorkerDispatchOf(t.srv.ctx), 'sess_note')).rejects.toThrow(
      /not bound to a project task/,
    );
    expect(t.sessionRow('note')?.ship ?? null).toBeNull();
  });
});

describe('tasks pressed in the same millisecond', () => {
  test('wait in the order they were pressed and each reads its own place', async () => {
    const t = await twoWaiting();
    await t.seedTask('chip', 3);
    const from = t.sent.length;
    expect((await t.pressMerge('box')).status).toBe(202);
    await t.answerTestMerge(CLEAN_A, from, 'box');
    await expect.poll(() => t.frameAt(2, 'box')?.clientMessageId).toMatch(/^ship-/);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10_000 });
    expect((await t.pressMerge('chip')).status).toBe(202);
    expect((await t.pressMerge('note')).status).toBe(202);
    vi.useRealTimers();
    expect(t.task('chip').ship).toMatchObject({ state: 'queued', ahead: 1 });
    expect(t.task('note').ship).toMatchObject({ state: 'queued', ahead: 2 });
    const landed = t.sent.length;
    await t.finishShip(2, 'box');
    await t.answerTestMerge(CLEAN_A, landed, 'chip');
    expect(t.testMergeRequest(landed, 'note')).toBeUndefined();
  });
});
