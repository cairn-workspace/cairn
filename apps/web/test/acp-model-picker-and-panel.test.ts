import type {
  MachineCapabilities,
  MachineVendorAccounts,
  ModelSource,
  RoutingRuleRecord,
  TeamRoutingSettings,
} from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { toModelOptions } from '../src/api/mappers.js';
import { buildRoleMatrixRows } from '../src/api/model-routing.js';
import { browserProviders, staleRowState } from '../src/components/model-browser-data.js';
import { ModelIdentity, SourceMark } from '../src/components/model-identity.js';
import { modelGroupName, vendorOfOption } from '../src/components/model-select-core.js';
import type { AccountHost } from '../src/api/runner-accounts.js';
import type { MachineRow } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { translate } from '../src/i18n/translate.js';
import { listedKeyOf, listedProviders, vendorListing } from '../src/resources/listed-providers.js';
import { RunnerRuntimesPanel } from '../src/resources/runner-runtimes-panel.js';

const t = (source: string, vars?: Record<string, string | number>) =>
  translate('zh', {}, source, vars);

describe('ACP model picker listings and RunnerRuntimesPanel status rendering', () => {
  test('identifies Doubao sources and each family in the account catalog', () => {
    const source: ModelSource = {
      runtime: 'acp',
      provider: 'acp:doubao',
      providerLabel: '豆包 (Doubao)',
      installed: true,
      hostname: 'mac',
      runnable: true,
      models: [],
    };
    expect(renderToStaticMarkup(createElement(vendorListing('doubao').Mark))).toContain('doubao.png');
    expect(renderToStaticMarkup(createElement(SourceMark, source))).toContain('doubao.png');
    const models = {
      '9': 'doubao',
      'seed-2-2-preview': 'doubao',
      '5': 'doubao',
      'person-kimi-k3-1-pro-highspeed-261111': 'moonshot',
      'person-glm-5-4': 'zhipu',
      'person-step-5': 'stepfun',
      'person-mimo-v2-6-flash': 'mimo',
      'person-qwen4-max': 'qwen',
      'person-deepseek-v4-1-flash-261017': 'deepseek',
      'person-minimax-m4': 'minimax',
    };
    for (const [modelId, family] of Object.entries(models)) {
      const html = renderToStaticMarkup(
        createElement(ModelIdentity, { model: { modelId, provider: 'acp:doubao' }, mark: true }),
      );
      expect(html, modelId).toContain(`data-model-family="${family}"`);
      if (family === 'doubao') expect(html).toContain('doubao.png');
    }
    expect(
      renderToStaticMarkup(
        createElement(ModelIdentity, { model: { modelId: '9', provider: 'acp:other' } }),
      ),
    ).not.toContain('doubao.png');
  });

  test('groups ACP sources into listedProviders, listedKeyOf, browserProviders, and modelGroupName', () => {
    const acpSource: ModelSource = {
      runtime: 'acp',
      provider: 'acp:other-agent',
      providerLabel: 'Other Agent',
      installed: true,
      runnable: true,
      hostname: 'mbp',
      machineId: 'm-1',
      models: [
        {
          id: 'other-model',
          name: 'Other Model',
          thinkingLevels: ['low', 'medium', 'high'],
          thinkingDefault: 'medium',
        },
      ],
    };
    const options = toModelOptions([acpSource]);
    expect(options).toHaveLength(1);
    const option = options[0]!;
    expect(modelGroupName(option)).toBe('Other Agent');
    const [doubao] = toModelOptions([{ ...acpSource, provider: 'acp:doubao', providerLabel: '豆包 (Doubao)' }]);
    expect(modelGroupName(doubao!)).toBe('豆包');

    const { subscriptions, keys, acps } = listedProviders({
      hosts: [],
      providers: [],
      order: null,
      acpSources: [acpSource],
    });
    expect(acps).toHaveLength(1);
    expect(acps[0]).toMatchObject({
      kind: 'acp',
      key: 'acp:other-agent',
      provider: 'acp:other-agent',
      agentId: 'other-agent',
      name: 'Other Agent',
    });
    const listed = [...subscriptions, ...keys, ...acps];
    expect(listedKeyOf(option, listed)).toBe('acp:other-agent');

    const panes = browserProviders({
      options,
      rowState: staleRowState(t),
      listed,
    });
    const pane = panes.find((p) => p.key === 'acp:other-agent');
    expect(pane).toBeDefined();
    expect(pane?.label).toBe('Other Agent');
    expect(pane?.shown[0]?.label).toBe('Other Model');
  });

  test('renders auto-detected badge, versioned availability, and auth failure labels on RunnerRuntimesPanel', () => {
    const capabilities: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      acp: {
        agents: [
          {
            id: 'doubao',
            name: '豆包 (Doubao)',
            status: 'available',
            source: 'auto',
            version: '1.2.0',
          },
          {
            id: 'claude-agent-acp',
            name: 'Claude Agent',
            status: 'unavailable',
            source: 'config',
            authState: 'not_logged_in',
            error: 'run claude login',
          },
          {
            id: 'custom-acp',
            name: 'Custom ACP',
            status: 'unavailable',
            source: 'config',
            authState: 'keychain_locked',
            error: 'security unlock-keychain',
          },
        ],
      },
    };
    const machine: MachineRow = {
      id: 'm-acp-panel',
      kind: 'remote',
      displayName: 'runner-win',
      registeredName: 'runner-win',
      online: true,
      enabledRuntimes: ['acp'],
      capabilities: capabilities as NonNullable<MachineRow['capabilities']>,
    };

    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, {
        client: new QueryClient(),
        children: createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(RunnerRuntimesPanel, { machine, online: true }),
        }),
      }),
    );

    expect(html).toContain('doubao.png');
    expect(html).toContain('自动探测');
    expect(html).toContain('可用 · v1.2.0');
    expect(html).toContain('需要登录');
    expect(html).toContain('需要解锁钥匙串');
    expect(html).toContain('title="run claude login"');
    expect(html).toContain('title="security unlock-keychain"');
  });

  test('buildRoleMatrixRows marks available ACP routing rules as healthy without false replacement warning', () => {
    const options = toModelOptions([
      {
        runtime: 'acp',
        provider: 'acp:doubao',
        providerLabel: '豆包 (Doubao)',
        installed: true,
        runnable: true,
        hostname: 'mbp',
        machineId: 'm-1',
        models: [
          {
            id: 'doubao-seed-2.0',
            name: 'Doubao Seed 2.0',
            thinkingLevels: ['low', 'medium', 'high'],
            thinkingDefault: 'medium',
          },
        ],
      },
    ]);
    const rule: RoutingRuleRecord = {
      id: 'rule-coordinator-acp',
      teamId: 't-1',
      use: 'coordinator',
      provider: 'acp:doubao',
      modelId: 'doubao-seed-2.0',
      thinkingLevel: null,
      machineId: null,
      requiredCapabilities: null,
      seededFromAgentId: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const settings: TeamRoutingSettings = {
      rules: [rule],
      policies: [],
      ruleIssues: [],
    };

    const availableRows = buildRoleMatrixRows({ settings, targets: [], options });
    expect(availableRows).toHaveLength(1);
    expect(availableRows[0]).toMatchObject({
      use: 'coordinator',
      unavailable: false,
      suggestedReplacement: null,
    });
    expect(availableRows[0]?.matchedOption?.modelId).toBe('doubao-seed-2.0');

    const missingRows = buildRoleMatrixRows({ settings, targets: [], options: [] });
    expect(missingRows).toHaveLength(1);
    expect(missingRows[0]?.unavailable).toBe(true);
  });
});

