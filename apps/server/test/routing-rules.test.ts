import type { ClaudeCodeReport } from '@cairn/shared';
import { AGENT_TOOL_DEFAULTS } from '@cairn/shared';
import { eq, sql } from 'drizzle-orm';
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
import { coordinatorRoute } from '../src/services/coordinator-route.js';
import { builtinModelIds } from '../src/services/provider-catalog.js';
import { createProvider } from '../src/services/providers.js';
import { seedDefaultRouting } from '../src/services/routing-migration.js';
import {
  anthropicCoordinatorChoice,
  coordinatorMemoryOwner,
  coordinatorProfile,
  listRoutingSettings,
  memoryOwnerOf,
  profileForStep,
  routeForStep,
  routeProfile,
  upsertRoutingRule,
  withOverride,
} from '../src/services/routing-rules.js';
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

function sessionRule(s: TestServer, opts: Parameters<typeof seedRoute>[2] = {}): string {
  return seedRoute(s, 'session', {
    provider: 'rule-provider',
    modelId: 'rule-model',
    thinkingLevel: 'high',
    ...opts,
  });
}

function seedTodo(w: World): typeof todoTable.$inferSelect {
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

describe('profileForStep: the session rule supplies the model and machine', () => {
  test('without a session rule a step has no route', async () => {
    const w = await setupWorld();
    const todoRow = seedTodo(w);
    expect(profileForStep(w.s.db, todoRow, 'session')).toBeNull();
  });

  test('plan, build, session and verify steps take the rule model and thinking', async () => {
    const w = await setupWorld();
    const ruleId = sessionRule(w.s, {
      machineId: w.machineId,
    });
    const todoRow = seedTodo(w);
    for (const kind of ['plan', 'build', 'session', 'verify'] as const) {
      const profile = profileForStep(w.s.db, todoRow, kind);
      expect(profile?.id).toBe(ruleId);
      expect(profile?.provider).toBe('rule-provider');
      expect(profile?.modelId).toBe('rule-model');
      expect(profile?.thinkingLevel).toBe('high');
      expect(profile?.machineId).toBe(w.machineId);
    }
  });

  test('merge steps run from the session rule', async () => {
    const w = await setupWorld();
    const ruleId = sessionRule(w.s);
    const todoRow = seedTodo(w);
    expect(profileForStep(w.s.db, todoRow, 'merge')?.id).toBe(ruleId);
  });

  test('a rule without a machine leaves the step to the default Runner', async () => {
    const w = await setupWorld();
    const ruleId = sessionRule(w.s);
    const todoRow = seedTodo(w);
    expect(profileForStep(w.s.db, todoRow, 'build')?.machineId).toBe(null);
    expect(
      w.s.db.select().from(routingRule).where(eq(routingRule.id, ruleId)).get()?.machineId,
    ).toBe(null);
  });

  test('review steps use the review rule, never the session rule; other teams are not routed', async () => {
    const w = await setupWorld();
    const otherTeam = insertOtherTeam(w.s);
    w.s.db
      .insert(routingRule)
      .values({
        id: newRecordId(),
        teamId: otherTeam,
        use: 'session',
        provider: 'other-provider',
        modelId: 'other-model',
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const todoRow = seedTodo(w);
    expect(routeForStep(w.s.db, todoRow, 'build')).toBeNull();
    sessionRule(w.s);
    expect(profileForStep(w.s.db, todoRow, 'build')?.modelId).toBe('rule-model');
    expect(profileForStep(w.s.db, todoRow, 'review')).toBeNull();
    seedRoute(w.s, 'review', { provider: 'review-provider', modelId: 'review-model' });
    expect(profileForStep(w.s.db, todoRow, 'review')?.modelId).toBe('review-model');
    expect(profileForStep(w.s.db, todoRow, 'build')?.modelId).toBe('rule-model');
  });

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
    sessionRule(w.s, { machineId: spare });
    const res = await req(w.s.app, 'DELETE', `/api/machines/${spare}`);
    expect(res.status).toBe(204);
    expect(w.s.db.select().from(routingRule).get()?.machineId).toBeNull();
  });
});

describe('project task model: the session override is gone', () => {
  test('the API refuses a session override, and a stored one no longer routes tasks', async () => {
    const w = await setupWorld();
    sessionRule(w.s, { machineId: w.machineId });
    const refused = await req(w.s.app, 'PATCH', `/api/projects/${w.projectId}`, {
      modelOverrides: {
        session: { provider: 'project-provider', modelId: 'project-model', thinkingLevel: 'low' },
      },
    });
    expect(refused.status).toBe(400);
    w.s.db.run(sql`
      UPDATE project
      SET modelOverrides = ${JSON.stringify({ session: { provider: 'project-provider', modelId: 'project-model', thinkingLevel: 'low' } })}
      WHERE id = ${w.projectId}
    `);
    const todoRow = seedTodo(w);
    expect(routeForStep(w.s.db, todoRow, 'build')?.modelId).toBe('rule-model');
    expect(routeForStep(w.s.db, todoRow, 'session')?.modelId).toBe('rule-model');
  });
});

describe('D71 the session rule carries the hard constraints', () => {
  test('the rule constraints are the step constraints', async () => {
    const w = await setupWorld();
    sessionRule(w.s, { requiredCapabilities: { os: 'linux' } });
    const todoRow = seedTodo(w);
    expect(profileForStep(w.s.db, todoRow, 'build')?.requiredCapabilities).toEqual({
      os: 'linux',
    });
  });

  test('a rule without constraints requires nothing', async () => {
    const w = await setupWorld();
    sessionRule(w.s);
    const todoRow = seedTodo(w);
    expect(profileForStep(w.s.db, todoRow, 'build')?.requiredCapabilities ?? null).toBeNull();
  });

  test('the coordinator rule constraints stay on the coordinator profile and out of session steps', async () => {
    const w = await setupWorld();
    sessionRule(w.s);
    seedRoute(w.s, 'coordinator', {
      provider: 'p',
      modelId: 'm',
      requiredCapabilities: { os: 'linux' },
    });
    const todoRow = seedTodo(w);
    expect(coordinatorProfile(w.s.db, w.s.team.id)?.requiredCapabilities).toEqual({
      os: 'linux',
    });
    expect(profileForStep(w.s.db, todoRow, 'build')?.requiredCapabilities ?? null).toBeNull();
  });
});

describe('D71 thread override merge: add, never remove', () => {
  test('union of rule and override; the rule OS requirement survives an override without it', () => {
    expect(
      withOverride({ os: 'linux', mcpServers: ['figma'] }, { mcpServers: ['context7'] }),
    ).toEqual({ os: 'linux', mcpServers: ['figma', 'context7'] });
    expect(withOverride({ os: 'linux' }, {})).toEqual({ os: 'linux' });
    expect(withOverride(null, { os: 'linux' })).toEqual({ os: 'linux' });
    expect(withOverride(null, undefined)).toBeNull();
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
  test('the policy values are the step permissions', async () => {
    const w = await setupWorld();
    sessionRule(w.s);
    seedPolicy(w.s, 'session', {
      tools: ['policy-tool'],
      skillsAllowlist: ['policy-skill'],
      defaultSkill: 'policy-skill',
      secrets: ['POLICY_SECRET'],
    });
    const todoRow = seedTodo(w);
    expect(profileForStep(w.s.db, todoRow, 'build')).toMatchObject({
      tools: ['policy-tool'],
      skillsAllowlist: ['policy-skill'],
      defaultSkill: 'policy-skill',
      secrets: ['POLICY_SECRET'],
    });
  });

  test('another team policy is never applied', async () => {
    const w = await setupWorld();
    sessionRule(w.s);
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
    const todoRow = seedTodo(w);
    expect(profileForStep(w.s.db, todoRow, 'build')?.secrets).toEqual([]);
  });

  test('a session step with no stored policy gets the default policy a new team is seeded with', async () => {
    const w = await setupWorld();
    sessionRule(w.s);
    const todoRow = seedTodo(w);
    const permissions = (kind: 'build' | 'merge') => {
      const profile = profileForStep(w.s.db, todoRow, kind);
      return {
        tools: profile?.tools,
        secrets: profile?.secrets,
        defaultSkill: profile?.defaultSkill,
        skillsAllowlist: profile?.skillsAllowlist,
      };
    };
    const unseeded = { build: permissions('build'), merge: permissions('merge') };
    expect(unseeded.build).toEqual({
      tools: [...AGENT_TOOL_DEFAULTS],
      secrets: [],
      defaultSkill: null,
      skillsAllowlist: null,
    });
    seedDefaultRouting(w.s.db);
    expect({ build: permissions('build'), merge: permissions('merge') }).toEqual(unseeded);
  });

  test('review steps read the review policy, not the session policy', async () => {
    const w = await setupWorld();
    sessionRule(w.s);
    seedRoute(w.s, 'review', { provider: 'review-provider', modelId: 'review-model' });
    seedPolicy(w.s, 'session', { tools: ['session-tool'], secrets: ['SESSION_SECRET'] });
    seedPolicy(w.s, 'review', { tools: ['read-only-tool'] });
    const todoRow = seedTodo(w);
    expect(profileForStep(w.s.db, todoRow, 'review')).toMatchObject({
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

describe('rules store provider ids, with a read-time default for Session', () => {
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
  ): string {
    const id = insertMachine(s, {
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

  const session = (s: TestServer) => routeForStep(s.db, { teamId: s.team.id }, 'build');

  test('a rule saved as the runtime pi resolves to the runnable provider that stores the model', () => {
    const s = bare();
    addProvider(s, 'deepseek', { key: false, models: ['m1'], createdAt: 1 });
    addProvider(s, 'local-llm', { key: false, models: ['m1'], createdAt: 2 });
    addProvider(s, 'vani', { models: ['m1'], createdAt: 3 });
    seedRoute(s, 'session', { provider: 'pi', modelId: 'm1' });
    expect(session(s)).toMatchObject({ provider: 'local-llm', modelId: 'm1' });
    seedRoute(s, 'session', { provider: 'pi', modelId: 'nobody-serves-this' });
    expect(session(s)).toMatchObject({ provider: 'pi', modelId: 'nobody-serves-this' });
  });

  test('a team that owns a provider named pi keeps its pi rules on that provider', () => {
    const s = bare();
    addProvider(s, 'vani', { models: ['m1'] });
    addProvider(s, 'pi', { models: ['m1'] });
    seedRoute(s, 'session', { provider: 'pi', modelId: 'm1' });
    expect(session(s)).toMatchObject({ provider: 'pi', modelId: 'm1' });
  });

  test('a pi rule for a built-in vendor model resolves for Runners but not for the in-server Coordinator', () => {
    const s = bare();
    const modelId = [...builtinModelIds('deepseek')][0]!;
    addProvider(s, 'deepseek');
    seedRoute(s, 'session', { provider: 'pi', modelId });
    seedRoute(s, 'coordinator', { provider: 'pi', modelId });
    expect(session(s)).toMatchObject({ provider: 'deepseek', modelId });
    expect(coordinatorProfile(s.db, s.team.id)).toMatchObject({ provider: 'deepseek', modelId });
    expect(coordinatorRoute(s.db, s.team.id)).toBeNull();
  });

  test('with no stored Session rule, a Claude subscription and a Runner with Claude Code give the routed default even while offline', () => {
    const s = bare();
    claudeRunner(s, false);
    addProvider(s, 'vani', { models: ['m1'] });
    expect(session(s)).toMatchObject({ provider: 'vani', modelId: 'm1' });
    insertClaudeSubscription(s);
    expect(session(s)).toMatchObject({
      id: 'default-session',
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
    });
  });

  test('a Runner Codex login is no model source: the Session default stays on the provider', () => {
    const s = bare();
    piOnlyRunner(s, 'ok');
    addProvider(s, 'deepseek', { key: false, models: ['m0'], createdAt: 1 });
    addProvider(s, 'vani', { models: ['m1', 'm2'], createdAt: 2 });
    expect(session(s)).toMatchObject({ provider: 'vani', modelId: 'm1' });
  });

  test('a Runner with Claude Code logged out is no Session or Coordinator default, while a signed-in Runner is', () => {
    const s = bare();
    claudeRunner(s, true, { state: 'not-logged-in' });
    const settings = () => listRoutingSettings(s.db, s.team.id);
    expect(settings().sessionDefault).toEqual({ reason: 'none', provider: null, modelId: null });
    expect(settings().coordinatorDefault).toEqual({
      reason: 'none',
      provider: null,
      modelId: null,
    });
    insertClaudeSubscription(s);
    expect(settings().sessionDefault).toMatchObject({ reason: 'claude-code' });
    expect(settings().coordinatorDefault).toMatchObject({ reason: 'claude-code' });
  });

  test('the provider default takes a Claude model on a provider, and nothing runnable means no rule', () => {
    const s = bare();
    piOnlyRunner(s);
    expect(session(s)).toBeNull();
    addProvider(s, 'claude-proxy', { key: false, models: ['claude-sonnet-5-5'] });
    expect(session(s)).toMatchObject({ provider: 'claude-proxy', modelId: 'claude-sonnet-5-5' });
  });

  test('a stored Session rule is the step model whether or not Claude Code can run it', () => {
    const s = bare();
    seedRoute(s, 'session', { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });
    addProvider(s, 'vani', { models: ['m1'] });
    piOnlyRunner(s);
    const todoRow = { teamId: s.team.id };
    const stored = { provider: 'claude-code', modelId: 'claude-sonnet-5-5' };
    expect(profileForStep(s.db, todoRow, 'build')).toMatchObject(stored);
    claudeRunner(s, false);
    expect(profileForStep(s.db, todoRow, 'build')).toMatchObject(stored);
    insertClaudeSubscription(s);
    expect(profileForStep(s.db, todoRow, 'build')).toMatchObject(stored);
  });

  test('routing settings report the read-time Session default and why, until a Session rule is stored', async () => {
    const s = bare();
    const sessionDefault = () => listRoutingSettings(s.db, s.team.id).sessionDefault;
    piOnlyRunner(s);
    expect(sessionDefault()).toEqual({ reason: 'none', provider: null, modelId: null });
    addProvider(s, 'vani', { models: ['m1'] });
    expect(sessionDefault()).toEqual({ reason: 'provider', provider: 'vani', modelId: 'm1' });
    piOnlyRunner(s, 'ok');
    expect(sessionDefault()).toEqual({ reason: 'provider', provider: 'vani', modelId: 'm1' });
    claudeRunner(s, false);
    expect(sessionDefault()).toEqual({ reason: 'provider', provider: 'vani', modelId: 'm1' });
    insertClaudeSubscription(s);
    expect(sessionDefault()).toMatchObject({ reason: 'claude-code', provider: 'claude-code' });
    seedRoute(s, 'session', { provider: 'vani', modelId: 'm1' });
    expect(sessionDefault()).toBeUndefined();
    const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/routing-settings`);
    expect(((await res.json()) as { sessionDefault?: unknown }).sessionDefault).toBeUndefined();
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

  test('memory ownership stays on the stored rule, not the read-time default', () => {
    const s = bare();
    claudeRunner(s);
    expect(memoryOwnerOf(s.db, s.team.id, 'verify')).toBe(`${s.team.id}:verify`);
  });

  test('a signed-in Antigravity or Devin Runner is the Coordinator default when no API key or Claude Runner can run it', () => {
    const s = bare();
    const coordinatorDefault = () => listRoutingSettings(s.db, s.team.id).coordinatorDefault;
    const none = { reason: 'none', provider: null, modelId: null };
    expect(coordinatorDefault()).toEqual(none);

    const runnerId = insertMachine(
      s,
      readyMachine({
        online: true,
        capabilities: {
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
    );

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
    seedRoute(s, 'session', { provider: 'devin', modelId: 'swe-2-high', thinkingLevel: null });
    const rule = listRoutingSettings(s.db, s.team.id).rules.find(
      (entry) => entry.use === 'session',
    );
    expect(rule).toMatchObject({ provider: 'devin', modelId: 'swe-2', thinkingLevel: 'high' });
  });

  test('changing only the effort of a saved Devin variant preserves its canonical ACP wire model', () => {
    const s = bare();
    seedRoute(s, 'session', { provider: 'devin', modelId: 'swe-2-high', thinkingLevel: 'high' });
    upsertRoutingRule(s.db, s.team.id, 'session', { thinkingLevel: 'low' });
    const row = s.db.select().from(routingRule).where(eq(routingRule.use, 'session')).get();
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
    seedRoute(s, 'session', { provider: 'devin', modelId: 'swe-2-high', thinkingLevel: 'off' });
    const rule = listRoutingSettings(s.db, s.team.id).rules.find(
      (entry) => entry.use === 'session',
    );
    expect(rule).toMatchObject({ modelId: 'swe-2', thinkingLevel: 'off' });
    const row = s.db.select().from(routingRule).where(eq(routingRule.use, 'session')).get();
    expect(routeProfile(row!).modelId).toBe('swe-2-high');
  });

  test('naming a Runner on an empty Session rule creates it with the default provider and model', () => {
    const s = bare();
    const machineId = piOnlyRunner(s);
    addProvider(s, 'vani', { models: ['m1'] });
    expect(upsertRoutingRule(s.db, s.team.id, 'session', { machineId })).toMatchObject({
      provider: 'vani',
      modelId: 'm1',
      machineId,
    });
  });

  test('PATCH routing rule rejects a retired machine with 404', async () => {
    const s = bare();
    const machineId = piOnlyRunner(s);
    addProvider(s, 'vani', { models: ['m1'] });
    const revokeRes = await req(s.app, 'POST', `/api/machines/${machineId}/revoke`);
    expect(revokeRes.status).toBe(204);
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

  test('profileForStep drops machine pin when the pinned machine is retired', async () => {
    const s = bare();
    const machineId = piOnlyRunner(s);
    addProvider(s, 'vani', { models: ['m1'] });
    seedRoute(s, 'session', {
      provider: 'vani',
      modelId: 'm1',
      machineId,
    });
    const todoId = newRecordId();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId: await postProject(s.app, 'retired-pin-proj'),
        title: 'retired pin',
        spec: 'probe',
        phase: 'building',
        phaseAt: 1,
        seqNum: 1,
      })
      .run();
    const todoRow = s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()!;
    expect(profileForStep(s.db, todoRow, 'session')?.machineId).toBe(machineId);
    const revokeRes = await req(s.app, 'POST', `/api/machines/${machineId}/revoke`);
    expect(revokeRes.status).toBe(204);
    expect(profileForStep(s.db, todoRow, 'session')?.machineId).toBeNull();
  });
});
