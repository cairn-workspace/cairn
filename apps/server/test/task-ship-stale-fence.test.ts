import { describe, expect, test } from 'vitest';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { endMergeOfStoppedSession } from '../src/services/tasks/task-ship.js';
import { board, CLEAN_A, CONFLICT_A } from './task-merge-harness.js';

describe('task-ship stale shipId fence', () => {
  test('stale beginMerge conflict does not hijack newer ship', async () => {
    const t = await board();
    const f1 = t.sent.length;
    expect((await t.pressMerge('box')).status).toBe(202);
    await expect.poll(() => t.testMergeRequest(f1, 'box') !== undefined).toBe(true);
    const f2 = t.sent.length;
    endMergeOfStoppedSession(oarWorkerDispatchOf(t.srv.ctx), 'sess_box');
    const r2 = await t.pressMerge('box');
    expect(r2.status).toBe(202);
    const { shipId } = (await r2.json()) as { shipId: string };
    await expect.poll(() => t.testMergeRequest(f2, 'box') !== undefined).toBe(true);
    await t.answerTestMerge(CONFLICT_A, f1, 'box');
    await new Promise((r) => setTimeout(r, 40));
    expect(t.sessionRow('box')?.mergeConflict).toBeNull();
    expect(t.sessionRow('box')?.ship?.state).toBe('shipping');
    expect(t.frameAt(2, 'box')).toBeUndefined();
    await t.answerTestMerge(CLEAN_A, f2, 'box');
    await expect.poll(() => t.frameAt(2, 'box')?.clientMessageId).toBe(`ship-${shipId}`);
  });

  test('stale continueMergeAfterCatchUp conflict does not hijack newer ship', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    const f1 = t.sent.length;
    await t.finishTurn(2, 'Rebased onto main.');
    await expect.poll(() => t.testMergeRequest(f1, 'box') !== undefined).toBe(true);
    const f2 = t.sent.length;
    endMergeOfStoppedSession(oarWorkerDispatchOf(t.srv.ctx), 'sess_box');
    const r2 = await t.pressMerge('box');
    expect(r2.status).toBe(202);
    const { shipId } = (await r2.json()) as { shipId: string };
    await expect.poll(() => t.testMergeRequest(f2, 'box') !== undefined).toBe(true);
    await t.answerTestMerge(CONFLICT_A, f1, 'box');
    await new Promise((r) => setTimeout(r, 40));
    expect(t.sessionRow('box')?.mergeConflict).toBeNull();
    expect(t.sessionRow('box')?.ship?.state).toBe('shipping');
    expect(t.frameAt(3, 'box')).toBeUndefined();
    await t.answerTestMerge(CLEAN_A, f2, 'box');
    await expect.poll(() => t.frameAt(3, 'box')?.clientMessageId).toBe(`ship-${shipId}`);
  });
});
