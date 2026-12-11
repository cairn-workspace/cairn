import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  session as sessionTable,
  team as teamTable,
} from '../src/db/schema.js';
import {
  type ChiefToolCtx,
  type ChiefToolDeps,
  executeChiefTool,
} from '../src/services/chief-tools.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function storeOf(s: TestServer): OarStreamStore {
  return new OarStreamStore({ db: s.db, streamsDir: join(s.homeDir, 'streams') });
}

function toolDeps(s: TestServer, store: OarStreamStore): ChiefToolDeps {
  return {
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    box: s.secretBox,
    user: s.user,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
    oarWorkers: () => ({
      db: s.db,
      machineHub: s.machineHub,
      store,
      teamId: s.team.id,
      secretBox: s.secretBox,
    }),
  };
}

function toolCtx(s: TestServer): ChiefToolCtx {
  return {
    teamId: s.team.id,
    userId: s.user.id,
    chiefId: 'chief-oar-delegate',
    threadId: 'thread-oar-delegate',
    chiefAgentId: null,
    conversationId: 'thread-oar-delegate',
  };
}

async function callTool(
  s: TestServer,
  store: OarStreamStore,
  name: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const text = await executeChiefTool(toolDeps(s, store), toolCtx(s), name, params);
  return JSON.parse(text) as Record<string, unknown>;
}

function sessionRows(s: TestServer) {
  return s.db.select().from(sessionTable).where(eq(sessionTable.teamId, s.team.id)).all();
}

describe('Coordinator single-task delegation to OAR worker dispatch', () => {
  test('dispatch_oar_worker creates one worker session on a connected runner and sends the dispatch event', async () => {
    const s = bootServer({
      authToken: 'owner-token-coordinator-oar-delegate',
    });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });
    try {
      const body = await callTool(s, storeOf(s), 'dispatch_oar_worker', {
        machineId,
        prompt: 'Inspect the repository',
        cwd: '/tmp/project',
        clientMessageId: 'client-1',
      });
      expect(body).toMatchObject({
        workerSessionId: expect.any(String),
        machineId,
        status: 'opening',
      });
      expect(body.requestId).toBe('client-1');
      const row = s.db
        .select()
        .from(sessionTable)
        .where(eq(sessionTable.id, body.workerSessionId as string))
        .all()[0];
      expect(row).toMatchObject({
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'antigravity',
        machineId,
        status: 'opening',
      });
      expect(events).toEqual([
        {
          type: 'oar.worker',
          sessionId: body.workerSessionId,
          runtime: 'antigravity',
          prompt: 'Inspect the repository',
          cwd: '/tmp/project',
          runEpoch: 1,
          clientMessageId: 'client-1',
          secretNames: [],
        },
      ]);
    } finally {
      release();
    }
  });

  test('retrying dispatch_oar_worker with the same clientMessageId reuses the session without resending', async () => {
    const s = bootServer({
      authToken: 'owner-token-coordinator-oar-delegate',
    });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });
    try {
      const store = storeOf(s);
      const params = {
        machineId,
        prompt: 'Inspect the repository',
        cwd: '/tmp/project',
        clientMessageId: 'client-1',
      };
      const first = await callTool(s, store, 'dispatch_oar_worker', params);
      const retry = await callTool(s, store, 'dispatch_oar_worker', params);
      expect(retry.workerSessionId).toBe(first.workerSessionId);
      expect(retry.status).toBe('opening');
      expect(events).toHaveLength(1);
      expect(sessionRows(s)).toHaveLength(1);
    } finally {
      release();
    }
  });

  test('dispatch_oar_worker refuses an offline runner without creating a session', async () => {
    const s = bootServer({
      authToken: 'owner-token-coordinator-oar-delegate',
    });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-offline' });
    await expect(
      callTool(s, storeOf(s), 'dispatch_oar_worker', {
        machineId,
        prompt: 'Inspect the repository',
        cwd: '/tmp/project',
        clientMessageId: 'client-offline',
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(sessionRows(s)).toEqual([]);
  });

  test('dispatch_oar_worker refuses a runner from another team', async () => {
    const s = bootServer({
      authToken: 'owner-token-coordinator-oar-delegate',
    });
    disposables.push(() => s.dispose());
    s.db
      .insert(teamTable)
      .values({ id: 'foreign-team-oar-delegate', name: 'Foreign', createdAt: 1 })
      .run();
    const foreignId = insertMachine(s, { name: 'runner-foreign' });
    s.db
      .update(machineTable)
      .set({ teamId: 'foreign-team-oar-delegate' })
      .where(eq(machineTable.id, foreignId))
      .run();
    await expect(
      callTool(s, storeOf(s), 'dispatch_oar_worker', {
        machineId: foreignId,
        prompt: 'Inspect the repository',
        cwd: '/tmp/project',
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(sessionRows(s)).toEqual([]);
  });

  test('send_oar_worker_input relays a follow-up to the owning runner without creating a session', async () => {
    const s = bootServer({
      authToken: 'owner-token-coordinator-oar-delegate',
    });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    const events: unknown[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event);
    });
    try {
      const store = storeOf(s);
      const dispatched = await callTool(s, store, 'dispatch_oar_worker', {
        machineId,
        prompt: 'Inspect the repository',
        cwd: '/tmp/project',
        clientMessageId: 'client-1',
      });
      const result = await callTool(s, store, 'send_oar_worker_input', {
        sessionId: dispatched.workerSessionId,
        text: 'Continue with the tests',
        clientMessageId: 'client-2',
      });
      expect(result).toEqual({ ok: true });
      expect(events[1]).toEqual({
        type: 'oar.worker.input',
        sessionId: dispatched.workerSessionId,
        runEpoch: 1,
        text: 'Continue with the tests',
        clientMessageId: 'client-2',
      });
      expect(sessionRows(s)).toHaveLength(1);
    } finally {
      release();
    }
  });
});
