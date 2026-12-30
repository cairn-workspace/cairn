import type { ClaudeCodeReport } from '@cairn/shared';
import { AGENT_TOOL_DEFAULTS } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  chief as chiefTable,
  machine as machineTable,
  provider as providerTable,
  routingRule,
  team as teamTable,
  todo as todoTable,
  workPolicy,
} from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import { coordinatorRoute } from '../src/services/coordinator/coordinator-route.js';
import { builtinModelIds } from '../src/services/providers/provider-catalog.js';
import { createProvider } from '../src/services/providers/providers.js';
import { anthropicCoordinatorChoice } from '../src/services/providers/routing-defaults.js';
import { seedDefaultRouting } from '../src/services/providers/routing-migration.js';
import {
  coordinatorMemoryOwner,
  coordinatorProfile,
  listRoutingSettings,
  routeProfile,
  upsertRoutingRule,
  workPolicyFor,
} from '../src/services/providers/routing-rules.js';
import {
  bootServer,
  insertClaudeSubscription,
  insertMachine,
  issueApiKey,
  postProject,
  req,
  seedPolicy,
  seedRoute,
  type TestServer,
} from './helpers.js';

const servers: TestServer[] = [];
afterAll(() => {
  for (const s of servers) s.dispose();
});

interface World {
  s: TestServer;
  machineId: string;
  projectId: string;
}

async function setupWorld(): Promise<World> {
  const s = bootServer({ claimHoldMs: 50 });
  servers.push(s);
  const key = await issueApiKey(s);
  const res = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(
      readyMachine({ teamId: s.team.id, name: 'route-mbp', cliVersion: '0.1.0' }),
    ),
  });
  expect(res.status).toBe(200);
  const machineId = s.db
    .select({ id: machineTable.id })
    .from(machineTable)
    .where(eq(machineTable.teamId, s.team.id))
    .get()!.id;
  const projectId = await postProject(s.app, 'route-proj');
  return { s, machineId, projectId };
}

function _seedTodo(w: World): typeof todoTable.$inferSelect {
  const id = newRecordId();
  w.s.db
    .insert(todoTable)
    .values({
      id,
      teamId: w.s.team.id,
      projectId: w.projectId,
      title: 'route probe',
      spec: 'probe body',
      phase: 'building',
      phaseAt: 1,
      seqNum: 1,
    })
    .run();
  return w.s.db.select().from(todoTable).where(eq(todoTable.id, id)).get()!;
}

function insertOtherTeam(s: TestServer): string {
  const otherTeam = newRecordId();
  s.db
    .insert(teamTable)
    .values({ ...s.db.select().from(teamTable).get()!, id: otherTeam, name: 'other-team' })
    .run();
  return otherTeam;
}

describe('a routing rule names a machine', () => {
  test('deleting the rule machine clears the rule machine instead of failing on the foreign key', async () => {
    const w = await setupWorld();
    const spare = newRecordId();
    w.s.db
      .insert(machineTable)
      .values(
        readyMachine({
          id: spare,
          teamId: w.s.team.id,
          name: 'route-spare',
          tokenHash: 'y'.repeat(64),
          createdAt: 1,
        }) as typeof machineTable.$inferInsert,
      )
      .run();
    seedRoute(w.s, 'coordinator', { provider: 'p', modelId: 'm', machineId: spare });
    const res = await req(w.s.app, 'DELETE', `/api/machines/${spare}`);
    expect(res.status).toBe(204);
    expect(w.s.db.select().from(routingRule).get()?.machineId).toBeNull();
  });
});

describe('project task model: the session override is gone', () => {
  test('the API refuses a session override', async () => {
    const w = await setupWorld();
    const refused = await req(w.s.app, 'PATCH', `/api/projects/${w.projectId}`, {
      modelOverrides: {
        session: { provider: 'project-provider', modelId: 'project-model', thinkingLevel: 'low' },
      },
    });
    expect(refused.status).toBe(400);
  });
});

