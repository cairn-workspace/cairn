import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import { createProvider } from '../src/services/providers.js';
import { routingRuleIssues } from '../src/services/routing-rule-issues.js';
import { bootServer, insertMachine, seedRoute } from './helpers.js';

function addProvider(s: ReturnType<typeof bootServer>, providerId: string) {
  createProvider(
    { db: s.db, box: s.secretBox },
    {
      teamId: s.team.id,
      body: {
        providerId,
        label: providerId,
        baseUrl: 'https://relay.example.test/v1',
        api: 'openai-completions',
        apiKey: `${providerId}-key`,
        models: [{ id: 'glm-5.3', name: 'GLM' }],
      },
      createdBy: s.user.id,
    },
  );
}

describe('routingRuleIssues (in-server coordinator)', () => {
  test('reports provider-missing and suggests default coordinator choice', () => {
    const s = bootServer();
    addProvider(s, 'vani');
    seedRoute(s, 'coordinator', { provider: 'gone', modelId: 'glm-5.3' });
    expect(routingRuleIssues(s.db, s.team.id)).toMatchObject([
      {
        use: 'coordinator',
        reason: 'provider-missing',
        provider: 'gone',
        suggested: { provider: 'vani', modelId: 'glm-5.3' },
      },
    ]);
  });

  test('unpins retired machine on coordinator rule without requiring runner runtime', () => {
    const s = bootServer();
    const retiredId = insertMachine(s);
    s.db.update(machineTable).set({ retiredAt: 1 }).where(eq(machineTable.id, retiredId)).run();
    seedRoute(s, 'coordinator', {
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
      machineId: retiredId,
    });
    expect(routingRuleIssues(s.db, s.team.id)).toMatchObject([
      {
        use: 'coordinator',
        reason: 'machine-unusable',
        machineId: retiredId,
        suggested: { provider: 'claude-code', modelId: 'claude-sonnet-5-5', machineId: null },
      },
    ]);
  });
});
