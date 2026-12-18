import type { TopModel } from '@cairn/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { type BrowserNav, ModelBrowser } from '../src/components/model-browser.js';
import { browserProviders, staleRowState } from '../src/components/model-browser-data.js';
import type { ModelOption } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';

const option = (
  runtime: string,
  provider: string,
  providerLabel: string,
  modelId: string,
  modelName: string,
): ModelOption => ({ runtime, provider, providerLabel, modelId, modelName });

const OPTIONS: ModelOption[] = [
  option('codebuddy', 'codebuddy', 'CodeBuddy', 'hy4flash', 'Hy4 flash'),
  option('codebuddy', 'codebuddy', 'CodeBuddy', 'claude-opus-5', 'Claude Opus 5'),
  option('codebuddy', 'codebuddy', 'CodeBuddy', 'gpt-5.5', 'GPT-5.5'),
  ...Array.from({ length: 9 }, (_, i) =>
    option('opencode', 'opencode', 'OpenCode', `opencode/model-${i}`, `Model ${i}`),
  ),
];

const FAVORITES: TopModel[] = [{ provider: 'codebuddy', modelId: 'hy4flash', thinkingLevel: null }];

const nav = (query = ''): BrowserNav => ({
  column: 'provider',
  setColumn: () => undefined,
  query,
  setQuery: () => undefined,
  escape: () => false,
  reset: () => undefined,
});

const t = (source: string) => source;

function render(query = '', pinned: readonly TopModel[] = FAVORITES) {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(ModelBrowser, {
        providers: browserProviders({ options: OPTIONS, pinned, rowState: staleRowState(t) }),
        nav: nav(query),
        onPick: () => undefined,
        sheet: false,
        label: '模型',
      }),
    }),
  );
}

const testIds = (html: string, id: string) =>
  [...html.matchAll(new RegExp(`data-testid="${id}"`, 'g'))].length;

const textOf = (html: string, id: string) =>
  [...html.matchAll(new RegExp(`data-testid="${id}"[^>]*>(.*?)</button>`, 'g'))].map((m) =>
    (m[1] ?? '').replace(/<[^>]*>/g, '').trim(),
  );

describe('the one model picker', () => {
  test('lists providers on the left and the open provider on the right, frequent models first and the rest folded', () => {
    const html = render();
    expect(textOf(html, 'model-provider')).toEqual(['CodeBuddy3', 'OpenCode9']);
    expect(textOf(html, 'model-option')).toEqual(['Hy4 flash']);
    expect(textOf(html, 'model-fold')).toEqual(['其他 2 个模型']);
  });

  test('a provider with no frequent model lists all of its models', () => {
    const html = render('', []);
    expect(textOf(html, 'model-option')).toEqual(['Hy4 flash', 'Claude Opus 5', 'GPT-5.5']);
    expect(testIds(html, 'model-fold')).toBe(0);
  });

  test('a search lists matches from every provider, folded ones included, each with its provider', () => {
    const html = render('opus');
    expect(testIds(html, 'model-providers')).toBe(0);
    expect(textOf(html, 'model-option')).toEqual(['Claude Opus 5CodeBuddy']);
  });

  test('a long list opens with a search field over models and providers', () => {
    expect(testIds(render(), 'model-search')).toBe(1);
  });

  test('every row draws its model mark, Hunyuan included', () => {
    const html = render('', []);
    expect(html).toMatch(/data-model="codebuddy\/hy4flash"[^>]*>.*?data-model-family="hunyuan"/);
    expect(html).toMatch(/data-model="codebuddy\/claude-opus-5"[^>]*>.*?data-model-family="claude"/);
  });
});
