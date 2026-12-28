import { describe, expect, test } from 'vitest';
import { provider } from '../src/db/schema.js';
import { getModelRouting } from '../src/services/providers/model-routing.js';
import { builtinModelIds } from '../src/services/providers/provider-catalog.js';
import { listProviders } from '../src/services/providers/provider-harness-sources.js';
import { testProviderConnection } from '../src/services/providers/provider-test.js';
import {
  getModelSources,
  getProvidersEnvelope,
  taskRunnableSources,
} from '../src/services/providers/providers.js';
import { defaultCoordinatorChoice } from '../src/services/providers/routing-rules.js';
import { bootServer, req } from './helpers.js';

function insertLegacyOpencodeGo(
  s: ReturnType<typeof bootServer>,
  models: { id: string; name: string }[],
) {
  const now = Date.now();
  s.db
    .insert(provider)
    .values({
      id: 'prov-opencode-go',
      teamId: s.team.id,
      kind: 'custom',
      providerId: 'opencode-go',
      label: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      api: 'openai-completions',
      authHeader: false,
      compat: { supportsDeveloperRole: false },
      models,
      apiKeyCipher: s.secretBox.seal('sk-opencode-go-legacy'),
      createdBy: s.user.id,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

describe('deprecated preset model filtering for saved DB provider rows', () => {
  test('filters beam-free from saved opencode-go DB row while keeping valid models', async () => {
    const s = bootServer();
    insertLegacyOpencodeGo(s, [
      { id: 'beam-free', name: 'Beam Free' },
      { id: 'glm-5', name: 'GLM-5' },
    ]);
    const deps = { db: s.db, box: s.secretBox };

    const sources = getModelSources(deps, s.team.id);
    const goSource = sources.sources.find(
      (src) => src.runtime === 'pi' && src.provider === 'opencode-go',
    );
    expect(goSource?.models.map((m) => m.id)).toEqual(['glm-5']);

    const providers = listProviders(deps, s.team.id);
    expect(providers[0]?.models.map((m) => m.id)).toEqual(['glm-5']);

    const envelope = getProvidersEnvelope(deps, s.team.id);
    expect(envelope.providers[0]?.models.map((m) => m.id)).toEqual(['glm-5']);

    const candidates = taskRunnableSources(deps, s.team.id).flatMap((src) => src.models);
    expect(candidates.map((c) => c.id)).toEqual(['glm-5']);

    const choice = defaultCoordinatorChoice(s.db, s.team.id);
    expect(choice).toMatchObject({ provider: 'opencode-go', modelId: 'glm-5' });

    const routing = getModelRouting(s.db, s.team.id);
    expect(routing.connections[0]?.models).toEqual(['glm-5']);

    const teamModelsRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/models`);
    expect(teamModelsRes.status).toBe(200);
    const teamModels = (await teamModelsRes.json()) as { id: string }[];
    expect(teamModels.map((m) => m.id)).toEqual(['glm-5']);

    let probedModel: unknown;
    await testProviderConnection(
      {
        ...deps,
        fetch: async (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { model?: unknown };
          probedModel = parsed.model;
          return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
      { teamId: s.team.id, id: 'prov-opencode-go' },
    );
    expect(probedModel).toBe('glm-5');

    s.dispose();
  });

  test('falls back to builtinModelIds (excluding beam-free) when saved row only held beam-free', () => {
    const s = bootServer();
    insertLegacyOpencodeGo(s, [{ id: 'beam-free', name: 'Beam Free' }]);
    const deps = { db: s.db, box: s.secretBox };

    const sources = getModelSources(deps, s.team.id);
    const goSource = sources.sources.find(
      (src) => src.runtime === 'pi' && src.provider === 'opencode-go',
    );
    expect(goSource?.models.map((m) => m.id)).toEqual([...builtinModelIds('opencode-go')]);
    expect(goSource?.models.map((m) => m.id)).not.toContain('beam-free');
    s.dispose();
  });
});