describe('Doubao subscription across Settings and pickers', () => {
  const source: ModelSource = {
    installed: true,
    runnable: true,
    runtime: 'acp',
    provider: 'acp:doubao',
    providerLabel: '豆包 (Doubao)',
    hostname: 'mac',
    machineId: 'mac',
    models: [
      {
        id: '9',
        name: 'Auto',
        thinkingLevels: ['low', 'medium', 'high'],
        thinkingDefault: 'medium',
      },
      {
        id: 'person-glm-5-4',
        name: 'GLM 5.4',
        thinkingLevels: ['low', 'high', 'max'],
        thinkingDefault: 'high',
      },
      {
        id: 'person-qwen4-max',
        name: 'Qwen 4 Max',
        thinkingLevels: ['low', 'high', 'xhigh'],
        thinkingDefault: 'high',
      },
    ],
  };
  const runner = (accounts: MachineVendorAccounts['accounts']): AccountHost => ({
    id: 'mac',
    name: 'mac',
    kind: 'local',
    online: true,
    lastSeenAt: 0,
    accounts: { doubao: { activeAccountId: accounts[0]?.id ?? null, accounts } },
  });
  const signedIn = runner([{ id: 'db', label: '豆包', state: 'signed-in', paused: false }]);
  const list = listedProviders({
    hosts: [signedIn],
    providers: [],
    order: null,
    acpSources: [source, source],
  });
  test('Settings lists Doubao once an account is added, as a vendor like every other', () => {
    expect(list.subscriptions.map((item) => item.key)).toEqual(['account:doubao']);
    expect(list.acps).toEqual([]);
    expect(renderToStaticMarkup(createElement(list.subscriptions[0]!.Mark))).toContain('doubao.png');
    const notAdded = listedProviders({
      hosts: [runner([])],
      providers: [],
      order: null,
      acpSources: [source],
    });
    expect(notAdded.subscriptions).toEqual([]);
    expect(notAdded.acps).toEqual([]);
  });
  test('a Doubao model belongs to the Doubao vendor', () => {
    for (const option of toModelOptions([source])) expect(vendorOfOption(option)).toBe('doubao');
  });
  test('pins sort first in the Doubao vendor pane', () => {
    const options = toModelOptions([source]);
    const [pane] = browserProviders({
      options,
      pinned: [options[1]!],
      listed: list.subscriptions,
      rowState: staleRowState(t),
    });
    expect(pane?.shown[0]?.label).toBe('GLM 5.4');
  });
  test('a duplicate model without effort cannot shadow the account catalog', () => {
    const partial = {
      ...source,
      machineId: 'partial',
      models: source.models.map(({ id, name }) => ({ id, name })),
    };
    for (const pair of [
      [partial, source],
      [source, partial],
    ]) {
      const options = toModelOptions(pair);
      expect(options).toHaveLength(source.models.length);
      for (const m of source.models) {
        expect(options.find((o) => o.modelId === m.id)).toMatchObject({
          machineId: 'mac',
          thinkingLevels: m.thinkingLevels,
          thinkingDefault: m.thinkingDefault,
          coordinatorThinkingLevels: m.thinkingLevels,
          coordinatorThinkingDefault: m.thinkingDefault,
        });
      }
    }
  });
});
