import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefMessage,
  machine as machineTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { OAR_QUOTA_CONTROL_PREFIX } from '../src/services/providers/quota-classifier.js';
import {
  applyOarQuotaWait,
  quotaWaitForSession,
  setQuotaResume,
  sweepQuotaWaitSteps,
} from '../src/services/providers/quota-wait.js';
import type { AppContext } from '../src/system/context.js';
import { bootServer, insertMachine, postProject, req, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function schedulerDeps(s: TestServer) {
  return { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx as AppContext) };
}

async function seedWaitingSession(s: TestServer) {
  const machineId = insertMachine(s, { name: 'qw-runner' });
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
  const projectId = await postProject(s.app, 'qw-project', { localPath: '/tmp/cairn-qw-proj' });
  const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'qw task',
    spec: 'test quota wait',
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
  const wait = quotaWaitForSession({ db: s.db }, sessionId);
  if (!wait) throw new Error('expected quotaWaitForSession');
  return { todoId, sessionId, events, wait };
}

function todoDocs(s: TestServer) {
  const docs: Array<{ id?: string; quotaWait?: unknown }> = [];
  s.hub.subscribe(s.team.id, {
    nextSeq: () => 1,
    send: async (ev: object) => {
      const e = ev as { type?: string; doc?: { id?: string; quotaWait?: unknown } };
      if (e.type === 'todo' && e.doc !== undefined) docs.push(e.doc);
    },
  });
  return (todoId: string) => docs.filter((doc) => doc.id === todoId).at(-1);
}

describe('quota-wait auto-resume and opt-out', () => {
  test('open windows hear the task change when its quota wait starts and when it resumes', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const latestDoc = todoDocs(s);
    const { todoId, wait } = await seedWaitingSession(s);
    expect(latestDoc(todoId)?.quotaWait).toMatchObject({
      kind: 'quota',
      providerId: 'antigravity',
    });

    expect(await sweepQuotaWaitSteps(schedulerDeps(s), wait.probeAt + 5_000)).toBe(1);
    expect(latestDoc(todoId)?.quotaWait).toBeNull();
  });

  test('auto-resumes null userResumeAt when not opted out, honors explicit opt-out, and preserves opt-out across same-lane wait', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { sessionId, wait } = await seedWaitingSession(s);

    expect(setQuotaResume(schedulerDeps(s), sessionId, false)).not.toBeNull();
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
    expect(await sweepQuotaWaitSteps(schedulerDeps(s), wait.probeAt + 5_000)).toBe(0);
    expect(quotaWaitForSession({ db: s.db }, sessionId)).not.toBeNull();

    expect(setQuotaResume(schedulerDeps(s), sessionId, true)).not.toBeNull();
    const controlId = `${OAR_QUOTA_CONTROL_PREFIX}${sessionId}`;
    const existing = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, controlId)).get();
    if (!existing || typeof existing.content !== 'string') throw new Error('missing control');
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

    expect(await sweepQuotaWaitSteps(schedulerDeps(s), parsed.quota.probeAt + 500)).toBe(1);
    expect(quotaWaitForSession({ db: s.db }, sessionId)).toBeNull();
  });

  test('sweepQuotaWaitSteps cancels waiting controls when session ended or linked todo is terminal/archived', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { todoId, sessionId, wait } = await seedWaitingSession(s);

    s.db.update(todoTable).set({ phase: 'done' }).where(eq(todoTable.id, todoId)).run();
    expect(await sweepQuotaWaitSteps(schedulerDeps(s), wait.probeAt + 5_000)).toBe(0);
    expect(quotaWaitForSession({ db: s.db }, sessionId)).toBeNull();

    const s2 = bootServer();
    disposables.push(() => s2.dispose());
    const run2 = await seedWaitingSession(s2);
    s2.db
      .update(sessionTable)
      .set({ status: 'completed' })
      .where(eq(sessionTable.id, run2.sessionId))
      .run();
    expect(await sweepQuotaWaitSteps(schedulerDeps(s2), run2.wait.probeAt + 5_000)).toBe(0);
    expect(quotaWaitForSession({ db: s2.db }, run2.sessionId)).toBeNull();
  });
});
