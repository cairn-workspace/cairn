import { RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { upsertRoutingRule } from '../src/accounts/providers/routing-rules.js';
import { selectLiveDevinWireModel, writeTopModels } from '../src/accounts/providers/top-models.js';
import {
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  team as teamTable,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { createAutonomousTodo } from '../src/runtime/tasks/todos.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import {
  deliverParkedQuestionOutcome,
  dispatchOarWorker,
} from '../src/services/oar/oar-worker-dispatch.js';
import { resolveWorkerRouteCandidates } from '../src/services/oar/worker-dispatch-routing.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setupLiveDevinServer() {
  const s = bootServer({});
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'devin-live-runner' });
  s.db
    .update(machineTable)
    .set({
      online: true,
      capabilities: {
        mcpServers: [],
        skills: [],
        devin: {
          installed: true,
          models: [
            { id: 'swe-2-1-medium', name: 'SWE-2.1 Medium' },
            { id: 'swe-2-high', name: 'SWE-2 High' },
            { id: 'swe-2-flash-medium', name: 'SWE-2 Flash Medium' },
          ],
        },
        accounts: {
          devin: {
            activeAccountId: 'acct-1',
            accounts: [{ id: 'acct-1', label: 'Devin', state: 'signed-in', paused: false }],
          },
        },
      },
    })
    .where(eq(machineTable.id, machineId))
    .run();
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  disposables.push(release);
  return { s, machineId };
}

