import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { coordinatorInput, todo as todoTable } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { addChiefWatch, triggerChiefWakes } from '../src/services/coordinator/service.js';
import { getTodo } from '../src/services/tasks/todos.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

test('settle on the thread that already answered stays silent, no wake turn', () => {
  const id = newRecordId();
  H.s.db
    .insert(todoTable)
    .values({
      id,
      teamId: H.teamId,
      projectId: H.projectId,
      title: '被关注任务',
      spec: '',
      phase: 'todo',
      phaseAt: nowMs(),
      seqNum: 1,
      orderIndex: 0,
      latestBuildId: null,
      lastRunAt: null,
      hasChanges: false,
      hasPlan: false,
      sourceTodo: null,
      v: 1,
      createdBy: null,
      ownerId: H.userId,
      sourceBuildId: null,
    })
    .run();
  const deps = { db: H.s.db, hub: H.s.hub, machineHub: H.s.machineHub, user: H.s.user };
  const rec = getTodo(deps, id)!;
  addChiefWatch(deps, { teamId: H.teamId, todo: rec, projectName: 'demo', threadId: H.threadId });
  triggerChiefWakes(deps, rec, 'done', { silentSettleThreadId: H.threadId });
  const turns = H.s.db
    .select()
    .from(coordinatorInput)
    .where(eq(coordinatorInput.threadId, H.threadId))
    .all();
  expect(turns.some((row) => row.content.includes('[wake:settle]'))).toBe(false);
});
