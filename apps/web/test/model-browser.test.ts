import type { TopModel } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, describe, expect, test } from 'vitest';
import { toModelOptions } from '../src/api/mappers.js';
import { type BrowserNav, ModelBrowser } from '../src/components/model-browser.js';
import { staleRowState } from '../src/components/model-browser-data.js';
import { modelNameFor } from '../src/components/model-name.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { MODEL_CATALOG_RESOURCES } from '../src/fixtures/model-catalog.js';
import { loadScenarioFixtures } from '../src/fixtures/scenario.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { ProvidersSection } from '../src/resources/providers-page.js';

const OPTIONS = toModelOptions(MODEL_CATALOG_RESOURCES.providerSources);

const nav = (query = ''): BrowserNav => ({
  column: 'provider',
  setColumn: () => undefined,
  query,
  setQuery: () => undefined,
  escape: () => false,
  reset: () => undefined,
});

const t = (source: string) => source;

function inCatalogFixture(node: ReactNode) {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(QueryClientProvider, {
        client: new QueryClient(),
        children: createElement(MemoryRouter, {
          initialEntries: ['/app/settings/routing?scenario=model-catalog'],
          children: createElement(TooltipProvider, null, node),
        }),
      }),
    }),
  );
}

const CURRENT = { provider: 'antigravity', modelId: 'gemini-4-hydrogen' };

function renderPicker(query = '', pinned: readonly TopModel[] = MODEL_CATALOG_RESOURCES.topModels) {
  return inCatalogFixture(
    createElement(ModelBrowser, {
      catalog: { options: OPTIONS, pinned, current: CURRENT, rowState: staleRowState(t) },
      nav: nav(query),
      onPick: () => undefined,
      sheet: false,
      label: '模型',
    }),
  );
}

const testIds = (html: string, id: string) =>
  [...html.matchAll(new RegExp(`data-testid="${id}"`, 'g'))].length;

const textOf = (html: string, id: string) =>
  [...html.matchAll(new RegExp(`data-testid="${id}"[^>]*>(.*?)</button>`, 'g'))].map((m) =>
    (m[1] ?? '').replace(/<[^>]*>/g, '').trim(),
  );

const stripClass = (svg: string) => svg.replace(/ class="[^"]*"/g, '');

function pickerProviders(html: string) {
  return [
    ...html.matchAll(
      /data-testid="model-provider" data-provider-key="([^"]+)"[^>]*>(<svg.*?<\/svg>)<span[^>]*>([^<]*)<\/span>/g,
    ),
  ].map((m) => ({ key: m[1], name: m[3], mark: stripClass(m[2] ?? '') }));
}

function settingsProviders(html: string) {
  return [
    ...html.matchAll(
      /data-testid="provider-instance" data-instance-id="([^"]+)".*?p-px">(<svg.*?<\/svg>).*?title="([^"]*)"/g,
    ),
  ].map((m) => ({ key: m[1], name: m[3], mark: stripClass(m[2] ?? '') }));
}

