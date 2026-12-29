import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, machine as machineTable, todo as todoTable } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import {
  cancelQuotaWaitControlsForTodo,
  OAR_QUOTA_CONTROL_PREFIX,
} from '../src/services/providers/quota-classifier.js';
import {
  applyOarQuotaWait,
  quotaWaitForSession,
  releaseParkedSteps,
  sweepQuotaWaitSteps,
} from '../src/services/providers/quota-wait.js';
import type { AppContext } from '../src/system/context.js';
import { bootServer, insertMachine, postProject, req } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

async function seedParkedRun(s: ReturnType<typeof bootServer>) {
  const machineId = insertMachine(s, { name: 'qw-runner' });
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  const projectId = await postProject(s.app, 'qw-project', { localPath: '/tmp/cairn-qw-proj' });
  const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'qw task',
    spec: 'test quota wait superseded cancel',
  });
  const { id: todoId } = (await created.json()) as { id: string };
  const sessionRes = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: `agy-qw-${todoId}`,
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

describe('quota-wait superseded and archived todo cancellation (#5823)', () => {
  test('sweepQuotaWaitSteps cancels waiting control linked via todoRun when todo is archived or superseded', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { todoId, sessionId } = await seedParkedRun(s);
    s.db
      .update(todoTable)
      .set({ latestBuildId: 'newer-build', archivedAt: Date.now() })
      .where(eq(todoTable.id, todoId))
      .run();

    const released = await sweepQuotaWaitSteps(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx as AppContext) },
      Date.now() + 60_000,
    );
    expect(released).toBe(0);
    expect(quotaWaitForSession({ db: s.db }, sessionId)).toBeNull();
    const row = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `${OAR_QUOTA_CONTROL_PREFIX}${sessionId}`))
      .get();
    if (!row || typeof row.content !== 'string') throw new Error('expected string content');
    expect((JSON.parse(row.content) as { state: string }).state).toBe('cancelled');
  });

  test('releaseParkedSteps cancels instead of releasing a superseded todoRun session', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { todoId, sessionId } = await seedParkedRun(s);
    s.db
      .update(todoTable)
      .set({ latestBuildId: 'newer-build' })
      .where(eq(todoTable.id, todoId))
      .run();

    const released = await releaseParkedSteps(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx as AppContext) },
      s.team.id,
      [sessionId],
      null,
    );
    expect(released).toEqual([]);
    expect(quotaWaitForSession({ db: s.db }, sessionId)).toBeNull();
  });

  test('cancelQuotaWaitControlsForTodo cancels both todoRun and extra session ids once', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { todoId, sessionId } = await seedParkedRun(s);

    expect(cancelQuotaWaitControlsForTodo(s.db, todoId, [sessionId, null, ''])).toBe(1);
    expect(cancelQuotaWaitControlsForTodo(s.db, todoId, [sessionId])).toBe(0);
  });
});
