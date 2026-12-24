import { type ModelSourcesEnvelope, modelSourcesEnvelopeSchema } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { oarStreamStoreOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { buildOarWorkerEventPlan } from '../src/services/oar/worker-dispatch-event-plan.js';
import { getModelSources } from '../src/services/providers/providers.js';
import { bootServer, issueApiKey, req } from './helpers.js';

describe('Codex fast mode server catalog and session persistence', () => {
  test('GET /api/teams/:id/model-sources marks supportsFastMode on Codex and OpenAI fast-mode models only', async () => {
    const s = bootServer();
    try {
      const apiKey = await issueApiKey(s);
      const enrollRes = await s.app.request('/api/machine/enroll', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          teamId: s.team.id,
          name: 'codex-host',
          cliVersion: '0.1.0',
        }),
      });
      expect(enrollRes.status).toBe(200);
      const { token } = (await enrollRes.json()) as { token: string };

      const presenceRes = await s.app.request('/api/machine/presence', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          cliVersion: '0.1.0',
          capabilities: {
            mcpServers: [],
            skills: [],
            runtimes: [
              {
                runtime: 'codex',
                installState: 'available',
                installable: false,
                authState: 'logged_in',
                probedAt: Date.now(),
                models: [
                  { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', supportsFastMode: true },
                  { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
                  { id: 'gpt-5.4-codex', name: 'GPT-5.4 Codex' },
                  { id: 'gpt-5.2', name: 'GPT-5.2' },
                ],
              },
            ],
          },
        }),
      });
      expect(presenceRes.status).toBe(200);

      const providerRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, {
        providerId: 'openai-codex',
        label: 'ChatGPT',
        baseUrl: 'https://chatgpt.com/backend-api',
        api: 'openai-responses',
        models: [
          { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
          { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' },
          { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' },
        ],
      });
      expect(providerRes.status).toBe(201);

      const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/model-sources`);
      expect(res.status).toBe(200);
      const envelope = (await res.json()) as ModelSourcesEnvelope;
      expect(modelSourcesEnvelopeSchema.safeParse(envelope).success).toBe(true);

      const codexSrc = envelope.sources.find((src) => src.runtime === 'codex');
      expect(codexSrc).toBeDefined();
      expect(codexSrc?.models.find((m) => m.id === 'gpt-6.3-astra')?.supportsFastMode).toBe(true);
      expect(codexSrc?.models.find((m) => m.id === 'gpt-6.1-sol')?.supportsFastMode).toBe(true);
      expect(codexSrc?.models.find((m) => m.id === 'gpt-5.4-codex')?.supportsFastMode).toBe(true);
      expect(codexSrc?.models.find((m) => m.id === 'gpt-5.2')?.supportsFastMode).toBeUndefined();

      const piCodexSrc = envelope.sources.find(
        (src) => src.runtime === 'pi' && src.provider === 'openai-codex',
      );
      expect(piCodexSrc?.models.find((m) => m.id === 'gpt-6.2-sol')?.supportsFastMode).toBe(true);
      expect(piCodexSrc?.models.find((m) => m.id === 'gpt-5.6-sol')?.supportsFastMode).toBe(true);
      expect(
        piCodexSrc?.models.find((m) => m.id === 'gpt-5.4-mini')?.supportsFastMode,
      ).toBeUndefined();

      const svcEnv = getModelSources({ db: s.db, box: s.secretBox }, s.team.id);
      expect(
        svcEnv.sources
          .find((src) => src.runtime === 'codex')
          ?.models.find((m) => m.id === 'gpt-6.1-sol')?.supportsFastMode,
      ).toBe(true);
    } finally {
      s.dispose();
    }
  });

  test('forwards serviceTier on oar.worker events, persists metadata, and exposes it on session GET', async () => {
    const s = bootServer();
    try {
      const store = oarStreamStoreOf(s.ctx);
      const created = await store.createSession({
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
      });
      const plan = buildOarWorkerEventPlan(
        {
          db: s.db,
          store,
          secretBox: s.secretBox,
          dataDir: s.dataDir,
        },
        {
          sessionId: created.id,
          runtime: 'codex',
          runEpoch: created.runEpoch,
          clientMessageId: 'msg-fast-1',
          prompt: 'Implement fast mode',
          projectId: null,
          runner: null,
          model: 'gpt-6.1-sol',
          serviceTier: 'fast',
        },
      );
      plan.recordMetadata();
      expect(plan.event.serviceTier).toBe('fast');
      expect(store.readSessionMetadata(created.id)).toMatchObject({
        model: 'gpt-6.1-sol',
        serviceTier: 'fast',
        fastMode: true,
      });

      const getRes = await req(s.app, 'GET', `/api/oar/sessions/${created.id}`);
      expect(getRes.status).toBe(200);
      const payload = (await getRes.json()) as {
        session: { serviceTier?: string; fastMode?: boolean };
      };
      expect(payload.session.serviceTier).toBe('fast');
      expect(payload.session.fastMode).toBe(true);
    } finally {
      s.dispose();
    }
  });

  test('POST /api/oar/worker-sessions accepts serviceTier: fast and persists it', async () => {
    const s = bootServer();
    try {
      const res = await req(s.app, 'POST', '/api/oar/worker-sessions', {
        runtime: 'codex',
        prompt: 'Run fast worker',
        serviceTier: 'fast',
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        workerSessionId: string;
        session: { serviceTier?: string; fastMode?: boolean };
      };
      expect(oarStreamStoreOf(s.ctx).readSessionMetadata(body.workerSessionId)).toMatchObject({
        serviceTier: 'fast',
        fastMode: true,
      });
      expect(body.session.serviceTier).toBe('fast');
      expect(body.session.fastMode).toBe(true);
    } finally {
      s.dispose();
    }
  });
});
