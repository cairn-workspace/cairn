import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { session } from '../src/db/schema.js';
import { sweepOfflineRunners } from '../src/services/machines/runner-offline.js';
import { reconcileOarWorkerPresence } from '../src/services/oar/oar-worker-dispatch.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../src/services/oar/oar-worker-dispatch-context.js';
import { bootServer } from './helpers.js';

async function createEnv(maxRunningHelpers = 2) {
  const s = bootServer();
  s.ctx.maxRunningHelpers = maxRunningHelpers;
  const startRes = await s.app.request('/api/machine/enroll/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'runner-6037' }),
  });
  expect(startRes.status).toBe(200);
  const { enrollId } = (await startRes.json()) as { enrollId: string };
  const confirmRes = await s.app.request('/api/machine/enroll/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enrollId }),
  });
  expect(confirmRes.status).toBe(200);
  const { machine } = (await confirmRes.json()) as {
    machine: { machineId: string; token: string };
  };
  const machineId = machine.machineId;
  const machineToken = machine.token;
  s.db.run(`UPDATE machine SET online = 1 WHERE id = '${machineId}'`);
  const now = Date.now();
  const workerId = 'worker-6037';
  s.db
    .insert(session)
    .values({
      id: workerId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      runtimeSessionId: null,
      machineId,
      projectId: null,
      parentSessionId: null,
      workspaceMode: null,
      sharedWrite: false,
      queuedAt: null,
      status: 'active',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      disposeAfterIdleMs: null,
      dispatchLossCount: 0,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      ship: null,
    })
    .run();
  const published: Array<Record<string, unknown>> = [];
  const unsub = s.hub.subscribe(
    s.team.id,
    {
      send: async (payload: object) => {
        published.push(payload as Record<string, unknown>);
      },
    },
    s.user.id,
  );
  return { s, machineId, machineToken, workerId, published, unsub };
}

