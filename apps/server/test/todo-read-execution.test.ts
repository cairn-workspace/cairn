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

  test('exposes execution account identity, label, and plan from session metadata and machine accounts', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, {
      name: 'mac-mini',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          antigravity: {
            activeAccountId: 'acct-ultra',
            accounts: [
              {
                id: 'acct-ultra',
                label: 'Work',
                identity: 'alice@example.com',
                state: 'signed-in',
                plan: 'Ultra',
                paused: false,
              },
              {
                id: 'acct-pro',
                label: 'bob@example.com',
                identity: 'bob@example.com',
                state: 'signed-in',
                plan: 'Pro',
                paused: false,
              },
            ],
          },
        },
      },
    });
    const token = `machine-token-${machineId}`;
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(token) })
      .where(eq(machineTable.id, machineId))
      .run();
    const projectId = await postProject(s.app, 'acct-project', { localPath: '/tmp/cairn-acct' });

    const activeRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'active task with ultra account',
      spec: 'verify account metadata on building task',
    });
    const { id: activeTodoId } = (await activeRes.json()) as { id: string };
    const activeSessionId = await createWorkerSession(s, token, 'antigravity', activeTodoId);
    oarStreamStoreOf(s.ctx as AppContext).writeSessionMetadata(activeSessionId, {
      model: 'gemini-4-neon',
      accountId: 'acct-ultra',
    });
    s.db
      .update(todoTable)
      .set({ phase: 'building', latestBuildId: activeSessionId })
      .where(eq(todoTable.id, activeTodoId))
      .run();

    const activeTodo = getTodo(s.svc, activeTodoId);
    expect(activeTodo?.execution).toEqual({
      runtime: 'antigravity',
      modelId: 'gemini-4-neon',
      provider: 'antigravity',
      machineId,
      accountId: 'acct-ultra',
      accountLabel: 'Work',
      accountIdentity: 'alice@example.com',
      accountPlan: 'Ultra',
    });

    const doneRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'completed task with pro account',
      spec: 'verify account metadata persists on done task',
    });
    const { id: doneTodoId } = (await doneRes.json()) as { id: string };
    const doneSessionId = await createWorkerSession(s, token, 'antigravity', doneTodoId);
    oarStreamStoreOf(s.ctx as AppContext).writeSessionMetadata(doneSessionId, {
      model: 'gemini-4-neon',
      nativeSessionAccountId: 'acct-pro',
    });
    s.db
      .update(todoTable)
      .set({ phase: 'done', latestBuildId: doneSessionId })
      .where(eq(todoTable.id, doneTodoId))
      .run();

    const doneTodo = getTodo(s.svc, doneTodoId);
    expect(doneTodo?.execution).toEqual({
      runtime: 'antigravity',
      modelId: 'gemini-4-neon',
      provider: 'antigravity',
      machineId,
      accountId: 'acct-pro',
      accountLabel: 'bob@example.com',
      accountIdentity: 'bob@example.com',
      accountPlan: 'Pro',
    });

    const removedRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'task with removed account',
      spec: 'verify fallback when account is no longer on machine',
    });
    const { id: removedTodoId } = (await removedRes.json()) as { id: string };
    const removedSessionId = await createWorkerSession(s, token, 'antigravity', removedTodoId);
    oarStreamStoreOf(s.ctx as AppContext).writeSessionMetadata(removedSessionId, {
      model: 'gemini-4-neon',
      accountId: 'acct-deleted',
    });
    s.db
      .update(todoTable)
      .set({ phase: 'stopped', latestBuildId: removedSessionId })
      .where(eq(todoTable.id, removedTodoId))
      .run();

    const removedTodo = getTodo(s.svc, removedTodoId);
    expect(removedTodo?.execution).toEqual({
      runtime: 'antigravity',
      modelId: 'gemini-4-neon',
      provider: 'antigravity',
      machineId,
      accountId: 'acct-deleted',
    });
  });
});
