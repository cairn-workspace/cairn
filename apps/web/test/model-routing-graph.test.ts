import type { ProviderRecord, RoutingRuleRecord, TeamRoutingSettings } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { type ModelRouting, routingTargets, ruleGraphGroups } from '../src/api/model-routing.js';
import type { ModelOption } from '../src/fixtures/records.js';

const t = (source: string, vars?: Record<string, unknown>) =>
  source.replace(/\{(\w+)\}/g, (_, key: string) => String(vars?.[key] ?? ''));

const provider = (id: string, providerId: string, label: string) =>
  ({ id, providerId, label }) as ProviderRecord;

const rule = (use: RoutingRuleRecord['use'], providerId: string, modelId: string) =>
  ({ id: `r-${use}`, use, provider: providerId, modelId }) as RoutingRuleRecord;

describe('routing targets and the rule graph', () => {
  const routing: ModelRouting = {
    connections: [
      { id: 'rec-relay', vendor: 'openai', kind: 'api-key', models: [], available: false },
    ],
  };
  const targets = routingTargets({
    providers: [provider('rec-codex', 'openai-codex', 'ChatGPT'), provider('rec-relay', 'relay', 'Relay')],
    routing,
  });
  const options: ModelOption[] = [
    {
      runtime: 'pi',
      provider: 'openai-codex',
      providerLabel: 'ChatGPT',
      modelId: 'gpt-6.1-sol',
      modelName: 'GPT-6.1 Sol',
    },
  ];

  test('providers, with unreachable ones marked', () => {
    expect(targets.map((target) => [target.id, target.unavailable])).toEqual([
      ['provider:rec-codex', false],
      ['provider:rec-relay', true],
    ]);
  });

  test('a rule wires to its provider by slug, a Claude Code rule runs on the runners without breaking, and a missing provider breaks', () => {
    const settings: TeamRoutingSettings = {
      rules: [
        rule('coordinator', 'claude-code', 'claude-opus-5-5'),
        rule('review', 'openai-codex', 'gpt-6.1-sol'),
        rule('session', 'deleted-provider', 'glm-5.3'),
      ],
      policies: [],
    };
    const groups = ruleGraphGroups(settings, targets, options, t);
    expect(
      groups[0]?.nodes.map((node) => [node.id, node.target ?? null, node.broken, node.tag]),
    ).toEqual([
      ['coordinator', null, false, 'claude-opus-5-5'],
      ['session', null, true, 'glm-5.3'],
      ['review', 'provider:rec-codex', false, 'GPT-6.1 Sol'],
    ]);
    expect(groups.map((group) => group.label)).toEqual(['Coordinator 与任务']);
  });

  test('a stale compaction rule in settings is not drawn as a routing slot', () => {
    const stale = {
      id: 'r-stale',
      use: 'compaction',
      provider: 'deleted-provider',
      modelId: 'glm-5.3',
    } as unknown as RoutingRuleRecord;
    const settings: TeamRoutingSettings = {
      rules: [rule('coordinator', 'claude-code', 'claude-opus-5-5'), stale],
      policies: [],
    };
    const groups = ruleGraphGroups(settings, targets, options, t);
    expect(groups[0]?.nodes.map((node) => node.id)).toEqual(['coordinator']);
  });

  test('with no session rule the session default is drawn and labelled as the default', () => {
    const [agents] = ruleGraphGroups(
      {
        rules: [],
        policies: [],
        sessionDefault: { reason: 'provider', provider: 'openai-codex', modelId: 'gpt-6.1-sol' },
      },
      targets,
      options,
      t,
    );
    expect(agents?.nodes).toEqual([
      {
        id: 'session',
        name: '任务',
        tag: 'GPT-6.1 Sol · 默认',
        target: 'provider:rec-codex',
        broken: false,
      },
    ]);
  });

  test('project model choices follow the team rules, each wired to its own provider, and one whose provider is gone breaks', () => {
    const groups = ruleGraphGroups({ rules: [], policies: [] }, targets, options, t, [
      {
        id: 'p1:session',
        projectId: 'p1',
        name: 'web · 任务',
        choice: { provider: 'openai-codex', modelId: 'gpt-6.1-sol', thinkingLevel: 'medium' },
      },
      {
        id: 'p2:coordinator',
        projectId: 'p2',
        name: 'site · Coordinator',
        choice: { provider: 'deleted-provider', modelId: 'glm-5.3', thinkingLevel: null },
      },
    ]);
    expect(groups.map((group) => group.label).slice(0, 1)).toEqual(['项目单独设置']);
    expect(groups[0]?.nodes.map((node) => [node.name, node.tag, node.target ?? null, node.broken])).toEqual([
      ['web · 任务', 'GPT-6.1 Sol', 'provider:rec-codex', false],
      ['site · Coordinator', 'glm-5.3', null, true],
    ]);
  });
});