describe('the one model picker', () => {
  beforeAll(async () => {
    await loadScenarioFixtures();
  });

  test('its provider column is the Settings → 模型 → 服务商 list: same rows, names, marks and order', () => {
    const settings = settingsProviders(inCatalogFixture(createElement(ProvidersSection)));
    expect(settings.map((row) => row.name)).toEqual([
      'Claude',
      'Codex',
      'Devin',
      'OpenCode',
      'Antigravity',
      'xAI',
      'GitHub Copilot',
      'CodeBuddy',
      'anthropic-ultra',
      'OpenCode Go',
      'Devin 订阅',
    ]);
    expect(pickerProviders(renderPicker())).toEqual(settings);
  });

  test('following the default, it opens on the provider of the model in use', () => {
    const html = inCatalogFixture(
      createElement(ModelBrowser, {
        catalog: {
          options: OPTIONS,
          pinned: MODEL_CATALOG_RESOURCES.topModels,
          current: null,
          inUse: { provider: 'codex', modelId: 'gpt-6.3-astra' },
          rowState: staleRowState(t),
        },
        nav: nav(),
        onPick: () => undefined,
        sheet: false,
        label: '模型',
      }),
    );
    expect(html).toMatch(/aria-selected="true"[^>]*data-provider-key="account:codex"/);
    expect(textOf(html, 'model-option')).toEqual(['GPT-6.3-Astra']);
  });

  test('a provider lists its frequent models first and folds the rest', () => {
    const html = renderPicker();
    expect(textOf(html, 'model-option')).toEqual([
      'Orchestrator (Neon)',
      'Gemini 4 Neon',
      'Gemini 4 Hydrogen',
    ]);
    expect(textOf(html, 'model-fold')).toEqual(['其他 2 个模型']);
  });

  test('a provider with no frequent model lists all of its models', () => {
    const html = renderPicker('', []);
    expect(textOf(html, 'model-option')).toHaveLength(5);
    expect(testIds(html, 'model-fold')).toBe(0);
  });

  test('a search lists matches from every provider, folded ones included, each with its provider', () => {
    const html = renderPicker('haiku');
    expect(testIds(html, 'model-providers')).toBe(0);
    expect(textOf(html, 'model-option')).toEqual([
      'Claude Haiku 5.5Claude',
      'Claude Haiku 5.5anthropic-ultra',
      'Claude Haiku 5.5OpenCode Go',
    ]);
  });

  test('models from a source Settings does not list stay out of the picker', () => {
    expect(renderPicker('M3.1')).toContain('data-testid="model-no-match"');
  });

  test('every row draws its model mark, Hunyuan included', () => {
    const html = renderPicker('hy4');
    expect(html).toMatch(/data-model="codebuddy\/hy4flash"[^>]*>.*?data-model-family="hunyuan"/);
  });

  test('codebuddy hy4flash-free is distinguished from hy4flash with a Free label even when raw catalog omits Free', () => {
    const rawOptions = toModelOptions([
      {
        runtime: 'codebuddy',
        provider: 'codebuddy',
        providerLabel: 'CodeBuddy',
        installed: true,
        runnable: true,
        hostname: 'tw-dev',
        models: [
          { id: 'hy4std', name: 'Hy4' },
          { id: 'hy4flash-free', name: 'Hy4 flash' },
          { id: 'hy4flash', name: 'Hy4 flash' },
        ],
      },
    ]);
    expect(rawOptions.map((o) => ({ id: o.modelId, name: o.modelName }))).toEqual([
      { id: 'hy4std', name: 'Hy4' },
      { id: 'hy4flash-free', name: 'Hy4 flash Free' },
      { id: 'hy4flash', name: 'Hy4 flash' },
    ]);

    const htmlAll = inCatalogFixture(
      createElement(ModelBrowser, {
        catalog: { options: rawOptions, pinned: [], current: null, rowState: staleRowState(t) },
        nav: nav('hy4'),
        onPick: () => undefined,
        sheet: false,
        label: '模型',
      }),
    );
    expect(textOf(htmlAll, 'model-option')).toEqual([
      'Hy4CodeBuddy',
      'Hy4 flash FreeCodeBuddy',
      'Hy4 flashCodeBuddy',
    ]);

    const htmlFree = inCatalogFixture(
      createElement(ModelBrowser, {
        catalog: { options: rawOptions, pinned: [], current: null, rowState: staleRowState(t) },
        nav: nav('free'),
        onPick: () => undefined,
        sheet: false,
        label: '模型',
      }),
    );
    expect(textOf(htmlFree, 'model-option')).toEqual(['Hy4 flash FreeCodeBuddy']);

    expect(
      modelNameFor({ provider: 'codebuddy', modelId: 'hy4flash-free', catalogName: 'Hy4 flash' }),
    ).toBe('Hy4 flash Free');
    expect(modelNameFor({ provider: 'codebuddy', modelId: 'hy4flash-free' })).toBe(
      'Hy4 flash Free',
    );
  });
});
