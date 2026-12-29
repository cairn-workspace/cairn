import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TASK_SHIP_STATES, taskShipSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { session, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { startConfirmedMerge } from '../src/services/tasks/merge-confirm.js';
import {
  advanceMergeQueues,
  buildDefaultShipPrompt,
  startOarSessionShip,
} from '../src/services/tasks/task-ship.js';
import { board, CLEAN_A } from './task-merge-harness.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const MERGE_QUEUE_FILE = resolve(TEST_DIR, '../src/services/tasks/merge-queue.ts');

describe('decoupled landing authorization and retired Cairn merge-queue (#8100)', () => {
  test('retires Cairn competing merge-queue.ts module', () => {
    expect(existsSync(MERGE_QUEUE_FILE)).toBe(false);
  });

  test('buildDefaultShipPrompt delegates GitHub landing to repo-owned mechanisms with zero hardcoded direct push to base', () => {
    const prompt = buildDefaultShipPrompt({
      repoKind: 'github',
      taskBranch: 'cairn/task-1',
      baseBranch: 'main',
    });
    expect(prompt).not.toMatch(/git push\s+--no-force\s+origin\s+HEAD:refs\/heads\/main/);
    expect(prompt).toMatch(/land\.mjs|landing script|repository/i);
    expect(prompt).toMatch(/gh pr merge|pull request|merge queue/i);
    expect(prompt).toMatch(/never force-push/i);
  });

  test('two tasks in the same project authorize and start shipping concurrently without waiting in a Cairn merge queue', async () => {
    const t = await board();
    await t.seedTask('note', 2);

    const from = t.sent.length;
    const first = await t.pressMerge('box');
    expect(first.status).toBe(202);
    expect(t.task('box').ship).toMatchObject({ state: 'shipping', target: 'main' });

    const second = await t.pressMerge('note');
    expect(second.status).toBe(202);
    expect(t.task('note').ship).toMatchObject({ state: 'shipping', target: 'main' });

    await t.answerTestMerge(CLEAN_A, from, 'box');
    await t.answerTestMerge(CLEAN_A, from, 'note');
    await expect.poll(() => t.frameAt(2, 'box')?.clientMessageId).toMatch(/^ship-/);
    await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
  });

  test('startConfirmedMerge rejects stale headSha with 409 head-moved and issues a fresh confirmation card', async () => {
    const t = await board();
    const staleSha = '0'.repeat(40);

    expect(() =>
      startOarSessionShip(oarWorkerDispatchOf(t.srv.ctx), 'sess_box', { headSha: staleSha }),
    ).toThrow(/newer commits/i);

    const moved = startConfirmedMerge(oarWorkerDispatchOf(t.srv.ctx), {
      merge: { sessionId: 'sess_box', headSha: staleSha, option: 'Merge' },
      question: 'Ship box?',
      locale: 'en',
      threadId: 'thread-1',
    });
    expect(moved.kind).toBe('moved');
    if (moved.kind === 'moved') {
      expect(moved.error.status).toBe(409);
      expect(moved.error.reason).toBe('head-moved');
      expect(moved.card.merge.headSha).not.toBe(staleSha);
    }
  });

  test('advanceMergeQueues idempotently settles dead shipping rows on restart recovery', async () => {
    const t = await board();
    await t.seedTask('note', 2);

    t.srv.db
      .update(session)
      .set({ status: 'interrupted', ship: { state: 'shipping', target: 'main', at: nowMs() } })
      .where(eq(session.id, 'sess_note'))
      .run();
    t.srv.db.update(todo).set({ phase: 'stopped' }).where(eq(todo.id, 'todo_note')).run();

    advanceMergeQueues(oarWorkerDispatchOf(t.srv.ctx));
    expect(t.sessionRow('note')?.ship?.state).toBe('failed');
  });

  test('retires queued ship state and ahead queue count from TASK_SHIP_STATES and taskShipSchema', () => {
    expect(TASK_SHIP_STATES).toEqual(['shipping', 'shipped', 'failed']);
    expect(taskShipSchema.safeParse({ state: 'queued', target: 'main', at: 1 }).success).toBe(
      false,
    );
    const parsed = taskShipSchema.parse({ state: 'shipping', target: 'main', at: 1, ahead: 2 });
    expect('ahead' in parsed).toBe(false);
  });
});
