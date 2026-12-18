import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import { advanceMergeQueues } from '../src/services/task-ship.js';
import { board, CLEAN_A, CONFLICT_A } from './task-merge-harness.js';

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
    const { startOarSessionShip } = await import('../src/services/task-ship.js');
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
});