describe('D71 the coordinator rule carries its hard constraints', () => {
  test('the coordinator rule constraints stay on the coordinator profile', async () => {
    const w = await setupWorld();
    seedRoute(w.s, 'coordinator', {
      provider: 'p',
      modelId: 'm',
      requiredCapabilities: { os: 'linux' },
    });
    expect(coordinatorProfile(w.s.db, w.s.team.id)?.requiredCapabilities).toEqual({
      os: 'linux',
    });
  });
});

describe('D71 thread override set at dispatch', () => {
  test('PATCH stores the override on the todo', async () => {
    const w = await setupWorld();
    const todoRes = await req(w.s.app, 'POST', `/api/projects/${w.projectId}/todos`, {
      title: 'patch override',
      spec: 'probe',
    });
    const todoId = ((await todoRes.json()) as { id: string }).id;
    const patched = await req(w.s.app, 'PATCH', `/api/todos/${todoId}`, {
      routeOverride: {
        machineId: w.machineId,
        requiredCapabilities: { os: 'linux', mcpServers: ['figma'] },
      },
    });
    expect(patched.status).toBe(200);
    const body = (await patched.json()) as { routeOverride: unknown };
    expect(body.routeOverride).toEqual({
      machineId: w.machineId,
      requiredCapabilities: { os: 'linux', mcpServers: ['figma'] },
    });
    const todoRow = w.s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()!;
    expect(todoRow.routeOverride).toEqual({
      machineId: w.machineId,
      requiredCapabilities: { os: 'linux', mcpServers: ['figma'] },
    });
  });

  test('PATCH refuses a machine outside the team', async () => {
    const w = await setupWorld();
    const todoRes = await req(w.s.app, 'POST', `/api/projects/${w.projectId}/todos`, {
      title: 'bad machine',
      spec: 'probe',
    });
    const todoId = ((await todoRes.json()) as { id: string }).id;
    const res = await req(w.s.app, 'PATCH', `/api/todos/${todoId}`, {
      routeOverride: { machineId: newRecordId() },
    });
    expect(res.status).toBe(404);
  });

  test('PATCH null clears the override', async () => {
    const w = await setupWorld();
    const todoRes = await req(w.s.app, 'POST', `/api/projects/${w.projectId}/todos`, {
      title: 'clear override',
      spec: 'probe',
    });
    const todoId = ((await todoRes.json()) as { id: string }).id;
    w.s.db
      .update(todoTable)
      .set({ routeOverride: { machineId: w.machineId } })
      .where(eq(todoTable.id, todoId))
      .run();
    const res = await req(w.s.app, 'PATCH', `/api/todos/${todoId}`, { routeOverride: null });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { routeOverride?: unknown }).routeOverride).toBeUndefined();
    expect(
      w.s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()!.routeOverride,
    ).toBeNull();
  });
});

