import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarStreamStoreOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { getTodo } from '../src/services/tasks/todos.js';
import type { AppContext } from '../src/system/context.js';
import { bootServer, insertMachine, postProject, req } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

async function setupTodoWithWorker(s: ReturnType<typeof bootServer>) {
  const machineId = insertMachine(s, { name: 'mac-mini' });
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  const projectId = await postProject(s.app, 'prep-project', { localPath: '/tmp/cairn-prep' });
  const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'preparing task',
    spec: 'clone a large repo',
  });
  const { id: todoId } = (await created.json()) as { id: string };
  const sessionRes = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      runtimeSessionId: `claude-${todoId}`,
    }),
  });
  expect(sessionRes.status).toBe(200);
  const { session } = (await sessionRes.json()) as { session: { id: string; runEpoch: number } };
  oarStreamStoreOf(s.ctx as AppContext).writeSessionMetadata(session.id, {
    model: 'claude-sonnet-4-5',
  });
  s.db
    .update(todoTable)
    .set({ phase: 'building', latestBuildId: session.id })
    .where(eq(todoTable.id, todoId))
    .run();
  return { machineId, token, todoId, sessionId: session.id, runEpoch: session.runEpoch };
}

async function reportPreparing(
  s: ReturnType<typeof bootServer>,
  token: string,
  sessionId: string,
  runEpoch: number,
  step: string,
  since: number,
) {
  return s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      runEpoch,
      status: 'opening',
      preparing: { step, since },
    }),
  });
}

describe('worker preparing step on todo.execution', () => {
  test('persists preparing steps in order, publishes todo updates, and clears on first record', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { machineId, token, todoId, sessionId, runEpoch } = await setupTodoWithWorker(s);
    const published: Array<Record<string, unknown>> = [];
    let seq = 0;
    const unsubscribe = s.ctx.hub.subscribe(s.team.id, {
      nextSeq: () => ++seq,
      send: async (event: object) => {
        const ev = event as { type?: string; doc?: Record<string, unknown> };
        if (ev.type === 'todo' && ev.doc) published.push(ev.doc);
      },
    });
    disposables.push(unsubscribe);

    const steps = ['fetching', 'worktree', 'dependencies', 'starting-agent'] as const;
    for (const [index, step] of steps.entries()) {
      const since = 1_700_000_000_000 + index * 1000;
      const res = await reportPreparing(s, token, sessionId, runEpoch, step, since);
      expect(res.status, await res.clone().text()).toBe(200);
      const todo = getTodo(s.svc, todoId);
      expect(todo?.execution).toEqual({
        runtime: 'claude',
        modelId: 'claude-sonnet-4-5',
        provider: 'claude',
        machineId,
        preparing: { step, since },
      });
    }
    expect(published.length).toBeGreaterThanOrEqual(4);
    expect((published.at(-1)?.execution as { preparing?: unknown } | undefined)?.preparing).toEqual(
      {
        step: 'starting-agent',
        since: 1_700_000_003_000,
      },
    );

    const appendRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        runEpoch,
        records: [
          {
            oarSeq: 0,
            at: 1_700_000_004_000,
            kind: 'assistant',
            payload: { text: 'hello' },
          },
        ],
      }),
    });
    expect(appendRes.status).toBe(200);

    const afterFirstRecord = getTodo(s.svc, todoId);
    expect(afterFirstRecord?.execution).toEqual({
      runtime: 'claude',
      modelId: 'claude-sonnet-4-5',
      provider: 'claude',
      machineId,
    });
    expect(
      oarStreamStoreOf(s.ctx as AppContext).readSessionMetadata(sessionId)?.preparing,
    ).toBeUndefined();
    expect(
      (published.at(-1)?.execution as { preparing?: unknown } | undefined)?.preparing,
    ).toBeUndefined();
  });

  test('clears preparing when session fails before any record arrives', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { token, todoId, sessionId, runEpoch } = await setupTodoWithWorker(s);

    const prepRes = await reportPreparing(
      s,
      token,
      sessionId,
      runEpoch,
      'fetching',
      1_700_000_000_000,
    );
    expect(prepRes.status).toBe(200);
    expect(getTodo(s.svc, todoId)?.execution?.preparing).toEqual({
      step: 'fetching',
      since: 1_700_000_000_000,
    });

    const failRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        runEpoch,
        status: 'failed',
      }),
    });
    expect(failRes.status).toBe(200);
    expect(getTodo(s.svc, todoId)?.execution?.preparing).toBeUndefined();
    expect(
      oarStreamStoreOf(s.ctx as AppContext).readSessionMetadata(sessionId)?.preparing,
    ).toBeUndefined();
  });

  test('rejects unknown preparing step names', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { token, sessionId, runEpoch } = await setupTodoWithWorker(s);
    const res = await reportPreparing(
      s,
      token,
      sessionId,
      runEpoch,
      'compiling',
      1_700_000_000_000,
    );
    expect(res.status).toBe(400);
  });

  test('hides stale preparing metadata once session is terminal', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { todoId, sessionId } = await setupTodoWithWorker(s);
    oarStreamStoreOf(s.ctx as AppContext).writeSessionMetadata(sessionId, {
      model: 'claude-sonnet-4-5',
      preparing: { step: 'worktree', since: 1_700_000_000_000 },
    });
    s.db.update(sessionTable).set({ status: 'failed' }).where(eq(sessionTable.id, sessionId)).run();
    expect(getTodo(s.svc, todoId)?.execution?.preparing).toBeUndefined();
  });
});
