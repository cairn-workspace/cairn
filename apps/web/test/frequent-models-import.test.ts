import type { ModelSource, ProviderRecord, TopModel } from '@cairn/shared';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { browserProviders, staleRowState } from '../src/components/model-browser-data.js';
import type { ModelOption } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  addableModelOptions,
  FrequentModelsCard,
  mergeImportedModels,
  toConfiguredImportOptions,
  undoImportedModels,
} from '../src/resources/frequent-models-card.js';
import type { AccountHost } from '../src/api/runner-accounts.js';
import { listedProviders } from '../src/resources/listed-providers.js';

const SOURCES: ModelSource[] = [
  {
    runtime: 'pi',
    provider: 'relay-a',
    providerLabel: 'Relay A',
    installed: true,
    hostname: 'host-1',
    runnable: true,
    models: [
      { id: 'glm-5.3', name: 'GLM-5.3' },
      { id: 'qwen-3', name: 'Qwen 3' },
      { id: 'dead-model', name: 'Dead Model', liveness: 'dead' },
    ],
  },
  {
    runtime: 'pi',
    provider: 'empty-provider',
    providerLabel: 'Empty Provider',
    installed: true,
    hostname: 'host-1',
    runnable: true,
    models: [],
  },
  {
    runtime: 'pi',
    provider: 'disabled-provider',
    providerLabel: 'Disabled Provider',
    installed: true,
    hostname: 'host-1',
    runnable: false,
    models: [{ id: 'hidden-model', name: 'Hidden Model' }],
  },
  {
    runtime: 'claude-code',
    installed: true,
    hostname: 'host-1',
    machineId: 'm1',
    auth: { state: 'not-logged-in' },
    models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
  },
  {
    runtime: 'antigravity',
    installed: false,
    hostname: 'host-1',
    machineId: 'm1',
    models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
  },
  {
    runtime: 'codex',
    installed: true,
    hostname: 'host-1',
    machineId: 'm1',
    account: { id: 'acc-1', state: 'signed-out' },
    models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
  },
  {
    runtime: 'devin',
    installed: true,
    hostname: 'host-1',
    machineId: 'm1',
    runnable: true,
    models: [
      { id: 'swe-2-1-medium', name: 'SWE-2.1' },
      { id: 'swe-2-flash-medium', name: 'SWE-2 Flash' },
    ],
  },
  {
    runtime: 'devin',
    installed: true,
    hostname: 'host-2',
    machineId: 'm2',
    runnable: true,
    models: [
      { id: 'swe-2-1-medium', name: 'SWE-2.1' },
      {
        id: 'swe-future',
        name: 'SWE Future',
        updateRequired: { runtime: 'Devin', current: '1.0.0', required: '2.0.0' },
      },
    ],
  },
];

const RELAY_A: ProviderRecord = {
  kind: 'custom',
  id: 'prov-relay-a',
  providerId: 'relay-a',
  label: 'Relay A',
  baseUrl: 'https://relay.example.invalid/v1',
  api: 'openai-completions',
  authHeader: true,
  compat: { supportsDeveloperRole: false },
  models: [],
  createdBy: 'u-test',
  createdAt: 1,
  updatedAt: 1,
};

const DEVIN_RUNNER: AccountHost = {
  id: 'm-runner',
  name: 'runner',
  kind: 'local',
  online: true,
  lastSeenAt: 0,
  accounts: {
    devin: {
      activeAccountId: 'devin-1',
      accounts: [{ id: 'devin-1', label: 'owner@example.com', state: 'signed-in', paused: false }],
    },
  },
};
const { subscriptions, keys } = listedProviders({
  hosts: [DEVIN_RUNNER],
  providers: [RELAY_A],
  order: null,
});
const LISTED = [...subscriptions, ...keys];

const providersOf = (addable: readonly ModelOption[]) =>
  browserProviders({
    options: addable,
    rowState: staleRowState((source) => source),
    listed: LISTED,
  })
    .map((provider) => ({
      key: provider.key,
      label: provider.label,
      ids: [...provider.shown, ...provider.folded].map((row) => row.option.modelId),
    }))
    .filter((provider) => provider.ids.length > 0);

const inApp = (node: ReactNode) =>
  renderToStaticMarkup(createElement(I18nProvider, { initialLocale: 'zh', children: node }));

