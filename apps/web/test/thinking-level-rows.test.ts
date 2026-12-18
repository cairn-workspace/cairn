import { DEFAULT_DEVIN_MODELS, type ModelSource, type TopModel } from '@cairn/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { toModelOptions } from '../src/api/mappers.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { FrequentModelsCard } from '../src/resources/frequent-models-card.js';
import { ThinkingLevelSelect } from '../src/resources/thinking-level-select.js';

const sources: ModelSource[] = [
  {
    runtime: 'devin',
    installed: true,
    hostname: 'mac',
    machineId: 'm1',
    models: [...DEFAULT_DEVIN_MODELS],
  },
  {
    runtime: 'claude-code',
    installed: true,
    hostname: 'mac',
    machineId: 'm1',
    models: [{ id: 'claude-haiku-4-5', name: 'claude-haiku-4-5', thinkingLevels: [] }],
  },
  {
    runtime: 'antigravity',
    installed: true,
    hostname: 'mac',
    machineId: 'm1',
    models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', thinkingLevels: [] }],
  },
];

const models: TopModel[] = [
  { provider: 'devin', modelId: 'swe-2-high', thinkingLevel: null },
  { provider: 'claude-code', modelId: 'claude-haiku-4-5', thinkingLevel: 'high' },
  { provider: 'antigravity', modelId: 'claude-sonnet-4-6', thinkingLevel: null },
];

function rows(): string[] {
  const html = renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'en',
      children: createElement(FrequentModelsCard, {
        models,
        options: toModelOptions(sources),
        onChange: () => {},
      }),
    }),
  );
  return html.split('data-testid="frequent-model-row"').slice(1);
}

describe('frequently used model rows', () => {
  test("SWE-2 offers its thinking levels under its own mark with the default it resolves to; a model without a real choice shows nothing there; a model keeps its own mark whatever runs it", () => {
    const [swe, haiku, antigravity] = rows();
    expect(swe).toContain('aria-label="SWE-2 thinking level"');
    expect(swe).toContain('data-slot="select-trigger"');
    expect(swe).toContain('Default (High)');
    expect(swe).toContain('data-model-family="swe"');
    for (const row of [haiku, antigravity]) {
      expect(row).not.toContain('data-slot="select-trigger"');
      expect(row).not.toMatch(/Fixed|不可调|Default/);
    }
    expect(antigravity).toContain('data-model-family="claude"');
    expect(antigravity).toContain('Antigravity');
  });

  test('renders sortable drag grips only when at least two models exist', () => {
    const three = rows();
    for (const row of three) {
      expect(row).toContain('data-testid="frequent-model-drag-grip"');
      expect(row).toContain('aria-roledescription="sortable"');
      expect(row).not.toContain('sortable-move-');
    }
    const singleHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(FrequentModelsCard, {
          models: [models[0]!],
          options: toModelOptions(sources),
          onChange: () => {},
        }),
      }),
    );
    expect(singleHtml).not.toContain('data-testid="frequent-model-drag-grip"');
  });

  test('a model reported by two sources borrows effort levels from the one that declares them', () => {
    // Same model: a configured pi provider omits capability, the OAR harness
    // reports low/high/max. The frequent-model row must not show a dead "—".
    const shared: ModelSource[] = [
      {
        runtime: 'pi',
        provider: 'opencode-go',
        installed: true,
        hostname: 'mac',
        machineId: 'm1',
        models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
      },
      {
        runtime: 'opencode',
        installed: true,
        hostname: 'mac',
        machineId: 'm1',
        models: [
          {
            id: 'opencode-go/deepseek-v4.1-flash',
            name: 'DeepSeek V4.1 Flash',
            thinkingLevels: ['low', 'high', 'max'],
          },
        ],
      },
    ];
    const option = toModelOptions(shared).find(
      (o) => o.provider === 'opencode-go' && o.modelId === 'deepseek-v4.1-flash',
    );
    expect(option?.thinkingLevels).toEqual(['low', 'high', 'max']);
  });

  test('a selector whose only level is the default it resolves to is not rendered', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(ThinkingLevelSelect, {
          levels: ['medium'],
          resolvesTo: 'medium',
          value: null,
          onChange: () => {},
          label: 'one choice',
          className: '',
        }),
      }),
    );
    expect(html).toBe('');
  });

  test('SortableList wraps DndContext outside the row list and the rows carry no divider lines in SettingsCard', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(FrequentModelsCard, {
          models,
          options: toModelOptions(sources),
          onChange: () => {},
        }),
      }),
    );
    expect(html).toContain('data-slot="card"');
    expect(html).toMatch(
      /data-slot="card"[^>]*><div class="min-w-0"><div class="flex flex-col">/,
    );
    expect(html).not.toContain('divide-y');
  });
});
