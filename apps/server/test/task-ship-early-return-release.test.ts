import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { project, session, todo } from '../src/db/schema.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { continueMergeAfterCatchUp } from '../src/services/tasks/task-ship.js';
import { board, CLEAN_A } from './task-merge-harness.js';

async function twoWaiting() {
  const t = await board({ repoKind: 'local' });
  await t.seedTask('note', 2);
  return t;
}

describe('task-ship early returns release shipping lock and advance merge queue', () => {
  test('continueMergeAfterCatchUp releases lock and promotes queued task when target is null', async () => {
    const t = await twoWaiting();
    await t.catchUpThenAnswer();
    expect((await t.pressMerge('note')).status).toBe(202);
    const box = t.sessionRow('box')!;
    t.srv.db
      .update(session)
      .set({ mergeConflict: { ...box.mergeConflict!, state: 'caught_up' } })
      .where(eq(session.id, box.id))
      .run();
    t.srv.db
      .update(project)
      .set({ localPath: null })
      .where(eq(project.teamId, t.srv.team.id))
      .run();
    await continueMergeAfterCatchUp(
      {
        ...t.srv.ctx,
        store: oarStreamStoreOf(t.srv.ctx),
        dispatchDeps: oarWorkerDispatchOf(t.srv.ctx),
      },
      box.id,
    );
    expect(t.sessionRow('box')?.ship).toBeNull();
    expect(t.sessionRow('box')?.mergeConflict).toBeNull();
    expect(t.sessionRow('note')?.ship?.state).toBe('shipping');
  });

  test('relayShipTurn releases lock and promotes queued task when pendingShip is missing', async () => {
    const t = await twoWaiting();
    const from = t.sent.length;
    expect((await t.pressMerge('box')).status).toBe(202);
    expect((await t.pressMerge('note')).status).toBe(202);
    const box = t.sessionRow('box')!;
    const store = oarStreamStoreOf(t.srv.ctx);
    store.writeSessionMetadata(box.id, {
      ...(store.readSessionMetadata(box.id) ?? {}),
      pendingShip: null,
    });
    await t.answerTestMerge(CLEAN_A, from, 'box');
    await expect.poll(() => t.sessionRow('box')?.ship).toBeNull();
    await expect.poll(() => t.sessionRow('note')?.ship?.state).toBe('shipping');
  });

  test('continueMergeAfterCatchUp does not overwrite concurrently landed shipped state', async () => {
    const t = await twoWaiting();
    await t.catchUpThenAnswer();
    const box = t.sessionRow('box')!;
    t.srv.db
      .update(session)
      .set({
        ship: { state: 'shipped', target: 'main', headSha: 'a'.repeat(40), at: Date.now() },
        mergeConflict: { ...box.mergeConflict!, state: 'caught_up' },
      })
      .where(eq(session.id, box.id))
      .run();
    t.srv.db.update(todo).set({ phase: 'needs_input' }).where(eq(todo.latestBuildId, box.id)).run();
    await continueMergeAfterCatchUp(
      {
        ...t.srv.ctx,
        store: oarStreamStoreOf(t.srv.ctx),
        dispatchDeps: oarWorkerDispatchOf(t.srv.ctx),
      },
      box.id,
    );
    expect(t.sessionRow('box')?.ship?.state).toBe('shipped');
    expect(t.sessionRow('box')?.mergeConflict).toBeNull();
  });
});
