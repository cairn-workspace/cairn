import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { OAR_QUOTA_CONTROL_PREFIX } from '../src/accounts/providers/quota-classifier.js';
import { applyOarQuotaWait, quotaWaitForSession } from '../src/accounts/providers/quota-wait.js';
import { chiefMessage, machine as machineTable, todo as todoTable } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { setTodoArchived, setTodoPhase } from '../src/services/tasks/todos.js';
import type { AppContext } from '../src/system/context.js';
import { bootServer, insertMachine, postProject, req } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

async function seedParked(s: ReturnType<typeof bootServer>) {
  const machineId = insertMachine(s, { name: 'td-runner' });
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  const projectId = await postProject(s.app, 'td-project', { localPath: '/tmp/cairn-td-proj' });
  const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'td task',
    spec: 'test todos quota cancel',
  });
  const { id: todoId } = (await created.json()) as { id: string };
  const sessionRes = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: `agy-td-${todoId}`,
    }),
  });
  const { session } = (await sessionRes.json()) as { session: { id: string } };
  s.db
    .update(todoTable)
    .set({ phase: 'building', latestBuildId: session.id })
    .where(eq(todoTable.id, todoId))
    .run();
  applyOarQuotaWait(
    { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx as AppContext) },
    {
      sessionId: session.id,
      teamId: s.team.id,
      block: {
        providerId: 'antigravity',
        kind: 'quota',
        label: 'Antigravity',
        reason: 'quota exhausted; retry after 1s',
        retryAfterMs: 1_000,
      },
    },
  );
  return { todoId, sessionId: session.id };
}

describe('todos archive and phase transition cancel quotaWait', () => {
  test('setTodoArchived cancels waiting quota control', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { todoId, sessionId } = await seedParked(s);

    const archived = setTodoArchived(s.svc, todoId, true);
    expect(archived?.quotaWait).toBeNull();
    expect(quotaWaitForSession({ db: s.db }, sessionId)).toBeNull();

    const row = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `${OAR_QUOTA_CONTROL_PREFIX}${sessionId}`))
      .get();
    if (!row || typeof row.content !== 'string') throw new Error('expected string content');
    expect((JSON.parse(row.content) as { state: string }).state).toBe('cancelled');
  });

  test('setTodoPhase to terminal phase cancels waiting quota control', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { todoId, sessionId } = await seedParked(s);

    const doneTodo = setTodoPhase(s.svc, todoId, 'done', {}, { cause: 'stop', landedMerge: true });
    expect(doneTodo?.quotaWait).toBeNull();
    expect(quotaWaitForSession({ db: s.db }, sessionId)).toBeNull();
  });

  test('setTodoArchived cancels waiting quota control of superseded todoRun session', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { todoId, sessionId: oldSid } = await seedParked(s);
    s.db
      .update(todoTable)
      .set({ latestBuildId: 'newer-build' })
      .where(eq(todoTable.id, todoId))
      .run();
    setTodoArchived(s.svc, todoId, true);
    expect(quotaWaitForSession({ db: s.db }, oldSid)).toBeNull();
    const row = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `${OAR_QUOTA_CONTROL_PREFIX}${oldSid}`))
      .get();
    expect((JSON.parse(String(row?.content)) as { state: string }).state).toBe('cancelled');
  });

  test('setTodoPhase to terminal phase cancels waiting quota control of superseded todoRun session', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { todoId, sessionId: oldSid } = await seedParked(s);
    s.db
      .update(todoTable)
      .set({ latestBuildId: 'newer-build' })
      .where(eq(todoTable.id, todoId))
      .run();
    setTodoPhase(s.svc, todoId, 'done', {}, { cause: 'stop', landedMerge: true });
    expect(quotaWaitForSession({ db: s.db }, oldSid)).toBeNull();
  });
});
