import { OAR_MANAGED_HARNESSES } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { machine, todo } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes-oar-streams.js';
import {
  buildOarWorkerEventPlan,
  resolveWorkerRouteCandidates,
} from '../src/services/oar-worker-dispatch.js';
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

  test('PUT /api/todos/:id/model stores canonical Devin ACP wire model instead of bare swe-2-1', async () => {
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

    const res = await req(s.app, 'PUT', `/api/todos/${todoId}/model`, {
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
    });
    expect(fromPersisted.event.model).toBe('swe-2-1-medium');

    const fromCallerFabricated = buildOarWorkerEventPlan(planDeps, {
      sessionId: created.id,
      runtime: 'devin',
      runEpoch: 3,
      clientMessageId: 'cm-heal-2',
      prompt: 'Continue again',
      projectId: null,
      model: 'swe-2-1-high',
    });
    expect(fromCallerFabricated.event.model).toBe('swe-2-1-medium');
  });

  test('all 24 OAR harnesses preserve canonical wire models through resolveWorkerRouteCandidates', () => {
    const s = setupServer();
    expect(OAR_MANAGED_HARNESSES.length).toBeGreaterThanOrEqual(24);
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
});
