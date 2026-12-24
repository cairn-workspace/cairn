import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine as machineTable, team as teamTable } from '../src/db/schema.js';
import { createProvider } from '../src/services/providers/providers.js';
import { routingRuleIssues } from '../src/services/providers/routing-rule-issues.js';
import { bootServer, insertMachine, seedRoute } from './helpers.js';

function addProvider(
  s: ReturnType<typeof bootServer>,
  providerId: string,
  opts: {
    baseUrl?: string;
    api?: 'openai-completions' | 'anthropic-messages';
    apiKey?: string | null;
    models?: string[];
  } = {},
) {
  createProvider(
    { db: s.db, box: s.secretBox },
    {
      teamId: s.team.id,
      body: {
        providerId,
        label: providerId,
        baseUrl: opts.baseUrl ?? 'https://relay.example.test/v1',
        api: opts.api ?? 'openai-completions',
        ...(opts.apiKey === null ? {} : { apiKey: opts.apiKey ?? `${providerId}-key` }),
        models: (opts.models ?? ['glm-5.3']).map((id) => ({ id, name: id })),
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
      requiredCapabilities: { os: 'macos' },
    });
    const [coordIssue] = routingRuleIssues(s.db, s.team.id);
    expect(coordIssue).toMatchObject({
      use: 'coordinator',
      reason: 'machine-unusable',
      machineId: retiredId,
      suggested: { provider: 'claude-code', modelId: 'claude-sonnet-5-5', machineId: null },
    });
    expect(coordIssue?.suggested).not.toHaveProperty('requiredCapabilities');
  });

  test('flags offline pinned machine on coordinator only when default machine is live online and registered', () => {
    const s = bootServer();
    addProvider(s, 'vani');
    const pinnedId = insertMachine(s, { name: 'pinned' });
    const fallbackId = insertMachine(s, { name: 'fallback' });
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, pinnedId)).run();
    seedRoute(s, 'coordinator', {
      provider: 'vani',
      modelId: 'glm-5.3',
      machineId: pinnedId,
    });

    expect(routingRuleIssues(s.db, s.team.id)).toEqual([]);

    s.db
      .update(teamTable)
      .set({ defaultMachineId: pinnedId })
      .where(eq(teamTable.id, s.team.id))
      .run();
    expect(routingRuleIssues(s.db, s.team.id)).toEqual([]);

    s.db
      .update(teamTable)
      .set({ defaultMachineId: fallbackId })
      .where(eq(teamTable.id, s.team.id))
      .run();
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, fallbackId)).run();
    expect(routingRuleIssues(s.db, s.team.id)).toEqual([]);

    s.db
      .update(teamTable)
      .set({ defaultMachineId: 'missing-machine-id' })
      .where(eq(teamTable.id, s.team.id))
      .run();
    expect(routingRuleIssues(s.db, s.team.id)).toEqual([]);

    const freshFallbackId = insertMachine(s, { name: 'fresh-fallback' });
    s.db
      .update(teamTable)
      .set({ defaultMachineId: freshFallbackId })
      .where(eq(teamTable.id, s.team.id))
      .run();
    expect(routingRuleIssues(s.db, s.team.id)).toMatchObject([
      {
        use: 'coordinator',
        reason: 'machine-unusable',
        machineId: pinnedId,
        suggested: { provider: 'vani', modelId: 'glm-5.3', machineId: null },
      },
    ]);
  });
});
