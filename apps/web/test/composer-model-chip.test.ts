import type { ConversationModel, ProviderRecord, TopModel } from '@cairn/shared';
import { expect, test } from 'vitest';
import { toModelOptions } from '../src/api/mappers.js';
import {
  conversationCatalog,
  modelNameOf,
  needsModelSource,
} from '../src/coordinator/model-pane-data.js';
import { browserProviders } from '../src/components/model-browser-data.js';
import type { ModelOption } from '../src/types/records.js';
import { translate } from '../src/i18n/translate.js';
import { teamListing } from '../src/resources/listed-providers.js';

const t = (source: string, vars?: Record<string, string | number>) =>
  translate('zh', {}, source, vars);

const option = (provider: string, modelId: string, modelName: string): ModelOption => ({
  runtime: 'pi',
  provider,
  providerLabel: provider === 'relay-a' ? 'Relay A' : 'Relay B',
  modelId,
  modelName,
});

const OPTIONS = [
  option('relay-a', 'glm-5', 'GLM-5'),
  option('relay-a', 'kimi-k3', 'Kimi K3'),
  option('relay-b', 'glm-5', 'GLM-5'),
  option('relay-b', 'qwen-4', 'Qwen 4'),
];

const FAVORITES: TopModel[] = [
  { provider: 'relay-a', modelId: 'kimi-k3', thinkingLevel: null },
  { provider: 'relay-b', modelId: 'qwen-4', thinkingLevel: null },
];

const NOW = new Date(2026, 10, 30, 12, 0).getTime();

const model = (overrides: Partial<ConversationModel> = {}): ConversationModel => ({
  choice: null,
  next: { provider: 'relay-a', modelId: 'kimi-k3' },
  projectDefault: { provider: 'relay-a', modelId: 'kimi-k3' },
  fromNextTurn: false,
  out: null,
  ...overrides,
});

const relay = (providerId: string, label: string): ProviderRecord => ({
  kind: 'custom',
  id: providerId,
  providerId,
  label,
  baseUrl: 'https://relay.example.invalid/v1',
  api: 'openai-completions',
  authHeader: true,
  compat: { supportsDeveloperRole: false },
  models: [],
  createdBy: 'u-test',
  createdAt: NOW,
  updatedAt: NOW,
});

const LISTED = [teamListing(relay('relay-a', 'Relay A')), teamListing(relay('relay-b', 'Relay B'))];

const panes = (m: ConversationModel, favorites: readonly TopModel[] = FAVORITES) =>
  browserProviders({
    ...conversationCatalog({ model: m, options: OPTIONS, favorites, t, now: NOW }),
    listed: LISTED,
  });

test('each provider lists its favourite models first and folds the rest behind one row', () => {
  expect(
    panes(model()).map((provider) => [
      provider.label,
      provider.shown.map((row) => row.label),
      provider.folded.map((row) => row.label),
    ]),
  ).toEqual([
    ['Relay A', ['Kimi K3'], ['GLM-5']],
    ['Relay B', ['Qwen 4'], ['GLM-5']],
  ]);
});

test('without favourites every model is listed and nothing is folded', () => {
  expect(
    panes(model(), []).map((provider) => [provider.label, provider.shown.map((row) => row.label)]),
  ).toEqual([
    ['Relay A', ['GLM-5', 'Kimi K3']],
    ['Relay B', ['GLM-5', 'Qwen 4']],
  ]);
});

test('a current model that is no favourite opens its fold and is marked', () => {
  const list = panes(
    model({ choice: { provider: 'relay-b', modelId: 'glm-5', thinkingLevel: null } }),
  );
  const relayB = list.find((provider) => provider.label === 'Relay B');
  expect(relayB?.holdsCurrent).toBe(true);
  expect(relayB?.foldStartsOpen).toBe(true);
  expect(relayB?.folded.map((row) => [row.label, row.current])).toEqual([['GLM-5', true]]);
  expect(list.find((provider) => provider.label === 'Relay A')?.holdsCurrent).toBe(false);
});

test('a provider out of quota stays in place, greyed, with every model unpickable and the time back', () => {
  const resumesAt = new Date(2026, 10, 30, 15, 0).getTime();
  const list = panes(
    model({
      out: {
        provider: 'relay-a',
        modelId: 'kimi-k3',
        wholeProvider: true,
        reason: 'quota',
        resumesAt,
      },
    }),
  );
  expect(list.map((provider) => provider.label)).toEqual(['Relay A', 'Relay B']);
  expect(list[0]?.outNote).toBe('额度用完 · 15:00 恢复');
  expect([...(list[0]?.shown ?? []), ...(list[0]?.folded ?? [])].every((row) => row.disabled)).toBe(
    true,
  );
  expect(list[1]?.outNote).toBeNull();
  expect(list[1]?.shown.every((row) => !row.disabled)).toBe(true);
});

test('a single rate-limited model greys only itself', () => {
  const list = panes(
    model({
      out: {
        provider: 'relay-b',
        modelId: 'qwen-4',
        wholeProvider: false,
        reason: 'rate_limit',
        resumesAt: null,
      },
    }),
  );
  expect(list[1]?.outNote).toBeNull();
  expect(list[1]?.shown.map((row) => [row.disabled, row.note])).toEqual([[true, '限流中']]);
  expect(list[0]?.shown.every((row) => !row.disabled)).toBe(true);
});

test('the chip names the provider only when two providers offer the same model name', () => {
  expect(modelNameOf({ provider: 'relay-a', modelId: 'kimi-k3' }, OPTIONS)).toBe('Kimi K3');
  expect(modelNameOf({ provider: 'relay-b', modelId: 'glm-5' }, OPTIONS)).toBe('GLM-5 · Relay B');
  expect(modelNameOf({ provider: 'gone', modelId: 'old-model' }, OPTIONS)).toBe('old-model');
});

test('a conversation whose stored model has no source left asks to connect one', () => {
  const stale = { noModel: false, model: model() };
  expect(needsModelSource(stale, [], true)).toBe(true);
  expect(needsModelSource(stale, [], false)).toBe(false);
  expect(needsModelSource(stale, OPTIONS, true)).toBe(false);
});

test('a runtime a runner reports but nobody added in providers offers no model', () => {
  const options = toModelOptions([
    {
      runtime: 'pi',
      provider: 'relay-a',
      providerLabel: 'Relay A',
      installed: true,
      hostname: 'box',
      models: [{ id: 'glm-5', name: 'GLM-5' }],
      runnable: true,
    },
    {
      runtime: 'devin',
      installed: true,
      hostname: 'box',
      models: [{ id: 'swe-2-high', name: 'SWE-2' }],
      runnable: false,
    },
  ]);
  expect(options.map((o) => `${o.provider}/${o.modelId}`)).toEqual(['relay-a/glm-5']);
});

test('a favourite whose provider is no longer added is not listed', () => {
  expect(
    browserProviders({
      ...conversationCatalog({
        model: model(),
        options: OPTIONS.filter((o) => o.provider === 'relay-a'),
        favorites: FAVORITES,
        t,
        now: NOW,
      }),
      listed: LISTED.slice(0, 1),
    }).map((provider) => [provider.label, provider.shown.map((row) => row.label)]),
  ).toEqual([['Relay A', ['Kimi K3']]]);
});
