import { newChiefThreadId } from '@cairn/shared';
import { describe, expect, onTestFinished, test } from 'vitest';
import { chiefThread, provider } from '../src/db/schema.js';
import { newUuidv7 } from '../src/lib/ids.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { bootServer, req } from './helpers.js';

describe('bootstrap Coordinator thread', () => {
  test('carries the global Coordinator thread exactly as GET chief?threadId returns it, model included', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const now = Date.now();
    s.db
      .insert(provider)
      .values({
        id: 'prov-relay',
        teamId: s.team.id,
        kind: 'custom',
        providerId: 'relay',
        label: 'Relay',
        baseUrl: 'https://relay.example.test/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: {},
        models: [{ id: 'gpt-custom', name: 'GPT Custom' }],
        createdBy: s.user.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const chiefRow = ensureChief(s.svc, s.team.id);
    const threadId = newChiefThreadId(newUuidv7());
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Coordinator',
        createdAt: now,
        updatedAt: now,
        sessionId: 'sess-1',
        sessionOpenedAt: now,
        activeRun: null,
      })
      .run();
    const put = await req(s.app, 'PUT', `/api/teams/${s.team.id}/chief/threads/${threadId}/model`, {
      model: { provider: 'relay', modelId: 'gpt-custom', thinkingLevel: null },
    });
    expect(put.status).toBe(200);

    const boot = (await (await s.app.request(`/api/bootstrap?teamId=${s.team.id}`)).json()) as {
      coordinatorChief: { threadId: string; chief: { conversationModel: unknown } } | null;
    };
    const thread = await (
      await s.app.request(`/api/teams/${s.team.id}/chief?threadId=${threadId}`)
    ).json();

    expect(boot.coordinatorChief?.threadId).toBe(threadId);
    expect(boot.coordinatorChief?.chief.conversationModel).toMatchObject({
      choice: { provider: 'relay', modelId: 'gpt-custom' },
    });
    expect(boot.coordinatorChief?.chief).toEqual(thread);
  });
});
