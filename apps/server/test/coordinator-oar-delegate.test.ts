import { REPLY_UI_VS_HTML_PROMPT, STEP_DESCRIPTION_PROMPT } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  session as sessionTable,
  team as teamTable,
} from '../src/db/schema.js';
import {
  buildWorkerHelperInstructions,
  WORKER_HAND_BACK_INSTRUCTIONS,
} from '../src/prompts/worker.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

async function callTool(
  s: TestServer,
  name: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return (await testCoordinatorMcpTool(s, name).invoke(params)) as Record<string, unknown>;
}

function sessionRows(s: TestServer) {
  return s.db.select().from(sessionTable).where(eq(sessionTable.teamId, s.team.id)).all();
}

function subscribeRunner(s: TestServer, machineId: string, events: unknown[]): void {
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    events.push(event);
  });
  disposables.push(release);
}

describe('Coordinator single-task delegation through the live MCP tools', () => {
  test('dispatch_task creates one worker session on a connected runner and sends the dispatch event', async () => {
    const s = bootServer({
      authToken: 'owner-token-coordinator-oar-delegate',
    });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    const events: unknown[] = [];
    subscribeRunner(s, machineId, events);

    const body = await callTool(s, 'dispatch_task', {
      machineId,
      prompt: 'Inspect the repository',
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
        promptOrigin: { kind: 'user', source: 'owner' },
        appendSystemPrompt: `${buildWorkerHelperInstructions('inherit')}\n\n${WORKER_HAND_BACK_INSTRUCTIONS}\n\n${REPLY_UI_VS_HTML_PROMPT}\n\n${STEP_DESCRIPTION_PROMPT}`,
        helperPolicy: 'inherit',
        runEpoch: 1,
        clientMessageId: 'client-1',
        secretNames: [],
        commitIdentity: expect.objectContaining({
          name: expect.any(String),
          email: expect.any(String),
        }),
      },
    ]);
  });

  test('retrying dispatch_task with the same clientMessageId reuses the session without resending', async () => {
    const s = bootServer({
      authToken: 'owner-token-coordinator-oar-delegate',
    });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    const events: unknown[] = [];
    subscribeRunner(s, machineId, events);

    const params = {
      machineId,
      prompt: 'Inspect the repository',
      clientMessageId: 'client-1',
    };
    const first = await callTool(s, 'dispatch_task', params);
    const retry = await callTool(s, 'dispatch_task', params);

    expect(retry.workerSessionId).toBe(first.workerSessionId);
    expect(retry.status).toBe('opening');
    expect(events).toHaveLength(1);
    expect(sessionRows(s)).toHaveLength(1);
  });

  test('dispatch_task refuses an offline runner without creating a session', async () => {
    const s = bootServer({
      authToken: 'owner-token-coordinator-oar-delegate',
    });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-offline' });

    await expect(
      callTool(s, 'dispatch_task', {
        machineId,
        prompt: 'Inspect the repository',
        clientMessageId: 'client-offline',
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(sessionRows(s)).toEqual([]);
  });

  test('dispatch_task refuses a runner from another team', async () => {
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
      callTool(s, 'dispatch_task', {
        machineId: foreignId,
        prompt: 'Inspect the repository',
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(sessionRows(s)).toEqual([]);
  });

  test('message_task relays live input to the owning runner without creating another session', async () => {
    const s = bootServer({
      authToken: 'owner-token-coordinator-oar-delegate',
    });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-one' });
    const events: unknown[] = [];
    subscribeRunner(s, machineId, events);

    const dispatched = await callTool(s, 'dispatch_task', {
      machineId,
      prompt: 'Inspect the repository',
      clientMessageId: 'client-1',
    });
    const result = await callTool(s, 'message_task', {
      sessionId: dispatched.workerSessionId,
      text: 'Continue with the tests',
      clientMessageId: 'client-2',
    });

    expect(result).toMatchObject({ ok: true, mode: 'live_steer' });
    expect(events[1]).toEqual({
      type: 'oar.worker.input',
      sessionId: dispatched.workerSessionId,
      runEpoch: 1,
      text: 'Continue with the tests',
      clientMessageId: 'client-2',
      origin: { kind: 'user', source: 'coordinator' },
    });
    expect(sessionRows(s)).toHaveLength(1);
  });
});