describe('frequent models import by provider', () => {
  test('only configured and logged-in providers with addable models > 0 are listed', () => {
    const options = toConfiguredImportOptions(SOURCES);
    const existing: TopModel[] = [
      { provider: 'relay-a', modelId: 'glm-5.3', thinkingLevel: 'high' },
    ];
    const addable = addableModelOptions(existing, options);

    expect(providersOf(addable)).toEqual([
      { key: 'account:devin', label: 'Devin', ids: ['swe-2-1-medium', 'swe-2-flash-medium'] },
      { key: 'provider:prov-relay-a', label: 'Relay A', ids: ['qwen-3'] },
    ]);
  });

  test('drops a provider once all of its usable models are already in frequent models', () => {
    const options = toConfiguredImportOptions(SOURCES);
    const existing: TopModel[] = [
      { provider: 'relay-a', modelId: 'glm-5.3', thinkingLevel: 'high' },
      { provider: 'relay-a', modelId: 'qwen-3', thinkingLevel: null },
    ];
    expect(providersOf(addableModelOptions(existing, options)).map((g) => g.label)).toEqual([
      'Devin',
    ]);
  });

  test('merges imported models with deduplication while preserving existing order and thinking levels', () => {
    const options = toConfiguredImportOptions(SOURCES);
    const existing: TopModel[] = [
      { provider: 'relay-a', modelId: 'glm-5.3', thinkingLevel: 'high' },
    ];
    const relayAndDevin = [...options, ...options];
    const { next, added } = mergeImportedModels(existing, relayAndDevin);

    expect(next).toEqual([
      { provider: 'relay-a', modelId: 'glm-5.3', thinkingLevel: 'high' },
      { provider: 'relay-a', modelId: 'qwen-3', thinkingLevel: null },
      { provider: 'devin', modelId: 'swe-2-1-medium', thinkingLevel: null },
      { provider: 'devin', modelId: 'swe-2-flash-medium', thinkingLevel: null },
    ]);
    expect(added).toEqual([
      { provider: 'relay-a', modelId: 'qwen-3', thinkingLevel: null },
      { provider: 'devin', modelId: 'swe-2-1-medium', thinkingLevel: null },
      { provider: 'devin', modelId: 'swe-2-flash-medium', thinkingLevel: null },
    ]);
  });

  test('treats a legacy pi entry as already listed for a named pi provider with the same modelId', () => {
    const options = toConfiguredImportOptions(SOURCES);
    const existing: TopModel[] = [
      { provider: 'pi', modelId: 'glm-5.3', thinkingLevel: 'medium' },
    ];
    const addable = addableModelOptions(existing, options);
    const relay = providersOf(addable).find((g) => g.key === 'provider:prov-relay-a');
    expect(relay?.ids).toEqual(['qwen-3']);

    const { next, added } = mergeImportedModels(existing, options.filter((o) => o.provider === 'relay-a'));
    expect(added).toEqual([{ provider: 'relay-a', modelId: 'qwen-3', thinkingLevel: null }]);
    expect(next).toEqual([
      { provider: 'pi', modelId: 'glm-5.3', thinkingLevel: 'medium' },
      { provider: 'relay-a', modelId: 'qwen-3', thinkingLevel: null },
    ]);
  });

  test('undo removes only the imported models and preserves pre-existing and later additions', () => {
    const imported: TopModel[] = [
      { provider: 'devin', modelId: 'swe-2-1-medium', thinkingLevel: null },
      { provider: 'devin', modelId: 'swe-2-flash-medium', thinkingLevel: null },
    ];
    const current: TopModel[] = [
      { provider: 'relay-a', modelId: 'glm-5.3', thinkingLevel: 'high' },
      ...imported,
      { provider: 'relay-a', modelId: 'qwen-3', thinkingLevel: 'low' },
    ];

    expect(undoImportedModels(current, imported)).toEqual([
      { provider: 'relay-a', modelId: 'glm-5.3', thinkingLevel: 'high' },
      { provider: 'relay-a', modelId: 'qwen-3', thinkingLevel: 'low' },
    ]);
  });

  test('one 添加模型 entry adds a model or a whole provider, and is off when nothing is addable', () => {
    const options = toConfiguredImportOptions(SOURCES);
    const withAddable = inApp(
      createElement(FrequentModelsCard, { models: [], options, onChange: () => {} }),
    );
    expect(withAddable).not.toContain('data-testid="frequent-models-import"');
    expect(withAddable).not.toContain('按服务商导入');
    expect(withAddable).toContain('data-testid="frequent-models-add"');
    expect(withAddable).not.toContain('data-variant="primary"');

    const allListed: TopModel[] = [
      { provider: 'relay-a', modelId: 'glm-5.3', thinkingLevel: null },
      { provider: 'relay-a', modelId: 'qwen-3', thinkingLevel: null },
      { provider: 'devin', modelId: 'swe-2-1-medium', thinkingLevel: null },
      { provider: 'devin', modelId: 'swe-2-flash-medium', thinkingLevel: null },
    ];
    const noneAddable = inApp(
      createElement(FrequentModelsCard, { models: allListed, options, onChange: () => {} }),
    );
    expect(noneAddable).toMatch(/data-testid="frequent-models-add"[^>]*disabled|disabled[^>]*data-testid="frequent-models-add"/);
  });

  test('preserves configured model sources whose installed flag is omitted such as pi API-key providers', () => {
    const withOmittedInstalled: ModelSource[] = JSON.parse(
      JSON.stringify([
        {
          runtime: 'pi',
          provider: 'anthropic-key',
          providerLabel: 'Claude token',
          hostname: 'host-1',
          models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
        },
        {
          runtime: 'antigravity',
          provider: 'antigravity',
          installed: false,
          hostname: 'host-1',
          auth: { state: 'not-logged-in' },
          models: [],
        },
      ]),
    ) as ModelSource[];
    expect(toConfiguredImportOptions(withOmittedInstalled).map((m) => m.provider)).toEqual(['anthropic-key']);
  });
});
