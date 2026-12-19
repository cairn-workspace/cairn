import {
  AGENT_TOOL_PUSH,
  type RoutingRuleRecord,
  type TeamRoutingSettings,
  type WorkPolicyRecord,
} from '@cairn/shared';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { routingRule } from '../src/db/schema.js';
import { createProvider } from '../src/services/providers/providers.js';
import {
  bootServer,
  insertMachine,
  req,
  seedPolicy,
  seedRoute,
  type TestServer,
} from './helpers.js';

describe('routing settings API (D60 PR8)', () => {
  test('GET returns empty rules and policies for a team with none configured', async () => {
    const s = bootServer();
    const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/routing-settings`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as TeamRoutingSettings;
    expect(body).toEqual({
      rules: [],
      policies: [],
      coordinatorDefault: { reason: 'none', provider: null, modelId: null },
      ruleIssues: [],
    });
  });

  test('PATCH creates the Coordinator rule and a later PATCH updates it', async () => {
    const s = bootServer();
    const machineId = insertMachine(s);
    const created = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/routing-rules/coordinator`, {
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
      thinkingLevel: 'high',
      machineId,
    });
    expect(created.status).toBe(200);
    const rule = (await created.json()) as RoutingRuleRecord;
    expect(rule).toMatchObject({
      teamId: s.team.id,
      use: 'coordinator',
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
      thinkingLevel: 'high',
      machineId,
      seededFromAgentId: null,
    });
    const updated = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/routing-rules/coordinator`, {
      modelId: 'claude-opus-5-5',
      machineId: null,
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({
      id: rule.id,
      modelId: 'claude-opus-5-5',
      machineId: null,
      thinkingLevel: 'high',
    });
  });

  test('PATCH refuses a create without provider/modelId and a foreign machine', async () => {
    const s = bootServer();
    const empty = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/routing-rules/coordinator`, {
      thinkingLevel: 'low',
    });
    expect(empty.status).toBe(400);
    const missingMachine = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/routing-rules/coordinator`,
      {
        provider: 'claude-code',
        modelId: 'claude-sonnet-5-5',
        machineId: 'no-such-machine',
      },
    );
    expect(missingMachine.status).toBe(404);
  });

  test('PATCH upserts a work policy and filters unknown tools, the retired merge switch included', async () => {
    const s = bootServer();
    const created = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/work-policies/session`, {
      tools: [AGENT_TOOL_PUSH, 'not-a-tool', '合并分支'],
      secrets: ['OPENAI_API_KEY'],
    });
    expect(created.status).toBe(200);
    const policy = (await created.json()) as WorkPolicyRecord;
    expect(policy).toMatchObject({
      teamId: s.team.id,
      use: 'session',
      tools: [AGENT_TOOL_PUSH],
      secrets: ['OPENAI_API_KEY'],
    });
    const updated = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/work-policies/session`, {
      tools: [AGENT_TOOL_PUSH],
    });
    expect((await updated.json()) as WorkPolicyRecord).toMatchObject({
      id: policy.id,
      tools: [AGENT_TOOL_PUSH],
    });
  });

  test('a stored policy that still lists the retired merge switch loads as stored', async () => {
    const s = bootServer();
    seedPolicy(s, 'session', { tools: ['合并分支', AGENT_TOOL_PUSH] });
    const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/routing-settings`);
    expect(res.status).toBe(200);
    const settings = (await res.json()) as TeamRoutingSettings;
    expect(settings.policies.find((policy) => policy.use === 'session')?.tools).toEqual([
      '合并分支',
      AGENT_TOOL_PUSH,
    ]);
  });

  test('there is no task or review route to set', async () => {
    const s = bootServer();
    for (const use of ['session', 'review']) {
      const res = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/routing-rules/${use}`, {
        provider: 'claude-code',
        modelId: 'claude-sonnet-5-5',
      });
      expect(res.status).toBe(400);
    }
    expect(s.db.select().from(routingRule).all()).toEqual([]);
  });

  test('foreign team returns 404', async () => {
    const s = bootServer();
    expect((await req(s.app, 'GET', '/api/teams/other/routing-settings')).status).toBe(404);
    expect(
      (
        await req(s.app, 'PATCH', '/api/teams/other/routing-rules/coordinator', {
          provider: 'x',
          modelId: 'y',
        })
      ).status,
    ).toBe(404);
  });
});

function addProvider(
  s: TestServer,
  providerId: string,
  opts: {
    baseUrl?: string;
    api?: 'openai-completions' | 'anthropic-messages';
    key?: boolean;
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
        baseUrl: opts.baseUrl ?? `https://${providerId}.example.com/v1`,
        api: opts.api ?? 'openai-completions',
        ...(opts.key === false ? {} : { apiKey: `${providerId}-key` }),
        models: (opts.models ?? ['glm-5.3']).map((id) => ({ id, name: id })),
      },
      createdBy: s.user.id,
    },
  );
}

