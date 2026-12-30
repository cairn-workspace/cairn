import { machineCapabilitiesSchema, OAR_MANAGED_HARNESSES } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { machine, todo } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  buildOarWorkerEventPlan,
  dispatchOarWorker,
  resolveWorkerRoute,
} from '../src/services/oar/oar-worker-dispatch.js';
import { resolveWorkerRouteCandidates } from '../src/services/oar/worker-dispatch-routing.js';
import { upsertRoutingRule } from '../src/services/providers/routing-rules.js';
import { writeTopModels } from '../src/services/providers/top-models.js';
import { bootServer, insertMachine, postProject, req } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

function setupServer() {
  const s = bootServer({ claimHoldMs: 100 });
  disposables.push(() => s.dispose());
  return s;
}

describe('issue #5475: canonical harness wire model invariant across all 24 OAR harnesses and Devin SWE families', () => {
  test('resolveWorkerRouteCandidates never emits bare swe-2-1 or fabricated effort-suffixed Devin ACP IDs', () => {
    const s = setupServer();
    for (const [inputModelId, thinkingLevel, expectedWire] of [
      ['swe-2-1', null, 'swe-2-1-medium'],
      ['swe-2-1', 'low', 'swe-2-1-medium'],
      ['swe-2-1', 'medium', 'swe-2-1-medium'],
      ['swe-2-1', 'high', 'swe-2-1-medium'],
      ['swe-2-1', 'xhigh', 'swe-2-1-medium'],
      ['swe-2-1', 'max', 'swe-2-1-medium'],
      ['swe-2-1-high', null, 'swe-2-1-medium'],
      ['swe-2-1-xhigh', 'high', 'swe-2-1-medium'],
      ['swe-2', null, 'swe-2-high'],
      ['swe-2', 'low', 'swe-2-high'],
      ['swe-2-low', 'medium', 'swe-2-high'],
      ['swe-2-flash', null, 'swe-2-flash-medium'],
      ['swe-2-flash', 'high', 'swe-2-flash-medium'],
      ['swe-2-flash-max', null, 'swe-2-flash-medium'],
      ['swe-2-1-priority', 'high', 'swe-2-1-priority'],
      ['adaptive', null, 'adaptive'],
    ] as const) {
      const candidates = resolveWorkerRouteCandidates(s.db, s.team.id, {
        overrideModel: { provider: 'devin', modelId: inputModelId, thinkingLevel },
      });
      expect(candidates[0]).toMatchObject({
        runtime: 'devin',
        model: expectedWire,
        source: 'override',
      });
    }
  });

  test('PUT /api/oar/sessions/:id/model stores canonical Devin ACP wire model instead of bare swe-2-1', async () => {
    const s = setupServer();
    const projectId = await postProject(s.app, 'p-5475');
    const machineId = insertMachine(s, { name: 'devin-host' });
    s.db
      .update(machine)
      .set({
        online: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          devin: {
            installed: true,
            models: [{ id: 'swe-2-1-medium', name: 'SWE-2.1 Medium' }],
          },
          accounts: {
            devin: {
              activeAccountId: 'acct-1',
              accounts: [{ id: 'acct-1', label: 'Devin', state: 'signed-in', paused: false }],
            },
          },
        },
      })
      .where(eq(machine.id, machineId))
      .run();
    const store = oarStreamStoreOf(s.ctx);
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'devin',
      machineId,
    });
    const createTodoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'Switch model to Devin SWE-2.1',
      spec: 'Verify canonical wire model',
    });
    expect(createTodoRes.status).toBe(201);
    const todoBody = (await createTodoRes.json()) as { id: string };
    const todoId = todoBody.id;

    s.db.update(todo).set({ latestBuildId: created.id }).where(eq(todo.id, todoId)).run();

    const res = await req(s.app, 'PUT', `/api/oar/sessions/${created.id}/model`, {
      model: { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: 'high' },
    });
    expect(res.status).toBe(200);

    const meta = store.readSessionMetadata(created.id);
    expect(meta?.model).toBe('swe-2-1-medium');
  });

  test('buildOarWorkerEventPlan self-heals legacy persisted or caller bare/fabricated Devin wire models', async () => {
    const s = setupServer();
    const machineId = insertMachine(s, { name: 'devin-heal-host' });
    const store = oarStreamStoreOf(s.ctx);
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'devin',
      machineId,
    });

    store.writeSessionMetadata(created.id, {
      prompt: 'Retry legacy task',
      model: 'swe-2-1',
    });

    const planDeps = {
      db: s.db,
      store,
      secretBox: s.secretBox,
      dataDir: s.ctx.dataDir,
      logger: s.ctx.logger,
    };

    const fromPersisted = buildOarWorkerEventPlan(planDeps, {
      sessionId: created.id,
      runtime: 'devin',
      runEpoch: 2,
      clientMessageId: 'cm-heal-1',
      prompt: 'Continue',
      projectId: null,
      runner: { id: machineId, name: 'devin-heal-host' },
    });
    expect(fromPersisted.event.model).toBe('swe-2-1-medium');

    const fromCallerFabricated = buildOarWorkerEventPlan(planDeps, {
      sessionId: created.id,
      runtime: 'devin',
      runEpoch: 3,
      clientMessageId: 'cm-heal-2',
      prompt: 'Continue again',
      projectId: null,
      runner: { id: machineId, name: 'devin-heal-host' },
      model: 'swe-2-1-high',
    });
    expect(fromCallerFabricated.event.model).toBe('swe-2-1-medium');
  });

  test('all 24 OAR harnesses preserve canonical wire models through resolveWorkerRouteCandidates', () => {
    const s = setupServer();
    expect(OAR_MANAGED_HARNESSES.length).toBeGreaterThanOrEqual(21);
    for (const harness of OAR_MANAGED_HARNESSES) {
      const sampleModel = harness.id === 'devin' ? 'swe-2-1' : `${harness.id}-model-v1`;
      const expectedModel =
        harness.id === 'pi'
          ? `pi/${sampleModel}`
          : harness.id === 'devin'
            ? 'swe-2-1-medium'
            : sampleModel;
      const candidates = resolveWorkerRouteCandidates(s.db, s.team.id, {
        explicitRuntime: harness.id,
        overrideModel: { provider: harness.id, modelId: sampleModel, thinkingLevel: 'high' },
      });
      expect(candidates[0]?.runtime).toBe(harness.id);
      expect(candidates[0]?.model).toBe(expectedModel);
    }
  });

  test('resolves effort across override, top_models, coordinator_rule, resolveWorkerRoute, and buildOarWorkerEventPlan', async () => {
    const s = setupServer();
    const emptyRoute = resolveWorkerRoute(s.db, s.team.id);
    expect(emptyRoute).toEqual({ runtime: 'antigravity' });
    expect('model' in emptyRoute).toBe(false);
    expect('effort' in emptyRoute).toBe(false);

    const devinOff = resolveWorkerRouteCandidates(s.db, s.team.id, {
      overrideModel: { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: 'off' },
    });
    expect(devinOff[0]?.effort).toBe('none');

    const codexOff = resolveWorkerRouteCandidates(s.db, s.team.id, {
      overrideModel: { provider: 'codex', modelId: 'gpt-5', thinkingLevel: 'off' },
    });
    expect(codexOff[0]?.effort).toBe('off');

    const overrideNoEffort = resolveWorkerRouteCandidates(s.db, s.team.id, {
      overrideModel: { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: null },
    });
    expect('effort' in overrideNoEffort[0]!).toBe(false);

    const overrideWithEffort = resolveWorkerRoute(s.db, s.team.id, {
      overrideModel: { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: 'high' },
    });
    expect(overrideWithEffort).toEqual({
      runtime: 'devin',
      model: 'swe-2-1-medium',
      effort: 'high',
    });

    upsertRoutingRule(s.db, s.team.id, 'coordinator', {
      provider: 'devin',
      modelId: 'swe-2-1',
      thinkingLevel: 'high',
    });
    const coordMatch = resolveWorkerRouteCandidates(s.db, s.team.id, {});
    expect(coordMatch[0]?.source).toBe('coordinator_rule');
    expect(coordMatch[0]?.effort).toBe('high');

    const coordCrossRuntime = resolveWorkerRouteCandidates(s.db, s.team.id, {
      explicitRuntime: 'claude',
    });
    expect('effort' in coordCrossRuntime[0]!).toBe(false);

    upsertRoutingRule(s.db, s.team.id, 'coordinator', {
      provider: 'devin',
      modelId: 'swe-2-1',
      thinkingLevel: null,
    });
    const coordNoEffort = resolveWorkerRouteCandidates(s.db, s.team.id, {});
    expect('effort' in coordNoEffort[0]!).toBe(false);

    const machineId = insertMachine(s, { name: 'effort-dispatch-host' });
    const existingMachine = s.db.select().from(machine).where(eq(machine.id, machineId)).get();
    s.db
      .update(machine)
      .set({
        online: true,
        capabilities: machineCapabilitiesSchema.parse({
          ...(existingMachine?.capabilities ?? {}),
          mcpServers: [],
          skills: [],
          devin: {
            installed: true,
            models: [
              { id: 'swe-2-1-medium', name: 'SWE-2.1 Medium' },
              { id: 'adaptive', name: 'Adaptive' },
            ],
          },
          accounts: {
            devin: {
              activeAccountId: 'acct-1',
              accounts: [{ id: 'acct-1', label: 'Devin', state: 'signed-in', paused: false }],
            },
          },
        }),
      })
      .where(eq(machine.id, machineId))
      .run();
    const pushedEvents: Array<Record<string, unknown>> = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
        pushedEvents.push(event as Record<string, unknown>);
      }),
    );

    writeTopModels(s.db, s.team.id, [
      { provider: 'devin', modelId: 'adaptive', thinkingLevel: null },
    ]);
    const topNoEffort = resolveWorkerRouteCandidates(s.db, s.team.id, {});
    expect(topNoEffort[0]?.source).toBe('top_models');
    expect('effort' in topNoEffort[0]!).toBe(false);

    writeTopModels(s.db, s.team.id, [
      { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: 'high' },
    ]);
    const topWithEffort = resolveWorkerRouteCandidates(s.db, s.team.id, {});
    expect(topWithEffort[0]?.source).toBe('top_models');
    expect(topWithEffort[0]?.effort).toBe('high');

    const store = oarStreamStoreOf(s.ctx);
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'devin',
      machineId,
    });
    const planDeps = {
      db: s.db,
      store,
      secretBox: s.secretBox,
      dataDir: s.ctx.dataDir,
      logger: s.ctx.logger,
    };

    const planNoEffort = buildOarWorkerEventPlan(planDeps, {
      sessionId: created.id,
      runtime: 'devin',
      runEpoch: 1,
      clientMessageId: 'cm-no-effort',
      prompt: 'No effort',
      projectId: null,
      runner: { id: machineId, name: 'devin-heal-host' },
      model: 'swe-2-1-medium',
    });
    expect('effort' in planNoEffort.event).toBe(false);

    const planWithEffort = buildOarWorkerEventPlan(planDeps, {
      sessionId: created.id,
      runtime: 'devin',
      runEpoch: 2,
      clientMessageId: 'cm-with-effort',
      prompt: 'With effort',
      projectId: null,
      runner: { id: machineId, name: 'devin-heal-host' },
      model: 'swe-2-1-medium',
      effort: 'high',
    });
    expect(planWithEffort.event.effort).toBe('high');

    const dispatchDeps = {
      ...planDeps,
      teamId: s.team.id,
      machineHub: s.machineHub,
      pushToMachine: (_machineId: string, event: unknown) => {
        pushedEvents.push(event as Record<string, unknown>);
        return true;
      },
    };
    writeTopModels(s.db, s.team.id, [
      { provider: 'devin', modelId: 'adaptive', thinkingLevel: null },
    ]);
    await dispatchOarWorker(dispatchDeps, {
      prompt: 'Dispatch without effort',
      machineId,
    });
    writeTopModels(s.db, s.team.id, [
      { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: 'xhigh' },
    ]);
    await dispatchOarWorker(dispatchDeps, {
      prompt: 'Dispatch with effort',
      machineId,
    });
    expect('effort' in pushedEvents[0]!).toBe(false);
    expect(pushedEvents[1]?.effort).toBe('xhigh');
  });
});
