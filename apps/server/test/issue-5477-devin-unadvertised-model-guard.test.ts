import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/oar-coordinator-mcp.js';
import {
  dispatchOarWorker,
  resolveWorkerRouteCandidates,
} from '../src/services/oar-worker-dispatch.js';
import { upsertRoutingRule } from '../src/services/routing-rules.js';
import { createAutonomousTodo } from '../src/services/todos.js';
import { selectLiveDevinWireModel, writeTopModels } from '../src/services/top-models.js';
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
        todoId,
        prompt: 'fix window drag',
      }),
    ).rejects.toMatchObject({ status: 400 });

    expect(s.db.select().from(sessionTable).all()).toHaveLength(0);
  });
});
