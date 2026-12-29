import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { advanceMergeQueues, startOarSessionShip } from '../src/services/tasks/task-ship.js';
import { board, CLEAN_A } from './task-merge-harness.js';

async function twoWaiting(opts: Parameters<typeof board>[0] = {}) {
  const t = await board(opts);
  await t.seedTask('note', 2);
  return t;
}

describe('decoupled landing authorization without Cairn serial merge queue', () => {
  test('two tasks in the same project authorize and start shipping concurrently', async () => {
    const t = await twoWaiting();
    const from = t.sent.length;
    expect((await t.pressMerge('box')).status).toBe(202);
    expect((await t.pressMerge('note')).status).toBe(202);
    expect(t.task('box').ship).toMatchObject({ state: 'shipping', target: 'main' });
    expect(t.task('note').ship).toMatchObject({ state: 'shipping', target: 'main' });
    expect((await t.pressMerge('note')).status).toBe(409);

    await t.answerTestMerge(CLEAN_A, from, 'box');
    await t.answerTestMerge(CLEAN_A, from, 'note');
    await expect.poll(() => t.frameAt(2, 'box')?.clientMessageId).toMatch(/^ship-/);
    await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
  });

  test('archiving a task while its merge is being tested settles cleanly', async () => {
    const t = await twoWaiting();
    const from = t.sent.length;
    expect((await t.pressMerge('box')).status).toBe(202);
    await expect.poll(() => t.testMergeRequest(from, 'box')).toBeDefined();
    t.srv.db.update(todo).set({ archivedAt: nowMs() }).where(eq(todo.id, 'todo_box')).run();
    await t.answerTestMerge(CLEAN_A, from, 'box');
    advanceMergeQueues(oarWorkerDispatchOf(t.srv.ctx));
    expect(t.sessionRow('box')?.ship?.state).toBe('failed');
  });

  test('Coordinator shipping a task returns shipId and moves needs_input to waiting_merge', async () => {
    const t = await twoWaiting();
    t.srv.db.update(todo).set({ phase: 'needs_input' }).where(eq(todo.id, 'todo_note')).run();
    const result = startOarSessionShip(oarWorkerDispatchOf(t.srv.ctx), 'sess_note');
    expect(result.shipId).toMatch(/^ship_/);
    expect('queued' in result).toBe(false);
    expect(t.task('note').phase).toBe('waiting_merge');
  });
});
