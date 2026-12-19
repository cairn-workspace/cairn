import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  build as buildTable,
  project as projectTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { ownershipOf } from '../src/services/system/owner.js';
import type { BuildDeps } from '../src/services/tasks/builds.js';
import { sweepFailedRetries } from '../src/services/tasks/needs-you.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

const row = (id: string) => H.s.db.select().from(todoTable).where(eq(todoTable.id, id)).get()!;

describe('a superseded failed card leaves the retry and needs-you paths', () => {
  function seedFailedTodo(supersededBy: string | null): { todoId: string } {
    const projectId = `proj-${newRecordId(8)}`;
    const todoId = `todo-${newRecordId(8)}`;
    const buildId = newUuidv7();
    H.s.db
      .insert(projectTable)
      .values({ id: projectId, name: `twins-${todoId}`, teamId: H.teamId })
      .run();
    H.s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: H.teamId,
        projectId,
        title: 'Retry me',
        spec: 'Do the work.',
        phase: 'building',
        phaseAt: nowMs(),
        seqNum: 90,
        latestBuildId: buildId,
        supersededBy,
      })
      .run();
    H.s.db
      .insert(buildTable)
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
      .update(todoTable)
      .set({ phase: 'failed', phaseAt: nowMs() })
      .where(eq(todoTable.id, todoId))
      .run();
    return { todoId };
  }

  test('the automatic retry sweep skips a superseded failed task', async () => {
    const { todoId } = seedFailedTodo('todo-successor');
    H.s.db
      .update(todoTable)
      .set({ phaseAt: nowMs() - 120_000 })
      .where(eq(todoTable.id, todoId))
      .run();
    await sweepFailedRetries({
      ...H.s.svc,
      reposDir: H.s.reposDir,
      box: H.s.secretBox,
    } as BuildDeps);
    expect(row(todoId).phase).toBe('failed');
    expect(
      H.s.db.select().from(buildTable).where(eq(buildTable.todoId, todoId)).all(),
    ).toHaveLength(1);
  });

  test('a superseded failed task claims no coordinator ownership', () => {
    const { todoId } = seedFailedTodo('todo-successor');
    expect(ownershipOf(H.s.db, row(todoId))).toBeNull();
  });
});
