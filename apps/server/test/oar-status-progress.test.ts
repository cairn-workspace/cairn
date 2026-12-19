import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine as machineTable,
  session as sessionTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { taskModel } from '../src/services/conversations/conversation-model.js';
import { newestMessagePage } from '../src/services/conversations/message-page.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { roundStart } from '../src/services/tasks/build-rows.js';
import { bootServer, insertMachine, seedRoute, seedTaskModel, type TestServer } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const THREAD_ID = 'chief-thread-oar-status-progress';

function seedCoordinatorThread(s: TestServer): string {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id: THREAD_ID,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
  return chiefRow.id;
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

async function appendRecords(
  s: TestServer,
  token: string,
  sessionId: string,
  records: Array<Record<string, unknown>>,
) {
  const response = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, runEpoch: 1, records }),
  });
  expect(response.status).toBe(200);
}

async function dispatchTask(s: TestServer, machineId: string, title = 'Inspect the queue') {
  return (await testCoordinatorMcpTool(s, 'dispatch_task', {
    threadId: THREAD_ID,
    sessionId: 'coord-session-oar-status-progress',
  }).invoke({
    title,
    prompt: `Do ${title} and report the result.`,
    machineId,
  })) as { id: string; workerSessionId: string };
}

function boot() {
  const s = bootServer({ authToken: null });
  disposables.push(() => s.dispose());
  seedCoordinatorThread(s);
  return s;
}

