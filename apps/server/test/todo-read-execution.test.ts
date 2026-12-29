import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, todo as todoTable } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarStreamStoreOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { getTodo } from '../src/services/tasks/todos.js';
import type { AppContext } from '../src/system/context.js';
import { bootServer, insertMachine, postProject, req } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

async function createWorkerSession(
  s: ReturnType<typeof bootServer>,
  token: string,
  runtime: 'antigravity' | 'pi',
  suffix: string,
) {
  const res = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime,
      runtimeSessionId: `${runtime}-${suffix}`,
    }),
  });
  const body = (await res.json()) as { session: { id: string } };
  expect(res.status, `session create failed for ${runtime}`).toBe(200);
  return body.session.id;
}

describe('todo-read execution identity', () => {
  test('exposes runtime, model, provider, and machineId from worker session and metadata', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'mac-mini' });
    const token = `machine-token-${machineId}`;
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(token) })
      .where(eq(machineTable.id, machineId))
      .run();
    const projectId = await postProject(s.app, 'exec-project', { localPath: '/tmp/cairn-exec' });
    const createdAgy = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'antigravity task',
      spec: 'redesign hover card',
    });
    const { id: agyTodoId } = (await createdAgy.json()) as { id: string };
    const agySessionId = await createWorkerSession(s, token, 'antigravity', agyTodoId);
    oarStreamStoreOf(s.ctx as AppContext).writeSessionMetadata(agySessionId, {
      model: 'gemini-4-neon',
    });
    s.db
      .update(todoTable)
      .set({ phase: 'building', latestBuildId: agySessionId })
      .where(eq(todoTable.id, agyTodoId))
      .run();

    const agyTodo = getTodo(s.svc, agyTodoId);
    expect(agyTodo?.execution).toEqual({
      runtime: 'antigravity',
      modelId: 'gemini-4-neon',
      provider: 'antigravity',
      machineId,
    });

    const createdPi = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'pi task',
      spec: 'run on pi',
    });
    const { id: piTodoId } = (await createdPi.json()) as { id: string };
    const piSessionId = await createWorkerSession(s, token, 'pi', piTodoId);
    oarStreamStoreOf(s.ctx as AppContext).writeSessionMetadata(piSessionId, {
      model: 'deepseek/deepseek-reasoner',
    });
    s.db
      .update(todoTable)
      .set({ phase: 'building', latestBuildId: piSessionId })
      .where(eq(todoTable.id, piTodoId))
      .run();

    const piTodo = getTodo(s.svc, piTodoId);
    expect(piTodo?.execution).toEqual({
      runtime: 'pi',
      modelId: 'deepseek-reasoner',
      provider: 'deepseek',
      machineId,
    });
  });

  test('falls back to routeOverride when no worker session exists yet', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const projectId = await postProject(s.app, 'override-project', {
      localPath: '/tmp/cairn-override',
    });
    const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'queued task',
      spec: 'waiting for worker',
    });
    const { id: todoId } = (await created.json()) as { id: string };
    s.db
      .update(todoTable)
      .set({
        routeOverride: {
          model: { provider: 'devin', modelId: 'swe-2.1', thinkingLevel: null },
          machineId,
        },
      })
      .where(eq(todoTable.id, todoId))
      .run();

    const record = getTodo(s.svc, todoId);
    expect(record?.execution).toEqual({
      modelId: 'swe-2.1',
      provider: 'devin',
      machineId,
    });
  });
});
