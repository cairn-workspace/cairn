import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, it } from 'vitest';
import { useComposerModel } from '../src/coordinator/composer-model-chip.js';
import { I18nProvider } from '../src/i18n/provider.js';

function Probe({ narrow }: { narrow: boolean }) {
  const parts = useComposerModel(
    { model: null, noModel: true, choose: () => {} },
    narrow,
    narrow ? undefined : { pill: true },
  );
  return h('div', null, parts.chip, parts.menuRow);
}

function render(narrow: boolean) {
  return renderToStaticMarkup(
    h(
      QueryClientProvider,
      { client: new QueryClient() },
      h(MemoryRouter, null, h(I18nProvider, { initialLocale: 'zh', children: h(Probe, { narrow }) })),
    ),
  );
}

it('with no model source the composer pill slot offers 接入模型来源 to Settings', () => {
  const html = render(false);
  expect(html).toContain('data-testid="composer-model-source"');
  expect(html).toContain('接入模型来源');
  expect(html).toContain('href="/app/settings/routing"');
});