describe('OAR status and progress reads', () => {
  test('bootstrap exposes live worker progress and the machine running row', async () => {
    const s = boot();
    const machineId = insertMachine(s, { name: 'status-live' });
    const token = machineToken(s, machineId);
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    disposables.push(release);
    const task = await dispatchTask(s, machineId);
    const streamAt = Date.now() + 5_000;

    await appendRecords(s, token, task.workerSessionId, [
      { oarSeq: 0, at: streamAt, kind: 'assistant', payload: { text: 'working' } },
    ]);

    const response = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      todos: Array<{
        id: string;
        oarSessionId?: string;
        lastProgressAt?: number;
        waitingOn?: unknown;
      }>;
      machines: Array<{
        id: string;
        running: Array<{ threadId: string; lastProgressAt?: number }>;
      }>;
    };
    const todoDoc = body.todos.find((row) => row.id === task.id);
    expect(todoDoc?.oarSessionId).toBe(task.workerSessionId);
    expect(todoDoc?.lastProgressAt).toBeGreaterThanOrEqual(streamAt);
    expect(todoDoc?.waitingOn).toBeUndefined();
    const machineDoc = body.machines.find((row) => row.id === machineId);
    expect(machineDoc?.running).toEqual([
      expect.objectContaining({ threadId: task.id, lastProgressAt: expect.any(Number) }),
    ]);
  });

  test('a rate-limit frame parks the task on quota with its resume time', async () => {
    const s = boot();
    const machineId = insertMachine(s, { name: 'status-rate-limit' });
    const token = machineToken(s, machineId);
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    disposables.push(release);
    const task = await dispatchTask(s, machineId);
    const retryAt = Date.now() + 60_000;

    await appendRecords(s, token, task.workerSessionId, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'error',
        payload: {
          event: 'turn_ended',
          outcome: 'failed',
          failure: 'rate_limited',
          reason: 'usage limit reached',
          retryAt,
        },
      },
    ]);

    const response = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`);
    const body = (await response.json()) as {
      todos: Array<{ id: string; waitingOn?: { on: string; retryAt: number | null } }>;
    };
    expect(body.todos.find((row) => row.id === task.id)?.waitingOn).toEqual({
      on: 'quota',
      retryAt,
    });
  });

  test('an offline runner is reported while its opening worker cannot start', async () => {
    const s = boot();
    const machineId = insertMachine(s, { name: 'status-offline' });
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    disposables.push(release);
    const task = await dispatchTask(s, machineId, 'Wait for runner');
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, machineId)).run();

    const response = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`);
    const body = (await response.json()) as {
      todos: Array<{
        id: string;
        waitingOn?: { on: string; waitingFor?: { machineId: string; name: string } };
      }>;
    };
    expect(body.todos.find((row) => row.id === task.id)?.waitingOn).toMatchObject({
      on: 'machine',
      waitingFor: { machineId },
    });
  });

  test('coordinator machine outage is surfaced in bootstrap', async () => {
    const s = boot();
    const machineId = insertMachine(s, { name: 'coordinator-offline' });
    seedRoute(s, 'coordinator', { machineId, provider: 'claude-code', modelId: 'claude-test' });
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, machineId)).run();

    const response = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`);
    const body = (await response.json()) as {
      chief: { outage?: { reason: string; model: string | null } | null };
    };
    expect(body.chief.outage).toEqual({
      reason: 'runner-offline',
      model: 'claude-test',
      retryAt: null,
    });
  });

  test('worker usage frames resolve the active task model and round start', async () => {
    const s = boot();
    const machineId = insertMachine(s, { name: 'status-model' });
    const token = machineToken(s, machineId);
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    disposables.push(release);
    seedTaskModel(s, { provider: 'claude-code', modelId: 'claude-test' });
    const task = await dispatchTask(s, machineId);
    const previousHome = process.env.CAIRN_HOME;
    process.env.CAIRN_HOME = s.homeDir;
    disposables.push(() => {
      if (previousHome === undefined) delete process.env.CAIRN_HOME;
      else process.env.CAIRN_HOME = previousHome;
    });
    await appendRecords(s, token, task.workerSessionId, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'usage',
        payload: { model: 'other-provider/other-model', usage: { input: 1, output: 1 } },
      },
    ]);

    const model = taskModel(s.db, s.team.id, task.id);
    expect(model.fromNextTurn).toBe(true);
    const sessionRow = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, task.workerSessionId))
      .get();
    expect(roundStart({ db: s.db, hub: s.hub, user: s.user }, task.workerSessionId)).toBe(
      sessionRow?.createdAt,
    );
  });

  test('coordinator inputs interleave turn boundary rows in message pages', () => {
    const s = boot();
    const base = Date.now() - 10_000;
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'input-turn-boundary',
        threadId: THREAD_ID,
        stepId: 'turn-boundary',
        kind: 'initial',
        ownerMessageIds: [],
        content: 'hello coordinator',
        state: 'consumed',
        entryId: 'entry-turn-boundary',
        createdAt: base + 100,
      })
      .run();
    s.db
      .insert(chiefMessage)
      .values({
        id: 'turn-boundary-work',
        threadId: THREAD_ID,
        role: 'assistant',
        content: 'working on it',
        createdAt: base + 200,
      })
      .run();

    const page = newestMessagePage(s.db, chiefMessage, THREAD_ID, { limit: 20 });
    expect(page.messages.map((row) => row.id)).toEqual([
      'user-turn-boundary',
      'turn-boundary-work',
    ]);
    expect(page.messages[0]).toMatchObject({ role: 'system', createdAt: base + 100 });
  });

  test('failed worker session is excluded from machine running', async () => {
    const s = boot();
    const machineId = insertMachine(s, { name: 'status-failed' });
    const token = machineToken(s, machineId);
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    disposables.push(release);
    const task = await dispatchTask(s, machineId);

    const statusRes = await s.app.request(
      `/api/machine/oar/sessions/${task.workerSessionId}/status`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: task.workerSessionId,
          runEpoch: 1,
          status: 'failed',
        }),
      },
    );
    expect(statusRes.status).toBe(200);

    const response = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      machines: Array<{ id: string; running: Array<{ threadId: string }> }>;
    };
    const machineDoc = body.machines.find((row) => row.id === machineId);
    expect(machineDoc?.running).toEqual([]);
  });
});
