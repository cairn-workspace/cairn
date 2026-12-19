import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  machine as machineTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { sweepOfflineRunners } from '../src/services/machines/runner-offline.js';
import { ensureResearchProject } from '../src/services/projects/projects.js';
import { createTodo } from '../src/services/tasks/todos.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

describe('a runner going offline reaches the task without a refresh', () => {
  test('parking a running worker publishes its task, now waiting for the runner', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'goes-offline' });
    const project = ensureResearchProject(s.db, s.team.id);
    const worker = await oarStreamStoreOf(s.ctx).createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
      machineId,
    });
    s.db.update(sessionTable).set({ status: 'active' }).where(eq(sessionTable.id, worker.id)).run();
    const task = createTodo(s.svc, {
      teamId: s.team.id,
      projectId: project.id,
      title: 'Runs on the runner',
      spec: 'spec',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    s.db
      .update(todoTable)
      .set({ phase: 'building', latestBuildId: worker.id })
      .where(eq(todoTable.id, task.id))
      .run();
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, machineId)).run();
    const published = vi.spyOn(s.hub, 'publishTodoDoc');

    sweepOfflineRunners(s.svc);

    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, worker.id)).get()?.status,
    ).toBe('parked_offline');
    expect(published).toHaveBeenCalledWith(
      s.team.id,
      expect.objectContaining({
        id: task.id,
        waitingOn: expect.objectContaining({ on: 'machine' }),
      }),
    );
  });
});
