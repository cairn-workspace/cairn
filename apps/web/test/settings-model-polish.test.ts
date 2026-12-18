import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { FrequentModelsCard } from '../src/resources/frequent-models-card.js';

const WEB_ROOT = join(import.meta.dirname, '..');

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

  it('allows narrow 390px Coordinator routing controls to wrap and model labels to shrink safely', () => {
    const routingSrc = readFileSync(join(WEB_ROOT, 'src/resources/routing-settings-page.tsx'), 'utf8');
    const pickerSrc = readFileSync(join(WEB_ROOT, 'src/components/settings/model-picker.tsx'), 'utf8');
    expect(routingSrc).toContain('flex min-w-0 flex-wrap items-center justify-end');
    const identitySrc = readFileSync(join(WEB_ROOT, 'src/components/model-identity.tsx'), 'utf8');
    expect(pickerSrc).not.toContain('flex-none truncate');
    expect(pickerSrc).toContain('<ModelIdentity');
    expect(pickerSrc).toContain('className="max-w-full"');
    expect(identitySrc).toContain("'min-w-0 truncate'");
  });
});
