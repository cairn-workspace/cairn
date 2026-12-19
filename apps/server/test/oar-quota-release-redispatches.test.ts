import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import type { AppContext } from '../src/context.js';
import {
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
  workPolicy,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { createSecret } from '../src/services/integrations/secrets.js';
import { quotaWaitForSession, sweepQuotaWaitSteps } from '../src/services/providers/quota-wait.js';
import { bootServer, insertMachine, postProject, req, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-s31-quota-release';
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
}

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return token;
}

function machineHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

describe('s31 quota release redispatches', () => {
  test('sweeping a due quota wait dispatches oar.worker at runEpoch 2 with env and appendSystemPrompt, and sends no oar.worker.input', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'quota-redispatch-runner' });
    const token = machineToken(s, machineId);
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as Record<string, unknown>);
    });

    const projectId = await postProject(s.app, 's31-quota-project', {
      localPath: '/tmp/cairn-s31-project',
    });
    s.db
      .update(projectTable)
      .set({ instructions: 'Always run s31 verification checks before reporting.' })
      .where(eq(projectTable.id, projectId))
      .run();

    const envGrant = createSecret(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        projectId,
        name: 'S31_QUOTA_TOKEN',
        value: 's31-secret-value-123',
        kind: 'env',
      },
    );
    s.db
      .insert(workPolicy)
      .values({
        id: 'wp-s31-quota-test',
        teamId: s.team.id,
        use: 'session',
        tools: [],
        mcpServers: [],
        skillsAllowlist: null,
        defaultSkill: null,
        secrets: [envGrant.id],
        seededFromAgentId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();

    const createRes = await s.app.request('/api/machine/oar/sessions', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'antigravity',
        runtimeSessionId: `agy-${machineId}`,
      }),
    });
    expect(createRes.status).toBe(200);
    const { session } = (await createRes.json()) as { session: { id: string } };

    const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 's31 quota task',
      spec: 'resume cleanly after quota reset',
    });
    expect(todoRes.status).toBe(201);
    const { id: todoId } = (await todoRes.json()) as { id: string };
    s.db
      .update(todoTable)
      .set({ latestBuildId: session.id, phase: 'building' })
      .where(eq(todoTable.id, todoId))
      .run();

    const resetsAt = Date.now() + 1_000;
    const appendRes = await s.app.request(`/api/machine/oar/sessions/${session.id}/append`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: session.id,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: Date.now(),
            kind: 'error',
            payload: {
              event: 'turn_ended',
              outcome: 'failed',
              failure: 'quota',
              reason: 'usage limit reached',
              resetsAt,
            },
          },
        ],
      }),
    });
    expect(appendRes.status).toBe(200);

    const armRes = await s.app.request(`/api/todos/${todoId}/resume`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ resume: true }),
    });
    expect(armRes.status).toBe(200);

    const released = await sweepQuotaWaitSteps(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx as AppContext) },
      resetsAt + 1_000,
    );
    expect(released).toBe(1);

    const inputs = events.filter((e) => e.type === 'oar.worker.input');
    expect(inputs).toEqual([]);

    const workerEvents = events.filter((e) => e.type === 'oar.worker');
    expect(workerEvents).toHaveLength(1);
    const dispatched = workerEvents[0] as {
      sessionId?: string;
      runEpoch?: number;
      prompt?: string;
      promptOrigin?: unknown;
      env?: Record<string, string>;
      appendSystemPrompt?: string;
    };
    expect(dispatched.sessionId).toBe(session.id);
    expect(dispatched.runEpoch).toBe(2);
    expect(dispatched.prompt).toContain('wait is over');
    expect(dispatched.promptOrigin).toEqual({ kind: 'automation', source: 'quota-resumed' });
    expect(dispatched.env?.S31_QUOTA_TOKEN).toBe('s31-secret-value-123');
    expect(dispatched.appendSystemPrompt).toContain(
      'Always run s31 verification checks before reporting.',
    );

    const updated = s.db.select().from(sessionTable).where(eq(sessionTable.id, session.id)).get();
    expect(updated?.runEpoch).toBe(2);
    expect(updated?.status).toBe('opening');
    expect(updated?.closedAt).toBeNull();
    expect(quotaWaitForSession({ db: s.db }, session.id)).toBeNull();
  });
});