async function machinePost(
  s: ReturnType<typeof bootServer>,
  path: string,
  body: unknown,
  token: string,
) {
  return s.app.request(path, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

describe('helper server sessions (#6037)', () => {
  test('admits, queues past limit, streams records idempotently, promotes on completion, and notifies clients', async () => {
    const { s, machineToken, workerId, published, unsub } = await createEnv(1);
    try {
      const admit1 = await machinePost(
        s,
        '/api/machine/oar/helpers/admit',
        {
          parentSessionId: workerId,
          parentRunEpoch: 1,
          runtime: 'codex',
          workspaceMode: 'shared',
          name: 'reviewer-1',
          task: 'Review diff carefully',
        },
        machineToken,
      );
      expect(admit1.status).toBe(200);
      const a1 = (await admit1.json()) as {
        outcome: string;
        helperSessionId: string;
        state: string;
        runEpoch: number;
        session: { kind: string; parentSessionId: string | null };
      };
      expect(a1).toMatchObject({ outcome: 'admitted' });
      expect(a1.state).toBe('active');
      expect(a1.session.kind).toBe('helper');
      expect(a1.session.parentSessionId).toBe(workerId);
      expect(published.some((e) => e.type === 'session.updated')).toBe(true);

      const listRes = await s.app.request(
        `/api/oar/sessions?kind=helper&parentSessionId=${workerId}`,
      );
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        sessions: Array<{ id: string; parentSessionId: string }>;
      };
      expect(
        listJson.sessions.some(
          (row) => row.id === a1.helperSessionId && row.parentSessionId === workerId,
        ),
      ).toBe(true);

      const admit2 = await machinePost(
        s,
        '/api/machine/oar/helpers/admit',
        {
          parentSessionId: workerId,
          parentRunEpoch: 1,
          runtime: 'claude',
          workspaceMode: 'own',
          name: 'worker-2',
          task: 'Implement follow-up',
        },
        machineToken,
      );
      expect(admit2.status).toBe(200);
      const a2 = (await admit2.json()) as {
        outcome: string;
        helperSessionId: string;
        position: number;
      };
      expect(a2.outcome).toBe('queued');
      expect(a2.position).toBe(1);

      const batch = {
        sessionId: a1.helperSessionId,
        runEpoch: a1.runEpoch,
        records: [
          { oarSeq: 0, at: 1000, kind: 'user', payload: { text: 'Review diff carefully' } },
          { oarSeq: 1, at: 1010, kind: 'assistant', payload: { text: 'Looks good!' } },
        ],
      };
      const app1 = await machinePost(
        s,
        `/api/machine/oar/sessions/${a1.helperSessionId}/append`,
        batch,
        machineToken,
      );
      expect(app1.status).toBe(200);
      const appDup = await machinePost(
        s,
        `/api/machine/oar/sessions/${a1.helperSessionId}/append`,
        batch,
        machineToken,
      );
      expect(appDup.status).toBe(200);
      expect(((await appDup.json()) as { duplicates: number }).duplicates).toBe(2);

      const readRes = await s.app.request(
        `/api/oar/sessions/${a1.helperSessionId}/records?viewKind=worker&limit=50`,
      );
      expect(readRes.status).toBe(200);
      const readJson = (await readRes.json()) as { records: Array<{ oarSeq: number }> };
      expect(readJson.records.map((r) => r.oarSeq)).toEqual([0, 1]);

      const sseAbort = new AbortController();
      const eventsRes = await s.app.request(
        `/api/oar/sessions/${a1.helperSessionId}/events?afterSeq=1&viewKind=worker`,
        {
          signal: sseAbort.signal,
        },
      );
      expect(eventsRes.status).toBe(200);
      expect(eventsRes.headers.get('content-type')).toContain('text/event-stream');
      const reader = eventsRes.body?.getReader();
      expect(reader).toBeDefined();
      const firstChunk = await Promise.race([
        reader!.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), 1500),
        ),
      ]);
      const chunkText = firstChunk.value ? new TextDecoder().decode(firstChunk.value) : '';
      expect(chunkText).toContain('Looks good!');
      sseAbort.abort();

      published.length = 0;
      const rep1 = await machinePost(
        s,
        `/api/machine/oar/helpers/${a1.helperSessionId}/report`,
        {
          parentSessionId: workerId,
          runEpoch: a1.runEpoch,
          turn: 1,
          outcome: 'completed',
          summary: 'Looks good!',
          runtimeSessionId: 'rt-h1',
        },
        machineToken,
      );
      expect(rep1.status).toBe(200);
      const rep1Json = (await rep1.json()) as {
        duplicate: boolean;
        deliveryState: string;
        session: { status: string; runtimeSessionId: string | null };
      };
      expect(rep1Json.duplicate).toBe(false);
      expect(rep1Json.session.status).toBe('completed');
      expect(rep1Json.session.runtimeSessionId).toBe('rt-h1');
      expect(published.some((e) => e.type === 'session.updated')).toBe(true);

      const waitSlot = await machinePost(
        s,
        `/api/machine/oar/helpers/${a2.helperSessionId}/wait-slot`,
        {
          timeoutMs: 200,
        },
        machineToken,
      );
      expect(waitSlot.status).toBe(200);
      expect(((await waitSlot.json()) as { status: string }).status).toBe('admitted');

      const reopen = await machinePost(
        s,
        `/api/machine/oar/helpers/${a1.helperSessionId}/reopen`,
        {
          parentSessionId: workerId,
          parentRunEpoch: 1,
        },
        machineToken,
      );
      expect(reopen.status).toBe(200);
      const reopened = (await reopen.json()) as { ok: boolean; runEpoch: number };
      expect(reopened.ok).toBe(true);
      expect(reopened.runEpoch).toBe(2);

      const turn2 = await machinePost(
        s,
        `/api/machine/oar/sessions/${a1.helperSessionId}/append`,
        {
          sessionId: a1.helperSessionId,
          runEpoch: 2,
          records: [{ oarSeq: 0, at: 2000, kind: 'assistant', payload: { text: 'Second turn' } }],
        },
        machineToken,
      );
      expect(turn2.status).toBe(200);

      published.length = 0;
      const directStop = await s.app.request(`/api/oar/sessions/${a1.helperSessionId}/stop`, {
        method: 'POST',
      });
      expect(directStop.status).toBe(200);
      expect(
        s.db.select().from(session).where(eq(session.id, a1.helperSessionId)).get()?.status,
      ).toBe('interrupted');
      expect(published.some((e) => e.type === 'session.updated')).toBe(true);
    } finally {
      unsub();
    }
  });

  test('helper failure, parent stop, runner offline, and reconnect presence keep helper status accurate', async () => {
    const { s, machineId, machineToken, workerId, unsub } = await createEnv(3);
    try {
      const a1 = (await (
        await machinePost(
          s,
          '/api/machine/oar/helpers/admit',
          {
            parentSessionId: workerId,
            parentRunEpoch: 1,
            runtime: 'codex',
            workspaceMode: 'shared',
          },
          machineToken,
        )
      ).json()) as { helperSessionId: string; runEpoch: number };
      expect(a1.helperSessionId).toBeTruthy();
      const a2 = (await (
        await machinePost(
          s,
          '/api/machine/oar/helpers/admit',
          {
            parentSessionId: workerId,
            parentRunEpoch: 1,
            runtime: 'claude',
            workspaceMode: 'shared',
          },
          machineToken,
        )
      ).json()) as { helperSessionId: string; runEpoch: number };

      const failRes = await machinePost(
        s,
        `/api/machine/oar/helpers/${a1.helperSessionId}/report`,
        {
          parentSessionId: workerId,
          runEpoch: a1.runEpoch,
          turn: 1,
          outcome: 'failed',
          summary: 'boom',
        },
        machineToken,
      );
      expect(failRes.status).toBe(200);
      expect(
        s.db.select().from(session).where(eq(session.id, a1.helperSessionId)).get()?.status,
      ).toBe('failed');

      s.db.run(`UPDATE machine SET online = 0 WHERE id = '${machineId}'`);
      sweepOfflineRunners({
        db: s.db,
        hub: s.hub,
        user: s.user,
        machineHub: s.machineHub,
        store: oarStreamStoreOf(s.ctx),
      } as never);
      expect(
        s.db.select().from(session).where(eq(session.id, a2.helperSessionId)).get()?.status,
      ).toBe('parked_offline');

      reconcileOarWorkerPresence(oarWorkerDispatchOf(s.ctx), {
        machineId,
        bootId: 'boot-1',
        held: [
          { sessionId: workerId, runEpoch: 1, phase: 'active' },
          { sessionId: a2.helperSessionId, runEpoch: 1, phase: 'active' },
        ],
      });
      expect(
        s.db.select().from(session).where(eq(session.id, a2.helperSessionId)).get()?.status,
      ).toBe('active');

      reconcileOarWorkerPresence(oarWorkerDispatchOf(s.ctx), {
        machineId,
        bootId: 'boot-2',
        held: [{ sessionId: workerId, runEpoch: 1, phase: 'active' }],
      });
      expect(
        s.db.select().from(session).where(eq(session.id, a2.helperSessionId)).get()?.status,
      ).toBe('interrupted');

      const a3 = (await (
        await machinePost(
          s,
          '/api/machine/oar/helpers/admit',
          {
            parentSessionId: workerId,
            parentRunEpoch: 1,
            runtime: 'codex',
            workspaceMode: 'shared',
          },
          machineToken,
        )
      ).json()) as { helperSessionId: string; runEpoch: number };
      const stopRes = await s.app.request(`/api/oar/sessions/${workerId}/stop`, {
        method: 'POST',
      });
      expect(stopRes.status).toBe(200);
      expect(
        s.db.select().from(session).where(eq(session.id, a3.helperSessionId)).get()?.status,
      ).toBe('interrupted');
    } finally {
      unsub();
    }
  });
});
