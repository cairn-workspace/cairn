import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { session, todo } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { syncOarWorkerTodoStatus } from '../src/services/oar/oar-worker-todo-sync.js';
import { getTodo } from '../src/services/tasks/todo-read.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

describe('a finished turn that settles after the task was reopened', () => {
  test('leaves the task running instead of marking it done', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    insertMachine(s, { name: 'runner' });
    const real = oarWorkerDispatchOf(s.ctx).store;
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: real,
      sessionId: 'coord-stale-epoch',
      threadId: 'chief-stale-epoch',
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    const dispatchTool = tools.find((t) => t.name === 'dispatch_task');
    if (dispatchTool === undefined) throw new Error('dispatch_task missing');
    const task = (await dispatchTool.invoke({ prompt: 'job' })) as {
      todoId: string;
      workerSessionId: string;
    };
    s.db
      .update(session)
      .set({ status: 'completed', runEpoch: 1, closedAt: Date.now() })
      .where(eq(session.id, task.workerSessionId))
      .run();
    s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, task.todoId)).run();
    const finished = s.db.select().from(session).where(eq(session.id, task.workerSessionId)).get();
    if (finished === undefined) throw new Error('session missing');
    const store = Object.create(real) as typeof real;
    store.read = async (arg) => {
      s.db
        .update(session)
        .set({ status: 'active', runEpoch: 2, closedAt: null })
        .where(eq(session.id, task.workerSessionId))
        .run();
      return real.read(arg);
    };

    await syncOarWorkerTodoStatus(
      { ...s.svc, store } as never,
      { ...finished, kind: 'worker' },
      'completed',
      { fromStatus: 'active' },
    );

    expect(getTodo({ db: s.db }, task.todoId)?.phase).toBe('building');
  });
});
