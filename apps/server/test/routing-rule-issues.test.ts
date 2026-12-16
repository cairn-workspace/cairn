import { CODEX_MODEL } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine as machineTable, team as teamTable } from '../src/db/schema.js';
import { createProvider } from '../src/services/providers.js';
import {
  DEFAULT_SESSION_MODEL,
  DEFAULT_SESSION_PROVIDER,
} from '../src/services/routing-migration.js';
import { routingRuleIssues } from '../src/services/routing-rule-issues.js';
import { bootServer, insertMachine, seedRoute, subscriptionClaudeReport } from './helpers.js';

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

describe('routingRuleIssues (session rules, capabilities, and fallbacks)', () => {
  test('reports provider-missing, provider-no-key, and allows keyed or keyless custom endpoints', () => {
    const s = bootServer();
    insertMachine(s);
    seedRoute(s, 'session', { provider: 'gone', modelId: 'glm-5.3' });
    expect(routingRuleIssues(s.db, s.team.id)).toMatchObject([
      { use: 'session', reason: 'provider-missing', provider: 'gone', suggested: null },
    ]);

    addProvider(s, 'anthropic', {
      baseUrl: 'https://api.anthropic.com',
      api: 'anthropic-messages',
      apiKey: null,
      models: ['claude-haiku-5-5'],
    });
    seedRoute(s, 'session', { provider: 'anthropic', modelId: 'claude-haiku-5-5' });
    expect(routingRuleIssues(s.db, s.team.id)).toMatchObject([
      { use: 'session', reason: 'provider-no-key', provider: 'anthropic', suggested: null },
    ]);

    addProvider(s, 'custom-local', { apiKey: null });
    seedRoute(s, 'session', { provider: 'custom-local', modelId: 'glm-5.3' });
    expect(routingRuleIssues(s.db, s.team.id)).toEqual([]);

    addProvider(s, 'vani');
    seedRoute(s, 'session', { provider: 'vani', modelId: 'glm-5.3' });
    expect(routingRuleIssues(s.db, s.team.id)).toEqual([]);
  });

  test('checks auto-routed session rules against claude-code availability or codex provider key', () => {
    const s = bootServer();
    seedRoute(s, 'session', {
      provider: DEFAULT_SESSION_PROVIDER,
      modelId: DEFAULT_SESSION_MODEL,
    });
    expect(routingRuleIssues(s.db, s.team.id)).toEqual([]);

    const piOnlyId = insertMachine(s, { name: 'pi-only' });
    expect(routingRuleIssues(s.db, s.team.id)).toMatchObject([
      { use: 'session', reason: 'runtime-disabled', runtime: 'claude-code' },
    ]);

    addProvider(s, CODEX_MODEL.provider, {
      baseUrl: 'https://chatgpt.com/backend-api',
      models: [CODEX_MODEL.modelId],
    });
    expect(routingRuleIssues(s.db, s.team.id)).toEqual([]);

    const s2 = bootServer();
    insertMachine(s2, { name: 'cc-only', claudeCodeReport: subscriptionClaudeReport });
    seedRoute(s2, 'session', {
      provider: DEFAULT_SESSION_PROVIDER,
      modelId: DEFAULT_SESSION_MODEL,
    });
    expect(routingRuleIssues(s2.db, s2.team.id)).toEqual([]);
    expect(piOnlyId).toBeTruthy();
  });

  test('validates requiredCapabilities (os, mcpServers, models) and pinned machine constraints', () => {
    const s = bootServer();
    addProvider(s, 'vani');
    const linuxId = insertMachine(s, {
      name: 'linux-box',
      capabilities: {
        osPlatform: 'linux',
        arch: 'x64',
        skills: [],
        mcpServers: ['github'],
        runtimes: [
          {
            runtime: 'pi',
            installState: 'available',
            installable: false,
            authState: 'logged_in',
            probedAt: 1,
            models: [{ id: 'glm-5.3', name: 'GLM' }],
          },
        ],
      },
    });
    const macId = insertMachine(s, {
      name: 'mac-box',
      capabilities: {
        osPlatform: 'darwin',
        arch: 'arm64',
        skills: [],
        mcpServers: ['figma'],
        runtimes: [
          {
            runtime: 'pi',
            installState: 'available',
            installable: false,
            authState: 'logged_in',
            probedAt: 1,
            models: [{ id: 'gpt-5', name: 'GPT-5' }],
          },
        ],
      },
    });

    seedRoute(s, 'session', {
      provider: 'vani',
      modelId: 'glm-5.3',
      machineId: linuxId,
      requiredCapabilities: { os: 'linux', mcpServers: ['github'], models: ['glm-5.3'] },
    });
    expect(routingRuleIssues(s.db, s.team.id)).toEqual([]);

    seedRoute(s, 'session', {
      provider: 'vani',
      modelId: 'glm-5.3',
      machineId: linuxId,
      requiredCapabilities: { os: 'macos' },
    });
    expect(routingRuleIssues(s.db, s.team.id)).toMatchObject([
      {
        use: 'session',
        reason: 'machine-unusable',
        machineId: linuxId,
        suggested: { provider: 'vani', modelId: 'glm-5.3', machineId: null },
      },
    ]);
    expect(routingRuleIssues(s.db, s.team.id)[0]?.suggested).not.toHaveProperty(
      'requiredCapabilities',
    );

    seedRoute(s, 'session', {
      provider: 'vani',
      modelId: 'glm-5.3',
      machineId: null,
      requiredCapabilities: { os: 'macos', mcpServers: ['missing-mcp'] },
    });
    const [capIssue] = routingRuleIssues(s.db, s.team.id);
    expect(capIssue).toMatchObject({
      use: 'session',
      reason: 'machine-unusable',
      suggested: {
        provider: 'vani',
        modelId: 'glm-5.3',
        requiredCapabilities: null,
      },
    });
    expect(capIssue).not.toHaveProperty('machineId');
    expect(capIssue?.suggested).not.toHaveProperty('machineId');

    seedRoute(s, 'session', {
      provider: 'vani',
      modelId: 'glm-5.3',
      machineId: null,
      requiredCapabilities: { os: 'macos', models: ['missing-model'] },
    });
    expect(routingRuleIssues(s.db, s.team.id)).toMatchObject([
      { use: 'session', reason: 'machine-unusable' },
    ]);

    expect(macId).toBeTruthy();
  });

  test('checks runtime and capabilities on default fallback machine for offline pinned session rule', () => {
    const s = bootServer();
    const pinnedId = insertMachine(s, {
      name: 'pinned-cc',
      claudeCodeReport: subscriptionClaudeReport,
      capabilities: {
        osPlatform: 'linux',
        arch: 'x64',
        skills: [],
        mcpServers: ['github'],
      },
    });
    const fallbackNoCc = insertMachine(s, {
      name: 'fallback-no-cc',
      capabilities: {
        osPlatform: 'linux',
        arch: 'x64',
        skills: [],
        mcpServers: ['github'],
      },
    });
    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, pinnedId)).run();
    s.db
      .update(teamTable)
      .set({ defaultMachineId: fallbackNoCc })
      .where(eq(teamTable.id, s.team.id))
      .run();
    seedRoute(s, 'session', {
      provider: 'claude-code',
      modelId: 'claude-sonnet-5-5',
      machineId: pinnedId,
      requiredCapabilities: { os: 'linux', mcpServers: ['github'] },
    });
    expect(routingRuleIssues(s.db, s.team.id)).toEqual([]);

    const fallbackWrongCap = insertMachine(s, {
      name: 'fallback-wrong-cap',
      claudeCodeReport: subscriptionClaudeReport,
      capabilities: {
        osPlatform: 'darwin',
        arch: 'arm64',
        skills: [],
        mcpServers: [],
      },
    });
    s.db
      .update(teamTable)
      .set({ defaultMachineId: fallbackWrongCap })
      .where(eq(teamTable.id, s.team.id))
      .run();
    expect(routingRuleIssues(s.db, s.team.id)).toEqual([]);

    const fallbackReady = insertMachine(s, {
      name: 'fallback-ready',
      claudeCodeReport: subscriptionClaudeReport,
      capabilities: {
        osPlatform: 'linux',
        arch: 'x64',
        skills: [],
        mcpServers: ['github'],
      },
    });
    s.db
      .update(teamTable)
      .set({ defaultMachineId: fallbackReady })
      .where(eq(teamTable.id, s.team.id))
      .run();
    expect(routingRuleIssues(s.db, s.team.id)).toMatchObject([
      {
        use: 'session',
        reason: 'machine-unusable',
        machineId: pinnedId,
        suggested: {
          provider: 'claude-code',
          modelId: 'claude-sonnet-5-5',
          machineId: null,
        },
      },
    ]);
  });

  test('falls back to defaultSessionChoice when pinned machine is unusable and pi provider is also broken', () => {
    const s = bootServer();
    addProvider(s, 'vani');
    const activeId = insertMachine(s, { name: 'active' });
    const retiredId = insertMachine(s, { name: 'retired' });
    s.db.update(machineTable).set({ retiredAt: 1 }).where(eq(machineTable.id, retiredId)).run();

    seedRoute(s, 'session', {
      provider: 'gone-pi',
      modelId: 'glm-5.3',
      machineId: retiredId,
      thinkingLevel: 'high',
      requiredCapabilities: { os: 'linux' },
    });
    expect(routingRuleIssues(s.db, s.team.id)).toMatchObject([
      {
        use: 'session',
        reason: 'machine-unusable',
        machineId: retiredId,
        suggested: {
          provider: 'vani',
          modelId: 'glm-5.3',
          machineId: null,
          requiredCapabilities: null,
          thinkingLevel: null,
        },
      },
    ]);
    expect(activeId).toBeTruthy();

    const s2 = bootServer();
    addProvider(s2, 'alt-pi', { models: ['alt-model'] });
    const onlyRetired = insertMachine(s2, { name: 'only-retired' });
    s2.db.update(machineTable).set({ retiredAt: 1 }).where(eq(machineTable.id, onlyRetired)).run();
    seedRoute(s2, 'session', {
      provider: 'alt-pi',
      modelId: 'alt-model',
      machineId: onlyRetired,
      thinkingLevel: 'high',
    });
    const [piUnpinIssue] = routingRuleIssues(s2.db, s2.team.id);
    expect(piUnpinIssue).toMatchObject({
      use: 'session',
      reason: 'machine-unusable',
      machineId: onlyRetired,
      suggested: {
        provider: 'alt-pi',
        modelId: 'alt-model',
        machineId: null,
      },
    });
    expect(piUnpinIssue?.suggested).not.toHaveProperty('thinkingLevel');
  });
});