async function settings(s: TestServer): Promise<TeamRoutingSettings> {
  return (await (
    await req(s.app, 'GET', `/api/teams/${s.team.id}/routing-settings`)
  ).json()) as TeamRoutingSettings;
}

function ruleRow(s: TestServer, use: 'coordinator') {
  return s.db.select().from(routingRule).where(eq(routingRule.use, use)).get();
}

function _readAtEpoch(s: TestServer) {
  s.db.update(routingRule).set({ updatedAt: 1 }).run();
}

describe('routing rule issues and the one-click fix', () => {
  test('coordinator in-server: the issue comes from the route verdict and the fix is the Coordinator default', async () => {
    const s = bootServer();
    addProvider(s, 'vani');
    seedRoute(s, 'coordinator', { provider: 'gone', modelId: 'glm-5.3' });
    const before = ruleRow(s, 'coordinator')!;
    expect((await settings(s)).ruleIssues).toEqual([
      {
        use: 'coordinator',
        reason: 'provider-missing',
        provider: 'gone',
        suggested: { provider: 'vani', modelId: 'glm-5.3', expectedUpdatedAt: before.updatedAt },
      },
    ]);
  });

  test('coordinator in-server on Claude Code: runs in-server across managed harnesses without Runner runtime-disabled', async () => {
    const s = bootServer();
    const machineId = insertMachine(s);
    seedRoute(s, 'coordinator', {
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
      machineId,
    });
    expect((await settings(s)).ruleIssues).toEqual([]);
  });

  test('a retired citation route is hidden and cannot be edited, while its stored data survives', async () => {
    const s = bootServer();
    insertMachine(s);
    addProvider(s, 'relay-186');
    s.db.run(sql`INSERT INTO routing_rule
      (id, teamId, use, provider, modelId, createdAt, updatedAt)
      VALUES ('retired-citation', ${s.team.id}, 'citation_check', 'missing-retired-provider', 'glm-5.3', 1, 1)`);
    const before = s.db.select().from(routingRule).all();
    const result = await settings(s);
    expect(result.rules).toEqual([]);
    expect(result.ruleIssues).toEqual([]);
    const edit = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/routing-rules/citation_check`, {
      modelId: 'another-model',
    });
    expect(edit.status).toBe(400);
    expect(s.db.select().from(routingRule).all()).toEqual(before);
  });

  test('a legacy compaction slot is hidden and cannot be edited, while its stored row survives', async () => {
    const s = bootServer();
    insertMachine(s);
    addProvider(s, 'relay-186');
    s.db.run(sql`INSERT INTO routing_rule
      (id, teamId, use, provider, modelId, createdAt, updatedAt)
      VALUES ('legacy-compaction', ${s.team.id}, 'compaction', 'relay-186', 'glm-5.3', 1, 1)`);
    const before = s.db.select().from(routingRule).all();
    const result = await settings(s);
    expect(result.rules).toEqual([]);
    expect(result.ruleIssues).toEqual([]);
    const edit = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/routing-rules/compaction`, {
      modelId: 'another-model',
    });
    expect(edit.status).toBe(400);
    expect(s.db.select().from(routingRule).all()).toEqual(before);
  });
});
