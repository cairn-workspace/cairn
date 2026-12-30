import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, machine as machineTable, todo as todoTable } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { OAR_QUOTA_CONTROL_PREFIX } from '../src/services/providers/quota-classifier.js';
import {
  applyOarQuotaWait,
  quotaWaitForSession,
  sweepQuotaWaitSteps,
} from '../src/services/providers/quota-wait.js';
import { getTodo } from '../src/services/tasks/todos.js';
import type { AppContext } from '../src/system/context.js';
import { bootServer, insertMachine, postProject, req, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function schedulerDeps(s: TestServer) {
  return { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx as AppContext) };
}

async function seedQuotaParkedTodo(s: TestServer) {
  const machineId = insertMachine(s, { name: 's276-runner' });
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  const events: Array<Record<string, unknown>> = [];
  s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    events.push(event as Record<string, unknown>);
  });
  const projectId = await postProject(s.app, 's276-project', { localPath: '/tmp/cairn-s276-proj' });
  const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 's276 quota task',
    spec: 'test quota wait',
  });
  expect(created.status).toBe(201);
  const { id: todoId } = (await created.json()) as { id: string };
  const sessionRes = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: `agy-${todoId}`,
    }),
  });
  expect(sessionRes.status).toBe(200);
  const { session } = (await sessionRes.json()) as { session: { id: string } };
  const sessionId = session.id;
  s.db
    .update(todoTable)
    .set({ phase: 'building', latestBuildId: sessionId })
    .where(eq(todoTable.id, todoId))
    .run();

  applyOarQuotaWait(schedulerDeps(s), {
    sessionId,
    teamId: s.team.id,
    block: {
      providerId: 'antigravity',
      kind: 'quota',
      label: 'Antigravity',
      reason: 'quota exhausted; retry after 1s',
      retryAfterMs: 1_000,
    },
  });
  return { todoId, sessionId, events };
}

describe('s276 quota auto-resume & archive/terminal cleanup', () => {
  test('sweepQuotaWaitSteps auto-resumes legacy/null userResumeAt once probeAt passes (when not opted out)', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { sessionId, events } = await seedQuotaParkedTodo(s);

    const controlId = `${OAR_QUOTA_CONTROL_PREFIX}${sessionId}`;
    const existing = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, controlId)).get();
    expect(existing).toBeDefined();
    if (!existing || typeof existing.content !== 'string') {
      throw new Error('expected quota control content string');
    }
    const parsed = JSON.parse(existing.content) as {
      quota: { probeAt: number; userResumeAt: number | null };
      [k: string]: unknown;
    };
    parsed.quota.userResumeAt = null;
    s.db
      .update(chiefMessage)
      .set({ content: JSON.stringify(parsed) })
      .where(eq(chiefMessage.id, controlId))
      .run();

    const released = await sweepQuotaWaitSteps(schedulerDeps(s), parsed.quota.probeAt + 500);
    expect(released).toBe(1);
    expect(events.some((e) => e.type === 'oar.worker')).toBe(true);
    expect(quotaWaitForSession({ db: s.db }, sessionId)).toBeNull();
  });

  test('archiving a quota-waiting todo cancels its oar-quota-wait control and clears quotaWait', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { todoId, sessionId } = await seedQuotaParkedTodo(s);
    expect(getTodo(s.svc, todoId)?.quotaWait).not.toBeNull();

    const archiveRes = await req(s.app, 'POST', `/api/todos/${todoId}/archive`);
    expect(archiveRes.status).toBe(200);
    const archivedTodo = (await archiveRes.json()) as { quotaWait: unknown };
    expect(archivedTodo.quotaWait).toBeNull();

    const controlId = `${OAR_QUOTA_CONTROL_PREFIX}${sessionId}`;
    const row = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, controlId)).get();
    expect(row).toBeDefined();
    if (!row || typeof row.content !== 'string') {
      throw new Error('expected quota control row content string');
    }
    expect((JSON.parse(row.content) as { state: string }).state).toBe('cancelled');
    expect(quotaWaitForSession({ db: s.db }, sessionId)).toBeNull();
  });

  test('todo-read returns quotaWait: null for archived or terminal-phase todos even if control row is still waiting', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { todoId } = await seedQuotaParkedTodo(s);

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
