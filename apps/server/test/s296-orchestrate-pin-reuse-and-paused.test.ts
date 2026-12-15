import { machineCapabilitiesSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/oar-coordinator-mcp.js';
import { dispatchOarWorker } from '../src/services/oar-worker-dispatch.js';
import { orchestrateTodo } from '../src/services/orchestrate.js';
import { createTodo } from '../src/services/todos.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setMachineAccount(
  s: TestServer,
  machineId: string,
  vendor: 'claude' | 'codex',
  opts: {
    state: 'signed-in' | 'signed-out' | 'expired' | 'limited' | 'unknown';
    paused: boolean;
    models?: string[];
  },
) {
  const existing = s.db
    .select({ capabilities: machineTable.capabilities })
    .from(machineTable)
    .where(eq(machineTable.id, machineId))
    .get();
  const nextCaps = machineCapabilitiesSchema.parse({
    ...(existing?.capabilities ?? {}),
    accounts: {
      ...(existing?.capabilities?.accounts ?? {}),
      [vendor]: {
        activeAccountId: 'system',
        accounts: [
          {
            id: 'system',
            label: '系统默认',
            state: opts.state,
            paused: opts.paused,
          },
        ],
      },
    },
  });
  const models = (opts.models ?? []).map((id) => ({ id, name: id }));
  s.db
    .update(machineTable)
    .set({
      ...(vendor === 'claude'
        ? { claudeCodeReport: { installed: true, hostname: machineId, models } }
        : { codexReport: { installed: true, hostname: machineId, models } }),
      capabilities: nextCaps,
    })
    .where(eq(machineTable.id, machineId))
    .run();
}

function dispatchTool(s: TestServer) {
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    hub: s.hub,
    user: s.user,
    teamId: s.team.id,
    sessionId: 'coord-session-s296',
    attachmentsDir: s.attachmentsDir,
  });
  const tool = tools.find((entry) => entry.name === 'dispatch_task');
  if (tool === undefined) throw new Error('dispatch_task is not offered');
  return async (args: Record<string, unknown>) =>
    (await tool.invoke(args)) as Record<string, unknown>;
}