describe('work_policy: tools, skills and secrets live on the policy', () => {
  test('the policy values are the task permissions', async () => {
    const w = await setupWorld();
    seedPolicy(w.s, 'session', {
      tools: ['policy-tool'],
      skillsAllowlist: ['policy-skill'],
      defaultSkill: 'policy-skill',
      secrets: ['POLICY_SECRET'],
    });
    expect(workPolicyFor(w.s.db, w.s.team.id, 'session')).toMatchObject({
      tools: ['policy-tool'],
      skillsAllowlist: ['policy-skill'],
      defaultSkill: 'policy-skill',
      secrets: ['POLICY_SECRET'],
    });
  });

  test('another team policy is never applied', async () => {
    const w = await setupWorld();
    const otherTeam = insertOtherTeam(w.s);
    w.s.db
      .insert(workPolicy)
      .values({
        id: newRecordId(),
        teamId: otherTeam,
        use: 'session',
        tools: [],
        mcpServers: [],
        secrets: ['OTHER_SECRET'],
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    expect(workPolicyFor(w.s.db, w.s.team.id, 'session').secrets).toEqual([]);
  });

  test('a task with no stored policy gets the default policy a new team is seeded with', async () => {
    const w = await setupWorld();
    const permissions = () => {
      const policy = workPolicyFor(w.s.db, w.s.team.id, 'session');
      return {
        tools: policy.tools,
        secrets: policy.secrets,
        defaultSkill: policy.defaultSkill,
        skillsAllowlist: policy.skillsAllowlist,
      };
    };
    const unseeded = permissions();
    expect(unseeded).toEqual({
      tools: [...AGENT_TOOL_DEFAULTS],
      secrets: [],
      defaultSkill: null,
      skillsAllowlist: null,
    });
    seedDefaultRouting(w.s.db);
    expect(permissions()).toEqual(unseeded);
  });

  test('the review policy is separate from the task policy', async () => {
    const w = await setupWorld();
    seedPolicy(w.s, 'session', { tools: ['session-tool'], secrets: ['SESSION_SECRET'] });
    seedPolicy(w.s, 'review', { tools: ['read-only-tool'] });
    expect(workPolicyFor(w.s.db, w.s.team.id, 'review')).toMatchObject({
      tools: ['read-only-tool'],
      secrets: [],
    });
  });

  test('the coordinator profile takes no session policy permissions', async () => {
    const w = await setupWorld();
    seedRoute(w.s, 'coordinator', { provider: 'p', modelId: 'm' });
    seedPolicy(w.s, 'session', { tools: ['session-tool'], secrets: ['SESSION_SECRET'] });
    expect(coordinatorProfile(w.s.db, w.s.team.id)).toMatchObject({
      tools: [],
      secrets: [],
    });
  });
});

describe('rules store provider ids', () => {
  function bare(): TestServer {
    const s = bootServer();
    servers.push(s);
    return s;
  }

  function addProvider(
    s: TestServer,
    providerId: string,
    opts: { key?: boolean; models?: string[]; createdAt?: number } = {},
  ): void {
    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        body: {
          providerId,
          label: providerId,
          baseUrl: 'http://127.0.0.1:8798/v1',
          api: 'openai-completions',
          ...(opts.key === false ? {} : { apiKey: `${providerId}-key` }),
          models: (opts.models ?? []).map((id) => ({ id, name: id })),
        },
        createdBy: s.user.id,
      },
    );
    if (opts.createdAt !== undefined) {
      s.db
        .update(providerTable)
        .set({ createdAt: opts.createdAt })
        .where(eq(providerTable.providerId, providerId))
        .run();
    }
  }

  function claudeRunner(
    s: TestServer,
    online = true,
    auth: ClaudeCodeReport['auth'] = undefined,
    kind: 'local' | 'remote' = 'local',
  ): string {
    const id = insertMachine(s, {
      kind,
      claudeCodeReport: {
        installed: true,
        hostname: 'h',
        models: [],
        ...(auth !== undefined ? { auth } : {}),
      },
    });
    s.db.update(machineTable).set({ online }).where(eq(machineTable.id, id)).run();
    return id;
  }

  function piOnlyRunner(s: TestServer, codex: 'ok' | 'absent' = 'absent'): string {
    const id = insertMachine(s);
    const row = s.db.select().from(machineTable).where(eq(machineTable.id, id)).get()!;
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          ...row.capabilities!,
          codexLogin: {
            state: codex,
            ...(codex === 'ok' ? { expiresAt: Date.now() + 3_600_000 } : {}),
          },
        },
      })
      .where(eq(machineTable.id, id))
      .run();
    return id;
  }

  const coordinator = (s: TestServer) => coordinatorProfile(s.db, s.team.id);

  test('a rule saved as the runtime pi resolves to the runnable provider that stores the model', () => {
    const s = bare();
    addProvider(s, 'deepseek', { key: false, models: ['m1'], createdAt: 1 });
    addProvider(s, 'local-llm', { key: false, models: ['m1'], createdAt: 2 });
    addProvider(s, 'vani', { models: ['m1'], createdAt: 3 });
    seedRoute(s, 'coordinator', { provider: 'pi', modelId: 'm1' });
    expect(coordinator(s)).toMatchObject({ provider: 'local-llm', modelId: 'm1' });
    seedRoute(s, 'coordinator', { provider: 'pi', modelId: 'nobody-serves-this' });
    expect(coordinator(s)).toMatchObject({ provider: 'pi', modelId: 'nobody-serves-this' });
  });

  test('a team that owns a provider named pi keeps its pi rules on that provider', () => {
    const s = bare();
    addProvider(s, 'vani', { models: ['m1'] });
    addProvider(s, 'pi', { models: ['m1'] });
    seedRoute(s, 'coordinator', { provider: 'pi', modelId: 'm1' });
    expect(coordinator(s)).toMatchObject({ provider: 'pi', modelId: 'm1' });
  });

  test('a pi rule for a built-in vendor model resolves for Runners but not for the in-server Coordinator', () => {
    const s = bare();
    const modelId = [...builtinModelIds('deepseek')][0]!;
    addProvider(s, 'deepseek');
    seedRoute(s, 'coordinator', { provider: 'pi', modelId });
    expect(coordinatorProfile(s.db, s.team.id)).toMatchObject({ provider: 'deepseek', modelId });
    expect(coordinatorRoute(s.db, s.team.id)).toBeNull();
  });

  test('a Runner with Claude Code logged out is no Coordinator default, while a signed-in Runner is', () => {
    const s = bare();
    claudeRunner(s, true, { state: 'not-logged-in' });
    const settings = () => listRoutingSettings(s.db, s.team.id);
    expect(settings().coordinatorDefault).toEqual({
      reason: 'none',
      provider: null,
      modelId: null,
    });
    insertClaudeSubscription(s);
    expect(settings().coordinatorDefault).toMatchObject({ reason: 'claude-code' });
  });

  test('with no stored Coordinator rule, the in-server Coordinator routes to the earliest provider it can run and stores nothing', () => {
    const s = bare();
    addProvider(s, 'deepseek', { key: false, models: ['m0'], createdAt: 1 });
    addProvider(s, 'vani', { models: ['m1', 'm2'], createdAt: 2 });
    expect(coordinatorRoute(s.db, s.team.id)).toMatchObject({ provider: 'vani', modelId: 'm1' });
    expect(coordinatorProfile(s.db, s.team.id)).toMatchObject({ provider: 'vani' });
    expect(coordinatorMemoryOwner(s.db, s.team.id)).toBeUndefined();
    expect(listRoutingSettings(s.db, s.team.id).coordinatorDefault).toEqual({
      reason: 'provider',
      provider: 'vani',
      modelId: 'm1',
    });
    expect(listRoutingSettings(s.db, s.team.id).rules).toEqual([]);
  });

  test('every Coordinator routing reader sees the default, while memory and identity wait for a stored rule', () => {
    const s = bare();
    expect(coordinatorMemoryOwner(s.db, s.team.id)).toBeUndefined();
    s.db
      .insert(chiefTable)
      .values({ id: 'chief-1', userId: s.user.id, teamId: s.team.id, createdAt: 1 })
      .run();
    expect(coordinatorMemoryOwner(s.db, s.team.id)).toBeUndefined();
    addProvider(s, 'vani', { models: ['m1'] });
    expect(coordinatorProfile(s.db, s.team.id)?.modelId ?? null).toBe('m1');
    expect(coordinatorMemoryOwner(s.db, s.team.id)).toBe('chief-1');
    const ruleId = seedRoute(s, 'coordinator', { provider: 'vani', modelId: 'm1' });
    expect(coordinatorProfile(s.db, s.team.id)?.modelId ?? null).toBe('m1');
    expect(coordinatorMemoryOwner(s.db, s.team.id)).toBe(ruleId);
  });

  test('of two Anthropic keys the Coordinator default takes the one added first', () => {
    const s = bare();
    for (const providerId of ['anthropic-b', 'anthropic-a']) {
      createProvider(
        { db: s.db, box: s.secretBox },
        {
          teamId: s.team.id,
          body: {
            providerId,
            label: providerId,
            baseUrl: 'https://api.anthropic.com',
            api: 'anthropic-messages',
            apiKey: `${providerId}-key`,
            models: [{ id: 'claude-haiku-5-5', name: 'Haiku' }],
          },
          createdBy: s.user.id,
        },
      );
    }
    s.db
      .update(providerTable)
      .set({ createdAt: 1 })
      .where(eq(providerTable.providerId, 'anthropic-a'))
      .run();
    expect(anthropicCoordinatorChoice(s.db, s.team.id)?.provider).toBe('anthropic-a');
  });

  test('the Coordinator default prefers an Anthropic key, says when nothing can run it, and yields to a stored rule', () => {
    const s = bare();
    const coordinatorDefault = () => listRoutingSettings(s.db, s.team.id).coordinatorDefault;
    expect(coordinatorDefault()).toEqual({ reason: 'none', provider: null, modelId: null });
    addProvider(s, 'deepseek', { key: false, models: ['m0'] });
    expect(coordinatorDefault()).toEqual({ reason: 'none', provider: null, modelId: null });
    addProvider(s, 'vani', { models: ['m1'] });
    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        body: {
          providerId: 'anthropic',
          label: 'Anthropic',
          baseUrl: 'https://api.anthropic.com',
          api: 'anthropic-messages',
          apiKey: 'sk-ant-test',
          models: [
            { id: 'claude-sonnet-5-5', name: 'Sonnet' },
            { id: 'claude-haiku-5-5', name: 'Haiku' },
          ],
        },
        createdBy: s.user.id,
      },
    );
    expect(coordinatorDefault()).toEqual({
      reason: 'anthropic-key',
      provider: 'anthropic',
      modelId: 'claude-haiku-5-5',
    });
    seedRoute(s, 'coordinator', { provider: 'vani', modelId: 'm1' });
    expect(coordinatorDefault()).toBeUndefined();
  });

  test('a signed-in Claude Code Runner is the Coordinator default when nothing else can run it', () => {
    const s = bare();
    const coordinatorDefault = () => listRoutingSettings(s.db, s.team.id).coordinatorDefault;
    const none = { reason: 'none', provider: null, modelId: null };
    expect(coordinatorDefault()).toEqual(none);
    const machineId = claudeRunner(s);
    expect(coordinatorDefault()).toEqual(none);
    insertClaudeSubscription(s, { label: 'mine' });
    expect(coordinatorDefault()).toEqual({
      reason: 'claude-code',
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
    expect(coordinatorProfile(s.db, s.team.id)).toMatchObject({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
    expect(coordinatorRoute(s.db, s.team.id)).toMatchObject({
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
    s.db
      .update(machineTable)
      .set({ claudeCodeReport: null })
      .where(eq(machineTable.id, machineId))
      .run();
    expect(coordinatorDefault()).toEqual(none);
  });

  test('an expired runner account is no Coordinator default, and a provider key still comes first', () => {
    const s = bare();
    const coordinatorDefault = () => listRoutingSettings(s.db, s.team.id).coordinatorDefault;
    claudeRunner(s);
    insertClaudeSubscription(s, {
      label: 'old',
      expiresAt: Date.now() - 1_000,
    });
    expect(coordinatorDefault()).toEqual({ reason: 'none', provider: null, modelId: null });
    insertClaudeSubscription(s, { label: 'live' });
    addProvider(s, 'vani', { models: ['m1'] });
    expect(coordinatorDefault()).toEqual({ reason: 'provider', provider: 'vani', modelId: 'm1' });
  });

  test('a signed-in Antigravity or Devin Runner is the Coordinator default when no API key or Claude Runner can run it', () => {
    const s = bare();
    const coordinatorDefault = () => listRoutingSettings(s.db, s.team.id).coordinatorDefault;
    const none = { reason: 'none', provider: null, modelId: null };
    expect(coordinatorDefault()).toEqual(none);

    const runnerId = insertMachine(s, {
      ...readyMachine({
        online: true,
        capabilities: {
          accounts: {
            antigravity: {
              activeAccountId: 'acct-ag-default',
              accounts: [
                { id: 'acct-ag-default', label: 'Agy', state: 'signed-in', paused: false },
              ],
            },
          },
          antigravity: {
            installed: true,
            authenticated: true,
            models: [
              { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
            ],
          },
          devin: { installed: true },
        },
      }),
      kind: 'local',
    });

    expect(coordinatorDefault()).toEqual({
      reason: 'antigravity',
      provider: 'antigravity',
      modelId: 'gemini-3.8-flash',
    });
    expect(coordinatorProfile(s.db, s.team.id)).toMatchObject({
      provider: 'antigravity',
      modelId: 'gemini-3.8-flash',
    });

    s.db
      .update(machineTable)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            antigravity: {
              activeAccountId: 'acct-ag-default',
              accounts: [
                { id: 'acct-ag-default', label: 'Agy', state: 'signed-in', paused: false },
              ],
            },
          },
          antigravity: {
            installed: true,
            authenticated: true,
            models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
          devin: { installed: true },
        },
      })
      .where(eq(machineTable.id, runnerId))
      .run();
    expect(coordinatorDefault()).toEqual({
      reason: 'antigravity',
      provider: 'antigravity',
      modelId: 'gemini-4-neon',
    });

    s.db
      .update(machineTable)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          devin: { installed: true },
        },
      })
      .where(eq(machineTable.id, runnerId))
      .run();
    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        createdBy: s.user.id,
        body: {
          providerId: 'devin',
          label: 'Devin',
          baseUrl: 'https://api.cognition.ai/v1',
          api: 'openai-completions',
          apiKey: 'cog-test-token',
          models: [{ id: 'swe-2-high', name: 'SWE-2 High' }],
        },
      },
    );
    expect(coordinatorDefault()).toEqual({
      reason: 'devin',
      provider: 'devin',
      modelId: 'swe-2-high',
    });

    addProvider(s, 'vani', { models: ['m1'] });
    expect(coordinatorDefault()).toEqual({ reason: 'provider', provider: 'vani', modelId: 'm1' });
  });

  test('a saved Devin model variant reads as a family with its pinned effort', () => {
    const s = bare();
    seedRoute(s, 'coordinator', { provider: 'devin', modelId: 'swe-2-high', thinkingLevel: null });
    const rule = listRoutingSettings(s.db, s.team.id).rules.find(
      (entry) => entry.use === 'coordinator',
    );
    expect(rule).toMatchObject({ provider: 'devin', modelId: 'swe-2', thinkingLevel: 'high' });
  });

  test('changing only the effort of a saved Devin variant preserves its canonical ACP wire model', () => {
    const s = bare();
    seedRoute(s, 'coordinator', {
      provider: 'devin',
      modelId: 'swe-2-high',
      thinkingLevel: 'high',
    });
    upsertRoutingRule(s.db, s.team.id, 'coordinator', { thinkingLevel: 'low' });
    const row = s.db.select().from(routingRule).where(eq(routingRule.use, 'coordinator')).get();
    expect(row?.modelId).toBe('swe-2-high');
    expect(row?.thinkingLevel).toBe('low');
    expect(routeProfile(row!)).toMatchObject({ modelId: 'swe-2-high', thinkingLevel: 'low' });
    expect(listRoutingSettings(s.db, s.team.id).rules[0]).toMatchObject({
      modelId: 'swe-2',
      thinkingLevel: 'low',
    });
  });

  test('a legacy variant keeps its exact model even when the row carries another effort', () => {
    const s = bare();
    seedRoute(s, 'coordinator', { provider: 'devin', modelId: 'swe-2-high', thinkingLevel: 'off' });
    const rule = listRoutingSettings(s.db, s.team.id).rules.find(
      (entry) => entry.use === 'coordinator',
    );
    expect(rule).toMatchObject({ modelId: 'swe-2', thinkingLevel: 'off' });
    const row = s.db.select().from(routingRule).where(eq(routingRule.use, 'coordinator')).get();
    expect(routeProfile(row!).modelId).toBe('swe-2-high');
  });

  test('PATCH routing rule rejects a retired machine with 404', async () => {
    const s = bare();
    const machineId = piOnlyRunner(s);
    addProvider(s, 'vani', { models: ['m1'] });
    s.db
      .update(machineTable)
      .set({ retiredAt: Date.now(), tokenHash: null })
      .where(eq(machineTable.id, machineId))
      .run();
    const patchRes = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/routing-rules/coordinator`,
      {
        provider: 'vani',
        modelId: 'm1',
        machineId,
      },
    );
    expect(patchRes.status).toBe(404);
  });
});
