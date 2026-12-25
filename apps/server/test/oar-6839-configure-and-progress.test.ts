import { OarWorkerControl } from '@cairn/oar-runtime';
import {
  conversationModelSchema,
  machineCapabilitiesSchema,
  machineOarWorkerControlActionSchema,
  oarRuntimeInventoryEntrySchema,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { provider, session as sessionTable } from '../src/db/schema.js';
import { resolvePendingWorkerControl } from '../src/routes/oar-streams/shared.js';
import { bootServer, insertMachine } from './helpers.js';

describe('Issue #6839: Session.configure and InstallProgress contracts', () => {
  test('shared schemas accept applied, progress on runtimes[], and configure action', () => {
    const parsedModel = conversationModelSchema.parse({
      choice: null,
      next: null,
      projectDefault: null,
      fromNextTurn: false,
      out: null,
      applied: 'now',
    });
    expect(parsedModel.applied).toBe('now');

    const parsedRuntime = oarRuntimeInventoryEntrySchema.parse({
      runtime: 'codex',
      installState: 'not_found',
      installable: true,
      authState: 'unknown',
      probedAt: 1_700_000_000_000,
      progress: {
        stageIndex: 1,
        totalStages: 3,
        step: 'download',
        phase: 'progress',
        completed: 50,
        total: 100,
        unit: 'percent',
        message: 'Downloading package',
      },
    });
    expect(parsedRuntime.progress?.step).toBe('download');

    const caps = machineCapabilitiesSchema.parse({
      mcpServers: [],
      skills: [],
      runtimes: [parsedRuntime],
    });
    expect(caps.runtimes?.[0]?.progress?.completed).toBe(50);

    const action = machineOarWorkerControlActionSchema.parse({
      action: 'configure',
      model: 'gpt-5',
      effort: 'high',
    });
    expect(action).toEqual({ action: 'configure', model: 'gpt-5', effort: 'high' });
  });

  test('OarWorkerControl.configure delegates to session.configure', async () => {
    const calls: Array<{ model?: string; effort?: string | null }> = [];
    const ctrl = new OarWorkerControl();
    ctrl.attach({
      id: 'rt-1',
      rawEvents: () => () => undefined,
      prompt: async () => ({ kind: 'accepted' }),
      deliver: async () => ({ landed: 'prompted', inputId: 'in-1', result: { kind: 'accepted' } }),
      configure: async (cfg) => {
        calls.push(cfg);
        return { kind: 'accepted' };
      },
      abort: async () => ({ kind: 'accepted' }),
      dispose: async () => undefined,
    });
    const res = await ctrl.configure({ model: 'gpt-5', effort: 'medium' });
    expect(res.kind).toBe('accepted');
    expect(calls).toEqual([{ model: 'gpt-5', effort: 'medium' }]);
  });

  test('PUT /api/oar/sessions/:id/model returns applied: now on live configure accept, next_turn on reject', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'live-cfg-machine' });
    let nextOk = true;
    const received: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      const rec = event as unknown as Record<string, unknown>;
      received.push(rec);
      if (rec.type === 'oar.worker.control' && typeof rec.requestId === 'string') {
        queueMicrotask(() => {
          resolvePendingWorkerControl({
            requestId: rec.requestId as string,
            runEpoch: 1,
            ok: nextOk,
            ...(nextOk ? { result: { kind: 'accepted' } } : { error: 'unsupported' }),
          });
        });
      }
    });
    s.db
      .insert(provider)
      .values({
        id: 'prov-alpha',
        teamId: s.team.id,
        kind: 'custom',
        providerId: 'alpha',
        label: 'alpha',
        baseUrl: 'https://alpha.example.com/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: {},
        models: [
          { id: 'alpha-1', name: 'Alpha 1' },
          { id: 'alpha-2', name: 'Alpha 2' },
        ],
        createdBy: s.user.id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();

    const sessionId = 'sess-6839-live';
    const now = Date.now();
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'pi',
        runtimeSessionId: 'rt-6839',
        machineId,
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const resNow = await s.app.request(`/api/oar/sessions/${sessionId}/model`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: { provider: 'alpha', modelId: 'alpha-2', thinkingLevel: 'high' },
      }),
    });
    expect(resNow.status).toBe(200);
    const bodyNow = (await resNow.json()) as { applied?: string; fromNextTurn: boolean };
    expect(bodyNow.applied).toBe('now');
    expect(bodyNow.fromNextTurn).toBe(false);
    expect(received.some((e) => e.type === 'oar.worker.control')).toBe(true);

    nextOk = false;
    const resNext = await s.app.request(`/api/oar/sessions/${sessionId}/model`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: { provider: 'alpha', modelId: 'alpha-1', thinkingLevel: null },
      }),
    });
    expect(resNext.status).toBe(200);
    const bodyNext = (await resNext.json()) as { applied?: string };
    expect(bodyNext.applied).toBe('next_turn');
  });
});
