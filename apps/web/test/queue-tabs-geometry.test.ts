import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { QueueTabs } from '../src/coordinator/queue-tabs.js';
import { I18nProvider } from '../src/i18n/provider.js';

describe('QueueTabs geometry above Liquid Glass composer', () => {
  test('renders a separate rounded card above the focused composer with no negative bottom tuck', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QueueTabs, {
          messages: [{ id: 'q1', text: '就用这个号可以吗', held: false, sending: false }],
        }),
      }),
    );
    expect(html).toContain('data-testid="chief-queue"');
    expect(html).toContain('mb-2');
    expect(html).toContain('rounded-(--radius-card)');
    expect(html).not.toContain('-mb-');
    expect(html).not.toContain('rounded-t-');
  });
});
