import { todoRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { applyOarQuotaWait, quotaWaitForSession } from '../src/services/providers/quota-wait.js';
import { bootServer, insertMachine, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

async function seedWorkerSession(
  s: TestServer,
  tag: string,
  status: 'active' | 'disposed' | 'stopping',
  closedAt: number | null = null,
): Promise<string> {
  const machineId = insertMachine(s);
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  const response = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'codex',
      runtimeSessionId: `rt-${tag}`,
    }),
  });
  expect(response.status).toBe(200);
  const { session } = (await response.json()) as { session: { id: string } };
  s.db.update(sessionTable).set({ status, closedAt }).where(eq(sessionTable.id, session.id)).run();
  return session.id;
}

const SAMPLE_BLOCK = {
  kind: 'quota' as const,
  providerId: 'openai',
  label: 'OpenAI',
  reason: '429 rate limit exceeded',
  retryAfterMs: 60_000,
};

describe('applyOarQuotaWait terminal and archived guards (#5822)', () => {
  test('rejects late quota callback on a disposed session without resurrecting it', async () => {
    const s = bootServer();
    servers.push(s);
    const closedAt = 1_797_680_001_000;
    const sessionId = await seedWorkerSession(s, 'disposed', 'disposed', closedAt);

    const applied = applyOarQuotaWait(s.svc, {
      sessionId,
      teamId: s.team.id,
      block: SAMPLE_BLOCK,
    });

    expect(applied).toBeNull();
    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(row?.status).toBe('disposed');
    expect(row?.closedAt).toBe(closedAt);
    expect(quotaWaitForSession(s.svc, sessionId)).toBeNull();
  });

  test('rejects late quota callback on a stopping session', async () => {
    const s = bootServer();
    servers.push(s);
    const sessionId = await seedWorkerSession(s, 'stopping', 'stopping');

    const applied = applyOarQuotaWait(s.svc, {
      sessionId,
      teamId: s.team.id,
      block: SAMPLE_BLOCK,
    });

    expect(applied).toBeNull();
    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(row?.status).toBe('stopping');
    expect(quotaWaitForSession(s.svc, sessionId)).toBeNull();
  });

  test('rejects quota wait when the linked todo is archived', async () => {
    const s = bootServer();
    servers.push(s);
    const sessionId = await seedWorkerSession(s, 'archived', 'active');
    const projectId = await postProject(s.app, 'quota-archived-guard', {
      localPath: '/tmp/cairn-quota-archived',
    });
    const createdTodo = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
          title: 'archived task',
          spec: 'spec',
        })
      ).json(),
    );
    s.db
      .update(todoTable)
      .set({ latestBuildId: sessionId, archivedAt: 1_797_680_002_000 })
      .where(eq(todoTable.id, createdTodo.id))
      .run();

    const applied = applyOarQuotaWait(s.svc, {
      sessionId,
      teamId: s.team.id,
      block: SAMPLE_BLOCK,
    });

    expect(applied).toBeNull();
    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(row?.status).toBe('active');
    expect(quotaWaitForSession(s.svc, sessionId)).toBeNull();
  });

  test('rejects quota wait when the linked todo is in a terminal phase', async () => {
    const s = bootServer();
    servers.push(s);
    const sessionId = await seedWorkerSession(s, 'done', 'active');
    const projectId = await postProject(s.app, 'quota-done-guard', {
      localPath: '/tmp/cairn-quota-done',
    });
    const createdTodo = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
          title: 'done task',
          spec: 'spec',
        })
      ).json(),
    );
    s.db
      .update(todoTable)
      .set({ latestBuildId: sessionId, phase: 'done' })
      .where(eq(todoTable.id, createdTodo.id))
      .run();

    const applied = applyOarQuotaWait(s.svc, {
      sessionId,
      teamId: s.team.id,
      block: SAMPLE_BLOCK,
    });

    expect(applied).toBeNull();
    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(row?.status).toBe('active');
    expect(quotaWaitForSession(s.svc, sessionId)).toBeNull();
  });
});
