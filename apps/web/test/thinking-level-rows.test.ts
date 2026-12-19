import {
  DEFAULT_ANTIGRAVITY_MODELS,
  DEFAULT_DEVIN_MODELS,
  type ModelSource,
  type ModelSourceRuntime,
  modelSourceRuntimeSchema,
  type TopModel,
} from '@cairn/shared';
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
  test("SWE-2 offers its thinking levels under its own mark with the default it resolves to; a model its runtime offers no level for says who sets it; a model keeps its own mark whatever runs it", () => {
    const [swe, haiku, antigravity] = rows();
    expect(swe).toContain('aria-label="SWE-2 thinking level"');
    expect(swe).toContain('data-slot="select-trigger"');
    expect(swe).toContain('Default (High)');
    expect(swe).toContain('data-model-family="swe"');
    for (const row of [haiku, antigravity]) {
      expect(row).not.toContain('data-slot="select-trigger"');
    }
    expect(haiku).toContain('Thinking level set by Claude');
    expect(antigravity).toContain('Thinking level set by Antigravity');
    expect(antigravity).toContain('data-model-family="claude"');
  });

  test('every model row of every runtime shows a level selector or says why it has none, never a bare dash (C25)', () => {
    const providerOf = (runtime: ModelSourceRuntime) =>
      runtime === 'pi' ? 'opencode-go' : runtime === 'acp' ? 'acp:doubao' : runtime;
    const all: ModelSource[] = modelSourceRuntimeSchema.options.map((runtime) => ({
      runtime,
      ...(runtime === 'pi' || runtime === 'acp' ? { provider: providerOf(runtime) } : {}),
      installed: true,
      hostname: 'mac',
      machineId: 'm1',
      models: [
        { id: `${runtime}-levels`, name: 'Levels', thinkingLevels: ['low', 'high'] },
        { id: `${runtime}-none`, name: 'None' },
        { id: `${runtime}-unread`, name: 'Unread', thinkingUnknown: true },
        { id: `${runtime}-unsettable`, name: 'Unsettable', thinkingLevels: [], thinkingUnsettable: true },
      ],
    }));
    const options = toModelOptions(all);
    const listed: TopModel[] = options.map((option) => ({
      provider: option.provider,
      modelId: option.modelId,
      thinkingLevel: null,
    }));
    expect(listed).toHaveLength(modelSourceRuntimeSchema.options.length * 4);
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(FrequentModelsCard, { models: listed, options, onChange: () => {} }),
      }),
    );
    const rendered = html.split('data-testid="frequent-model-row"').slice(1);
    expect(rendered).toHaveLength(listed.length);
    for (const [index, row] of rendered.entries()) {
      const { modelId } = listed[index]!;
      expect(row, modelId).not.toContain('—');
      if (modelId.endsWith('-levels')) {
        expect(row, modelId).toContain('data-slot="select-trigger"');
      } else if (modelId.endsWith('-unread')) {
        expect(row, modelId).toMatch(/data-slot="thinking-level-fixed"[^>]*><span[^>]*>未读到强度档位</);
      } else if (modelId.endsWith('-unsettable')) {
        expect(row, modelId).toMatch(/data-slot="thinking-level-fixed"[^>]*><span[^>]*>Cairn 暂不能选它的强度</);
      } else {
        expect(row, modelId).toMatch(/data-slot="thinking-level-fixed"[^>]*><span[^>]*>强度由 [^<]+ 决定</);
      }
    }
  });

  test("Antigravity's Orchestrator rows say Cairn cannot set their thinking level, not that Antigravity decides it", () => {
    const orchestrators = DEFAULT_ANTIGRAVITY_MODELS.filter((model) => model.name.startsWith('Orchestrator'));
    expect(orchestrators.length).toBeGreaterThan(0);
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(FrequentModelsCard, {
          models: orchestrators.map((model) => ({ provider: 'antigravity', modelId: model.id, thinkingLevel: null })),
          options: toModelOptions([
            { runtime: 'antigravity', installed: true, hostname: 'mac', machineId: 'm1', models: orchestrators },
          ]),
          onChange: () => {},
        }),
      }),
    );
    const rendered = html.split('data-testid="frequent-model-row"').slice(1);
    expect(rendered).toHaveLength(orchestrators.length);
    for (const row of rendered) {
      expect(row).toContain("Cairn can&#x27;t set its thinking level yet");
      expect(row).not.toContain('Thinking level set by Antigravity');
    }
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

  test("a model offers only the levels its own runtime reports, never another runtime's menu for the same model", () => {
    const shared: ModelSource[] = [
      {
        runtime: 'opencode',
        provider: 'opencode',
        installed: true,
        hostname: 'mac',
        machineId: 'm1',
        models: [
          { id: 'opencode/step-5', name: 'Step 5', thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
        ],
      },
      {
        runtime: 'codebuddy',
        provider: 'codebuddy',
        installed: true,
        hostname: 'mac',
        machineId: 'm1',
        models: [{ id: 'step-5', name: 'Step-5' }],
      },
    ];
    const option = toModelOptions(shared).find((o) => o.provider === 'codebuddy');
    expect(option?.thinkingLevels).toBeUndefined();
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