describe('issue #5477: guard against unadvertised Devin models like swe-2.5', () => {
  test('selectLiveDevinWireModel returns null when live catalog is non-empty and model is unadvertised', () => {
    const live = ['swe-2-1-medium', 'swe-2-high', 'swe-2-flash-medium'];
    expect(selectLiveDevinWireModel(live, 'swe-2.5', null)).toBeNull();
    expect(selectLiveDevinWireModel(live, 'swe-2-1', 'xhigh')).toBe('swe-2-1-medium');
    expect(selectLiveDevinWireModel([], 'swe-2-1', 'high')).toBe('swe-2-1-medium');
  });

  test('resolveWorkerRouteCandidates rejects unadvertised Devin override, skips stale top_models, and omits stale coordinator_rule model', () => {
    const { s, machineId } = setupLiveDevinServer();

    expect(() =>
      resolveWorkerRouteCandidates(s.db, s.team.id, {
        overrideModel: { provider: 'devin', modelId: 'swe-2.5', thinkingLevel: null },
      }),
    ).toThrow(HttpError);

    writeTopModels(s.db, s.team.id, [
      { provider: 'devin', modelId: 'swe-2.5', thinkingLevel: null },
      { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: null },
    ]);
    const topCandidates = resolveWorkerRouteCandidates(s.db, s.team.id, {});
    expect(topCandidates).toHaveLength(1);
    expect(topCandidates[0]).toMatchObject({
      runtime: 'devin',
      model: 'swe-2-1-medium',
      source: 'top_models',
    });

    writeTopModels(s.db, s.team.id, []);
    upsertRoutingRule(s.db, s.team.id, 'coordinator', {
      machineId,
      provider: 'devin',
      modelId: 'swe-2.5',
      thinkingLevel: null,
    });
    const coordCandidates = resolveWorkerRouteCandidates(s.db, s.team.id, {});
    expect(coordCandidates[0]).toMatchObject({
      runtime: 'devin',
      source: 'coordinator_rule',
    });
    expect(coordCandidates[0]?.model).toBeUndefined();
  });

  test('dispatchOarWorker and dispatch_task reject unadvertised inherited todo.routeOverride.model before creating a session', async () => {
    const { s, machineId } = setupLiveDevinServer();
    const deps = oarWorkerDispatchOf(s.ctx);

    await expect(
      dispatchOarWorker(deps, {
        prompt: 'fix window drag',
        machineId,
        routeOverrideModel: { provider: 'devin', modelId: 'swe-2.5' },
      }),
    ).rejects.toMatchObject({ status: 400 });

    expect(s.db.select().from(sessionTable).all()).toHaveLength(0);

    const projectId = 'proj-5477';
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'Cairn',
      })
      .run();
    const createdTodo = createAutonomousTodo(
      { db: s.db, hub: s.hub, user: s.user },
      {
        teamId: s.team.id,
        projectId,
        title: 's193 桌面端窗口可拖拽区域修复（Devin）',
        spec: 'fix drag region',
        createdBy: s.user.id,
        ownerId: s.user.id,
        routeOverride: {
          machineId,
          model: { provider: 'devin', modelId: 'swe-2.5', thinkingLevel: null },
        },
        publish: false,
      },
    );
    const todoId = createdTodo.id;

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: deps.store,
      sessionId: 'coord-5477',
      threadId: 'chief-5477',
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    const dispatchTool = tools.find((t) => t.name === 'dispatch_task')!;

    await expect(
      dispatchTool.invoke({
        taskId: todoId,
        prompt: 'fix window drag',
      }),
    ).rejects.toMatchObject({ status: 400 });

    expect(s.db.select().from(sessionTable).all()).toHaveLength(0);
  });

  test('resolveWorkerRouteCandidates includes effort on override only when defined', () => {
    const { s } = setupLiveDevinServer();
    const withEffort = resolveWorkerRouteCandidates(s.db, s.team.id, {
      overrideModel: { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: 'medium' },
    });
    expect(withEffort[0]).toMatchObject({
      runtime: 'devin',
      model: 'swe-2-1-medium',
      effort: 'medium',
    });

    const withoutEffort = resolveWorkerRouteCandidates(s.db, s.team.id, {
      overrideModel: { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: null },
    });
    expect(withoutEffort[0]).toMatchObject({ runtime: 'devin', model: 'swe-2-1-medium' });
    expect('effort' in withoutEffort[0]!).toBe(false);
  });

  test('deliverParkedQuestionOutcome rejects cross-team session with 404', async () => {
    const { s } = setupLiveDevinServer();
    const deps = oarWorkerDispatchOf(s);
    const now = Date.now();
    s.db
      .insert(teamTable)
      .values({ id: 'other-team-id', name: 'Other Team', createdAt: now })
      .run();
    s.db
      .insert(sessionTable)
      .values({
        id: 'sess-other-team',
        teamId: 'other-team-id',
        kind: 'worker',
        runtime: 'devin',
        status: 'completed',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();

    let caught: unknown;
    try {
      await deliverParkedQuestionOutcome(deps, {
        sessionId: 'sess-other-team',
        prompt: 'continue',
        clientMessageId: 'cm-1',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HttpError);
    expect((caught as HttpError).status).toBe(404);

    s.db
      .insert(sessionTable)
      .values({
        id: 'sess-same-team',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'devin',
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();

    let sameTeamCaught: unknown;
    try {
      await deliverParkedQuestionOutcome(deps, {
        sessionId: 'sess-same-team',
        prompt: 'continue',
        clientMessageId: 'cm-2',
      });
    } catch (err) {
      sameTeamCaught = err;
    }
    expect(sameTeamCaught).toBeInstanceOf(HttpError);
    expect((sameTeamCaught as HttpError).status).toBe(409);
  });

  test('dispatch_task allows tasks without inherited model and scopes inherited model check to machineId', async () => {
    const { s, machineId: machineA } = setupLiveDevinServer();
    s.db
      .update(machineTable)
      .set({
        online: true,
        capabilities: {
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          mcpServers: [],
          skills: [],
          antigravity: {
            installed: true,
            models: [{ id: 'ag-only-a', name: 'AG A' }],
          },
          devin: {
            installed: true,
            models: [
              { id: 'swe-2-1-medium', name: 'SWE-2.1 Medium' },
              { id: 'swe-2-high', name: 'SWE-2 High' },
              { id: 'swe-2-flash-medium', name: 'SWE-2 Flash Medium' },
            ],
          },
          accounts: {
            devin: {
              activeAccountId: 'acct-1',
              accounts: [{ id: 'acct-1', label: 'Devin', state: 'signed-in', paused: false }],
            },
          },
        },
      })
      .where(eq(machineTable.id, machineA))
      .run();

    const machineB = insertMachine(s, { name: 'devin-b-runner' });
    s.db
      .update(machineTable)
      .set({
        online: true,
        capabilities: {
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          mcpServers: [],
          skills: [],
          antigravity: {
            installed: true,
            models: [{ id: 'ag-only-b', name: 'AG B' }],
          },
          devin: {
            installed: true,
            models: [{ id: 'swe-2-1-low', name: 'SWE-2.1 Low' }],
          },
          accounts: {
            devin: {
              activeAccountId: 'acct-b',
              accounts: [{ id: 'acct-b', label: 'Devin B', state: 'signed-in', paused: false }],
            },
          },
        },
      })
      .where(eq(machineTable.id, machineB))
      .run();
    const releaseB = s.machineHub.subscribeMachine(s.team.id, machineB, () => {});
    disposables.push(releaseB);

    writeTopModels(s.db, s.team.id, [
      { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: null },
    ]);

    const projectId = 'proj-5477-scope';
    s.db.insert(projectTable).values({ id: projectId, teamId: s.team.id, name: 'Cairn' }).run();

    const todoNoModel = createAutonomousTodo(
      { db: s.db, hub: s.hub, user: s.user },
      {
        teamId: s.team.id,
        projectId,
        title: 'Task without saved model',
        spec: 'do work',
        createdBy: s.user.id,
        ownerId: s.user.id,
        publish: false,
      },
    );

    const todoSavedA = createAutonomousTodo(
      { db: s.db, hub: s.hub, user: s.user },
      {
        teamId: s.team.id,
        projectId,
        title: 'Task with ag-only-a saved model',
        spec: 'do work',
        createdBy: s.user.id,
        ownerId: s.user.id,
        routeOverride: {
          machineId: machineA,
          model: { provider: 'antigravity', modelId: 'ag-only-a', thinkingLevel: null },
        },
        publish: false,
      },
    );

    const deps = oarWorkerDispatchOf(s);
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: deps.store,
      sessionId: 'coord-5477-scope',
      threadId: 'chief-5477-scope',
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    const dispatchTool = tools.find((t) => t.name === 'dispatch_task')!;

    await expect(
      dispatchTool.invoke({
        taskId: todoNoModel.id,
        prompt: 'run without saved model',
      }),
    ).resolves.toMatchObject({ todoId: todoNoModel.id, status: 'opening' });

    await expect(
      dispatchTool.invoke({
        taskId: todoSavedA.id,
        machineId: machineB,
        prompt: 'run on machineB without ag-only-a',
      }),
    ).rejects.toMatchObject({ status: 400 });

    const machineC = insertMachine(s, { name: 'devin-c-no-ag' });
    s.db
      .update(machineTable)
      .set({
        online: true,
        capabilities: {
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          mcpServers: [],
          skills: [],
          devin: {
            installed: true,
            models: [{ id: 'swe-2-1-medium', name: 'SWE-2.1 Medium' }],
          },
          accounts: {
            devin: {
              activeAccountId: 'acct-c',
              accounts: [{ id: 'acct-c', label: 'Devin C', state: 'signed-in', paused: false }],
            },
          },
        },
      })
      .where(eq(machineTable.id, machineC))
      .run();
    const releaseC = s.machineHub.subscribeMachine(s.team.id, machineC, () => {});
    disposables.push(releaseC);

    const todoSavedMissing = createAutonomousTodo(
      { db: s.db, hub: s.hub, user: s.user },
      {
        teamId: s.team.id,
        projectId,
        title: 'Task with ag-nonexistent saved model',
        spec: 'do work',
        createdBy: s.user.id,
        ownerId: s.user.id,
        routeOverride: {
          machineId: machineA,
          model: { provider: 'antigravity', modelId: 'ag-nonexistent', thinkingLevel: null },
        },
        publish: false,
      },
    );

    let errC: unknown;
    try {
      await dispatchTool.invoke({
        taskId: todoSavedMissing.id,
        machineId: machineC,
        prompt: 'run on machineC without antigravity catalog',
      });
    } catch (err) {
      errC = err;
    }
    if (errC instanceof HttpError) {
      expect(errC.message).not.toContain('is not in the live catalog');
    }
  });
});
