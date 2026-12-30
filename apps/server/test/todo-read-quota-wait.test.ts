import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { applyOarQuotaWait } from '../src/accounts/providers/quota-wait.js';
import { machine as machineTable, todo as todoTable } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { getTodo } from '../src/services/tasks/todos.js';
import type { AppContext } from '../src/system/context.js';
import { bootServer, insertMachine, postProject, req } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

describe('todo-read quotaWait filtering', () => {
  test('returns quotaWait when active and null when todo is archived or in terminal phase', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tr-runner' });
    const token = `machine-token-${machineId}`;
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(token) })
      .where(eq(machineTable.id, machineId))
      .run();
    const projectId = await postProject(s.app, 'tr-project', { localPath: '/tmp/cairn-tr-proj' });
    const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'tr task',
      spec: 'test todo-read quotaWait',
    });
    const { id: todoId } = (await created.json()) as { id: string };
    const sessionRes = await s.app.request('/api/machine/oar/sessions', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'antigravity',
        runtimeSessionId: `agy-tr-${todoId}`,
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

    expect(getTodo(s.svc, todoId)?.quotaWait).not.toBeNull();

    s.db.update(todoTable).set({ phase: 'done' }).where(eq(todoTable.id, todoId)).run();
    expect(getTodo(s.svc, todoId)?.quotaWait).toBeNull();

    s.db
      .update(todoTable)
      .set({ phase: 'building', archivedAt: Date.now() })
      .where(eq(todoTable.id, todoId))
      .run();
    expect(getTodo(s.svc, todoId)?.quotaWait).toBeNull();
  });
});
