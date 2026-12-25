import type { ConversationModel, ModelSourcesEnvelope, TeamRoutingSettings } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { session } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { oarStreamStoreOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { bootServer, issueApiKey, req } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

async function seedCodexMachineWithDetails(s: ReturnType<typeof bootServer>) {
  const apiKey = await issueApiKey(s);
  const enrollRes = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ teamId: s.team.id, name: 'codex-host', cliVersion: '0.1.0' }),
  });
  expect(enrollRes.status).toBe(200);
  const { token, machineId } = (await enrollRes.json()) as { token: string; machineId: string };

  const presenceRes = await s.app.request('/api/machine/presence', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      cliVersion: '0.1.0',
      capabilities: {
        mcpServers: [],
        skills: [],
        accounts: {
          codex: {
            activeAccountId: 'acct-codex-1',
            accounts: [{ id: 'acct-codex-1', label: 'Codex', state: 'signed-in', paused: false }],
          },
        },
        runtimes: [
          {
            runtime: 'codex',
            installState: 'available',
            version: '0.166.0',
            installable: false,
            authState: 'logged_in',
            probedAt: Date.now(),
            models: [
              {
                id: 'gpt-6.1-sol',
                name: 'GPT-6.1 Sol',
                thinkingLevels: ['low', 'high'],
                thinkingDetails: [
                  { id: 'low', label: 'Low', description: 'Quick response' },
                  { id: 'high', label: 'High', description: 'Deep reasoning' },
                ],
                supportsFastMode: true,
                serviceTierDetails: [
                  { id: 'fast', label: 'Fast', description: 'Lower latency' },
                  { id: 'flex', label: 'Flex', description: 'Lower cost' },
                ],
              },
            ],
          },
        ],
      },
    }),
  });
  expect(presenceRes.status).toBe(200);
  return { machineId };
}

describe('serviceTier & model option details server contracts (#6836)', () => {
  test('GET /api/teams/:id/model-sources forwards serviceTierDetails and thinkingDetails', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    await seedCodexMachineWithDetails(s);

    const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/model-sources`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ModelSourcesEnvelope;
    const codexSrc = body.sources.find((src) => src.provider === 'codex');
    const model = codexSrc?.models.find((m) => m.id === 'gpt-6.1-sol');
    expect(model?.serviceTierDetails).toEqual([
      { id: 'fast', label: 'Fast', description: 'Lower latency' },
      { id: 'flex', label: 'Flex', description: 'Lower cost' },
    ]);
    expect(model?.thinkingDetails).toEqual([
      { id: 'low', label: 'Low', description: 'Quick response' },
      { id: 'high', label: 'High', description: 'Deep reasoning' },
    ]);
  });

  test('PATCH /api/teams/:id/routing-rules/coordinator persists and clears serviceTier', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    await seedCodexMachineWithDetails(s);

    const patchRes = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/routing-rules/coordinator`,
      {
        provider: 'codex',
        modelId: 'gpt-6.1-sol',
        thinkingLevel: 'high',
        serviceTier: 'fast',
      },
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { serviceTier?: string | null };
    expect(patched.serviceTier).toBe('fast');

    const settingsRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/routing-settings`);
    expect(settingsRes.status).toBe(200);
    const settings = (await settingsRes.json()) as TeamRoutingSettings;
    const rule = settings.rules.find((r) => r.use === 'coordinator');
    expect(rule?.serviceTier).toBe('fast');

    const clearRes = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/routing-rules/coordinator`,
      {
        serviceTier: null,
      },
    );
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()) as { serviceTier?: string | null };
    expect(cleared.serviceTier).toBeNull();
  });

  test('PUT /api/teams/:id/chief/threads/:tid/model and PUT /api/oar/sessions/:id/model persist serviceTier', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { machineId } = await seedCodexMachineWithDetails(s);

    const chief = ensureChief({ db: s.db, user: s.user, hub: s.hub }, s.team.id);
    const thread = coordinatorThreadRow({ db: s.db, user: s.user, hub: s.hub }, chief);

    const threadPut = await req(
      s.app,
      'PUT',
      `/api/teams/${s.team.id}/chief/threads/${thread.id}/model`,
      {
        model: {
          provider: 'codex',
          modelId: 'gpt-6.1-sol',
          thinkingLevel: 'high',
          serviceTier: 'fast',
        },
      },
    );
    expect(threadPut.status).toBe(200);
    const threadModel = (await threadPut.json()) as ConversationModel;
    expect(threadModel.choice?.serviceTier).toBe('fast');

    const sessionId = newRecordId();
    const now = nowMs();
    s.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        machineId,
        status: 'warm_idle',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const sessPut = await req(s.app, 'PUT', `/api/oar/sessions/${sessionId}/model`, {
      model: {
        provider: 'codex',
        modelId: 'gpt-6.1-sol',
        thinkingLevel: 'low',
        serviceTier: 'fast',
      },
    });
    expect(sessPut.status).toBe(200);
    const sessModel = (await sessPut.json()) as ConversationModel;
    expect(sessModel.choice?.serviceTier).toBe('fast');
    expect(
      oarStreamStoreOf({ db: s.db, homeDir: s.homeDir }).readSessionMetadata(sessionId)
        ?.serviceTier,
    ).toBe('fast');

    const sessClear = await req(s.app, 'PUT', `/api/oar/sessions/${sessionId}/model`, {
      model: {
        provider: 'codex',
        modelId: 'gpt-6.1-sol',
        thinkingLevel: 'low',
        serviceTier: null,
      },
    });
    expect(sessClear.status).toBe(200);
    const clearedModel = (await sessClear.json()) as ConversationModel;
    expect(clearedModel.choice?.serviceTier).toBeNull();
    expect(
      oarStreamStoreOf({ db: s.db, homeDir: s.homeDir }).readSessionMetadata(sessionId)
        ?.serviceTier,
    ).toBeUndefined();
  });
});