describe('s296: orchestrate preserves pinned machine+model, dispatch_task reuses todoId, and dispatch respects paused accounts', () => {
  test('orchestrateTodo includes pinned machine name and pinned model in the prompt', () => {
    const s = bootServer({ authToken: 'tok-s296-1' });
    disposables.push(() => s.dispose());
    seedRoute(s, 'coordinator');

    const pinnedMachineId = insertMachine(s, { name: 'tw-dev-pinned' });
    const projectId = 'proj-s296-orch';
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        name: 'Orchestrate Target',
        teamId: s.team.id,
        repoKind: null,
      })
      .run();
    const created = createTodo(
      { db: s.db, hub: s.hub, user: s.user },
      {
        teamId: s.team.id,
        projectId,
        createdBy: s.user.id,
        ownerId: s.user.id,
        title: 'Run on pinned machine and model',
        spec: 'Verify pinned route override survives orchestration.',
        routeOverride: {
          machineId: pinnedMachineId,
          model: { provider: 'codex', modelId: 'gpt-5.4', thinkingLevel: null },
        },
      },
    );

    const res = orchestrateTodo({ db: s.db, hub: s.hub, user: s.user }, created.id);
    const content =
      typeof res.message.content === 'string'
        ? res.message.content
        : JSON.stringify(res.message.content);

    expect(content).toContain('tw-dev-pinned');
    expect(content).toContain('codex/gpt-5.4');
    expect(content).toContain(`todo:${created.id}`);
  });

  test('dispatch_task with todoId reuses existing todo in place and inherits pinned machineId and model', async () => {
    const s = bootServer({ authToken: 'tok-s296-2' });
    disposables.push(() => s.dispose());

    const defaultMachineId = insertMachine(s, { name: 'default-box' });
    const pinnedMachineId = insertMachine(s, { name: 'pinned-box' });
    setMachineAccount(s, defaultMachineId, 'codex', {
      state: 'signed-in',
      paused: false,
      models: ['gpt-5.4'],
    });
    setMachineAccount(s, pinnedMachineId, 'codex', {
      state: 'signed-in',
      paused: false,
      models: ['gpt-5.4'],
    });
    s.db.update(teamTable).set({ defaultMachineId }).where(eq(teamTable.id, s.team.id)).run();

    const customProjectId = 'proj-s296-reuse';
    s.db
      .insert(projectTable)
      .values({
        id: customProjectId,
        name: 'Reuse Target',
        teamId: s.team.id,
        repoKind: null,
      })
      .run();

    const created = createTodo(
      { db: s.db, hub: s.hub, user: s.user },
      {
        teamId: s.team.id,
        projectId: customProjectId,
        createdBy: s.user.id,
        ownerId: s.user.id,
        title: 'Original pinned todo',
        spec: 'Execute on pinned-box with codex/gpt-5.4',
        routeOverride: {
          machineId: pinnedMachineId,
          model: { provider: 'codex', modelId: 'gpt-5.4', thinkingLevel: null },
        },
      },
    );

    const eventsPinned: unknown[] = [];
    const rel1 = s.machineHub.subscribeMachine(s.team.id, defaultMachineId, () => {});
    const rel2 = s.machineHub.subscribeMachine(s.team.id, pinnedMachineId, (ev) => {
      eventsPinned.push(ev);
    });
    disposables.push(rel1, rel2);

    const beforeCount = s.db.select().from(todoTable).all().length;
    const body = await dispatchTool(s)({
      todoId: created.id,
      prompt: 'Execute the pinned task on the pinned runner.',
      clientMessageId: 's296-reuse-1',
    });

    const allTodos = s.db.select().from(todoTable).all();
    expect(allTodos).toHaveLength(beforeCount);
    expect(body.todoId).toBe(created.id);

    const updated = allTodos.find((entry) => entry.id === created.id);
    expect(updated).toMatchObject({
      id: created.id,
      projectId: customProjectId,
      phase: 'building',
      latestBuildId: body.workerSessionId,
    });
    expect(updated?.routeOverride).toMatchObject({
      machineId: pinnedMachineId,
      model: { provider: 'codex', modelId: 'gpt-5.4' },
    });

    const workerSession = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, String(body.workerSessionId)))
      .get();
    expect(workerSession?.machineId).toBe(pinnedMachineId);
    expect(workerSession?.runtime).toBe('codex');
    expect(eventsPinned).toEqual([
      expect.objectContaining({
        type: 'oar.worker',
        sessionId: body.workerSessionId,
        model: 'gpt-5.4',
      }),
    ]);
  });

  test('dispatchOarWorker skips paused runner and routes to unpaused runner', async () => {
    const s = bootServer({ authToken: 'tok-s296-3' });
    disposables.push(() => s.dispose());

    const pausedId = insertMachine(s, { name: 'paused-default' });
    const activeId = insertMachine(s, { name: 'unpaused-runner' });
    setMachineAccount(s, pausedId, 'claude', { state: 'signed-in', paused: true });
    setMachineAccount(s, activeId, 'claude', { state: 'signed-in', paused: false });

    s.db
      .update(teamTable)
      .set({ defaultMachineId: pausedId })
      .where(eq(teamTable.id, s.team.id))
      .run();

    const rel1 = s.machineHub.subscribeMachine(s.team.id, pausedId, () => {});
    const rel2 = s.machineHub.subscribeMachine(s.team.id, activeId, () => {});
    disposables.push(rel1, rel2);

    const res = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      prompt: 'Run on an unpaused claude account',
      runtime: 'claude',
      clientMessageId: 's296-skip-paused',
    });
    expect(res.machineId).toBe(activeId);
    expect(res.status).toBe('opening');
  });

  test('dispatchOarWorker fails closed with 409 when pinned runner or all runners are paused', async () => {
    const s = bootServer({ authToken: 'tok-s296-4' });
    disposables.push(() => s.dispose());

    const pausedA = insertMachine(s, { name: 'paused-a' });
    const pausedB = insertMachine(s, { name: 'paused-b' });
    setMachineAccount(s, pausedA, 'codex', { state: 'signed-in', paused: true });
    setMachineAccount(s, pausedB, 'codex', { state: 'signed-in', paused: true });

    const rel1 = s.machineHub.subscribeMachine(s.team.id, pausedA, () => {});
    const rel2 = s.machineHub.subscribeMachine(s.team.id, pausedB, () => {});
    disposables.push(rel1, rel2);

    let pinnedErr: unknown;
    try {
      await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
        prompt: 'Pinned to paused runner',
        runtime: 'codex',
        machineId: pausedA,
        clientMessageId: 's296-pinned-paused',
      });
    } catch (err) {
      pinnedErr = err;
    }
    expect(pinnedErr).toBeInstanceOf(HttpError);
    expect((pinnedErr as HttpError).status).toBe(409);
    expect((pinnedErr as HttpError).reason).toBe('runner-account-paused');

    let allPausedErr: unknown;
    try {
      await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
        prompt: 'Auto-select when all runners paused',
        runtime: 'codex',
        clientMessageId: 's296-all-paused',
      });
    } catch (err) {
      allPausedErr = err;
    }
    expect(allPausedErr).toBeInstanceOf(HttpError);
    expect((allPausedErr as HttpError).status).toBe(409);
    expect((allPausedErr as HttpError).reason).toBe('runner-account-paused');
  });

  test('dispatch_task with todoId allows explicit machineId override while preserving inherited model', async () => {
    const s = bootServer({ authToken: 'tok-s296-5' });
    disposables.push(() => s.dispose());

    const machineA = insertMachine(s, { name: 'box-a' });
    const machineB = insertMachine(s, { name: 'box-b' });
    setMachineAccount(s, machineA, 'codex', {
      state: 'signed-in',
      paused: false,
      models: ['gpt-5.4'],
    });
    setMachineAccount(s, machineB, 'codex', {
      state: 'signed-in',
      paused: false,
      models: ['gpt-5.4'],
    });

    const projectId = 'proj-s296-override';
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        name: 'Override Target',
        teamId: s.team.id,
        repoKind: null,
      })
      .run();

    const created = createTodo(
      { db: s.db, hub: s.hub, user: s.user },
      {
        teamId: s.team.id,
        projectId,
        createdBy: s.user.id,
        ownerId: s.user.id,
        title: 'Override machine only',
        spec: 'Pinned to box-a with codex/gpt-5.4',
        routeOverride: {
          machineId: machineA,
          model: { provider: 'codex', modelId: 'gpt-5.4', thinkingLevel: null },
        },
      },
    );

    const rel1 = s.machineHub.subscribeMachine(s.team.id, machineA, () => {});
    const rel2 = s.machineHub.subscribeMachine(s.team.id, machineB, () => {});
    disposables.push(rel1, rel2);

    const body = await dispatchTool(s)({
      todoId: created.id,
      machineId: 'box-b',
      prompt: 'Run on box-b while preserving codex/gpt-5.4',
      clientMessageId: 's296-override-1',
    });

    expect(body.todoId).toBe(created.id);
    const updated = s.db.select().from(todoTable).where(eq(todoTable.id, created.id)).get();
    expect(updated?.routeOverride).toMatchObject({
      machineId: machineB,
      model: { provider: 'codex', modelId: 'gpt-5.4' },
    });
    const workerSession = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, String(body.workerSessionId)))
      .get();
    expect(workerSession?.machineId).toBe(machineB);
    expect(workerSession?.runtime).toBe('codex');
  });
});
