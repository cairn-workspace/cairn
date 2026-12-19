import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { FrequentModelsCard } from '../src/resources/frequent-models-card.js';

function renderFrequentEmpty(): string {
  const tree: ReactNode = createElement(I18nProvider, {
    initialLocale: 'zh',
    children: createElement(FrequentModelsCard, {
      models: [],
      options: [],
      onChange: () => {},
    }),
  });
  return renderToStaticMarkup(tree);
}

describe('Settings → Model polish (S6)', () => {
  it('renders empty FrequentModelsCard as a single plain line without a bordered card box', () => {
    const html = renderFrequentEmpty();
    expect(html).toContain('data-testid="frequent-models-empty"');
    expect(html).not.toContain('data-slot="card"');
    expect(html).not.toContain('data-slot="empty"');
  });
});
