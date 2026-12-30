import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefThread, coordinatorInput, session as sessionTable, todo } from '../src/db/schema.js';
import { oarWorkerTodoSyncDepsOf } from '../src/routes/oar-streams.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { renderWakeState } from '../src/runtime/coordinator/wake-state.js';
import { repairStrandedWorkerTodos } from '../src/runtime/tasks/stranded-todo-repair.js';
import {
  bootServer,
  insertMachine,
  machineHeaders,
  machineToken,
  type TestServer,
} from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const THREAD_ID = 'chief-thread-completion-retry';

async function world() {
  const s = bootServer({ authToken: 'owner-token-completion-retry' });
  disposables.push(() => s.dispose());
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id: THREAD_ID,
      chiefId: ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id).id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
  const machineId = insertMachine(s, { name: 'completion-retry' });
  const token = machineToken(s, machineId);
  disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));
  const post = (s: TestServer, sessionId: string, path: string, body: Record<string, unknown>) =>
    s.app.request(`/api/machine/oar/sessions/${sessionId}/${path}`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({ sessionId, runEpoch: 1, ...body }),
    });
  const dispatch = async (title: string) => {
    const task = (await testCoordinatorMcpTool(s, 'dispatch_task', {
      threadId: THREAD_ID,
      sessionId: 'coord-session-completion-retry',
    }).invoke({ title, prompt: `Do ${title}.`, machineId })) as {
      id: string;
      workerSessionId: string;
    };
    const appended = await post(s, task.workerSessionId, 'append', {
      records: [{ oarSeq: 0, at: 1, kind: 'assistant', payload: { text: `${title} is finished` } }],
    });
    expect(appended.status).toBe(200);
    return task;
  };
  return {
    s,
    dispatch,
    report: async (sessionId: string, status: string) =>
      (await post(s, sessionId, 'status', { status })).status,
    /** What a server leaves behind when it dies between the two writes of a completion. */
    dieAfterFirstWrite: (sessionId: string) =>
      s.db
        .update(sessionTable)
        .set({ status: 'completed', closedAt: Date.now(), updatedAt: Date.now() })
        .where(eq(sessionTable.id, sessionId))
        .run(),
    phaseOf: (todoId: string) => s.db.select().from(todo).where(eq(todo.id, todoId)).get()?.phase,
    wakesFor: (todoId: string) =>
      s.db
        .select()
        .from(coordinatorInput)
        .where(eq(coordinatorInput.threadId, THREAD_ID))
        .all()
        .filter((row) => renderWakeState(s.db, row.content).includes(`todo:${todoId}`)).length,
  };
}

describe('a completion the server recorded only half of before it died', () => {
  test('is finished by the runner repeating its report, once, for that task alone', async () => {
    const w = await world();
    const task = await w.dispatch('half recorded');
    const sibling = await w.dispatch('still running');
    w.dieAfterFirstWrite(task.workerSessionId);
    expect(w.wakesFor(task.id)).toBe(0);

    // Still refused as closed: the runner reads that as processed, and now it is.
    expect(await w.report(task.workerSessionId, 'completed')).toBe(409);
    expect(w.wakesFor(task.id)).toBe(1);
    expect(await w.report(task.workerSessionId, 'completed')).toBe(409);
    expect(await w.report(task.workerSessionId, 'warm_idle')).toBe(200);
    await repairStrandedWorkerTodos(oarWorkerTodoSyncDepsOf(w.s.ctx));

    expect(w.wakesFor(task.id)).toBe(1);
    expect(w.phaseOf(task.id)).not.toBe('stopped');
    expect(w.wakesFor(sibling.id)).toBe(0);
  });

  test('wakes the Coordinator once when the sweep and the repeated report meet', async () => {
    const w = await world();
    const task = await w.dispatch('raced');
    w.dieAfterFirstWrite(task.workerSessionId);
    await Promise.all([
      repairStrandedWorkerTodos(oarWorkerTodoSyncDepsOf(w.s.ctx)),
      w.report(task.workerSessionId, 'completed'),
      w.report(task.workerSessionId, 'completed'),
    ]);
    expect(w.wakesFor(task.id)).toBe(1);
  });

  test('an ordinary completion whose answer got lost is not announced twice', async () => {
    const w = await world();
    const task = await w.dispatch('answer lost');
    await Promise.all([
      w.report(task.workerSessionId, 'completed'),
      w.report(task.workerSessionId, 'completed'),
    ]);
    expect(await w.report(task.workerSessionId, 'completed')).toBe(409);
    expect(w.wakesFor(task.id)).toBe(1);
  });

  test('a completion the Coordinator already took up is not announced again', async () => {
    const w = await world();
    const task = await w.dispatch('taken up');
    expect(await w.report(task.workerSessionId, 'completed')).toBe(200);
    expect(w.wakesFor(task.id)).toBe(1);
    // The Coordinator is at work on it and has not closed the task yet.
    w.s.db.update(coordinatorInput).set({ state: 'consumed', entryId: 'entry-1' }).run();

    await repairStrandedWorkerTodos(oarWorkerTodoSyncDepsOf(w.s.ctx));
    expect(w.wakesFor(task.id)).toBe(1);
    expect(await w.report(task.workerSessionId, 'completed')).toBe(409);
    expect(w.wakesFor(task.id)).toBe(1);
  });

  test('is announced once when the sweep runs while the report is still being handled', async () => {
    const w = await world();
    const task = await w.dispatch('swept midway');
    // The Coordinator takes a message up the moment it lands, so a second one cannot be folded in.
    w.s.db.run(sql`CREATE TRIGGER taken_at_once AFTER INSERT ON coordinator_input BEGIN
      UPDATE coordinator_input SET state = 'consumed', entryId = 'entry-1' WHERE id = NEW.id; END`);
    let answered = false;
    const reported = w.report(task.workerSessionId, 'completed').finally(() => {
      answered = true;
    });
    const sweeps: Promise<number>[] = [];
    while (!answered) {
      sweeps.push(repairStrandedWorkerTodos(oarWorkerTodoSyncDepsOf(w.s.ctx)));
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await reported).toBe(200);
    await Promise.all(sweeps);
    expect(w.wakesFor(task.id)).toBe(1);
  });

  test('an earlier turn of the same session does not count as the announcement', async () => {
    const w = await world();
    const task = await w.dispatch('second turn');
    expect(await w.report(task.workerSessionId, 'completed')).toBe(200);
    w.s.db
      .update(coordinatorInput)
      .set({ state: 'consumed', entryId: 'entry-1', createdAt: Date.now() - 60_000 })
      .run();
    w.dieAfterFirstWrite(task.workerSessionId);

    expect(await w.report(task.workerSessionId, 'completed')).toBe(409);
    expect(w.wakesFor(task.id)).toBe(2);
  });
});
