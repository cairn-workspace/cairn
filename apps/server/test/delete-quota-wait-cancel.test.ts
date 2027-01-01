import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { OAR_QUOTA_CONTROL_PREFIX } from '../src/accounts/providers/quota-classifier.js';
import { applyOarQuotaWait, quotaWaitForSession } from '../src/accounts/providers/quota-wait.js';
import {
  chiefMessage,
  machine as machineTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { deleteTodo } from '../src/runtime/tasks/todos.js';
import { deleteProject } from '../src/state/projects/projects.js';
import type { AppContext } from '../src/system/context.js';
import { bootServer, insertMachine, postProject, req } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

async function seedParked(s: ReturnType<typeof bootServer>) {
  const machineId = insertMachine(s, { name: 'del-quota-runner' });
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  const projectId = await postProject(s.app, 'del-quota-project', {
    localPath: '/tmp/cairn-del-quota-proj',
  });
  const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'del-quota task',
    spec: 'verify quota wait cancellation on delete',
  });
  const { id: todoId } = (await created.json()) as { id: string };
  const sessionRes = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: `agy-del-${todoId}`,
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
  return { projectId, todoId, sessionId: session.id };
}

describe('deleteTodo and deleteProject cancel waiting OAR quota controls', () => {
  test('DELETE /api/todos/:id cancels waiting quota control of superseded todoRun session', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { todoId, sessionId: oldSid } = await seedParked(s);
    s.db
      .update(todoTable)
      .set({ latestBuildId: 'newer-ended-build' })
      .where(eq(todoTable.id, todoId))
      .run();

    const res = await req(s.app, 'DELETE', `/api/todos/${todoId}`);
    expect(res.status).toBe(204);

    expect(quotaWaitForSession({ db: s.db }, oldSid)).toBeNull();
    const row = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `${OAR_QUOTA_CONTROL_PREFIX}${oldSid}`))
      .get();
    expect((JSON.parse(String(row?.content)) as { state: string }).state).toBe('cancelled');
  });

  test('deleteTodo cancels waiting quota control', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { todoId, sessionId } = await seedParked(s);
    s.db
      .update(sessionTable)
      .set({ status: 'failed', closedAt: Date.now() })
      .where(eq(sessionTable.id, sessionId))
      .run();

    expect(deleteTodo(s.svc, todoId)).toBe(true);
    expect(quotaWaitForSession({ db: s.db }, sessionId)).toBeNull();
    const row = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `${OAR_QUOTA_CONTROL_PREFIX}${sessionId}`))
      .get();
    expect((JSON.parse(String(row?.content)) as { state: string }).state).toBe('cancelled');
  });

  test('deleteProject cancels waiting quota control for project sessions', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { projectId, sessionId } = await seedParked(s);
    s.db
      .update(sessionTable)
      .set({ status: 'failed', closedAt: Date.now() })
      .where(eq(sessionTable.id, sessionId))
      .run();

    expect(deleteProject(s.svc, projectId)).toBe(true);
    expect(quotaWaitForSession({ db: s.db }, sessionId)).toBeNull();
    const row = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `${OAR_QUOTA_CONTROL_PREFIX}${sessionId}`))
      .get();
    expect((JSON.parse(String(row?.content)) as { state: string }).state).toBe('cancelled');
  });
});
