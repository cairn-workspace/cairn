import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { TurnFailureCard } from '../src/coordinator/turn-failure.js';
import { I18nProvider } from '../src/i18n/provider.js';

function card(retrying: boolean): string {
  const inner = createElement(TurnFailureCard, {
    error: { message: 'an unexpected problem' },
    onRetry: () => {},
    retrying,
    onDismiss: () => {},
  });
  return renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(I18nProvider, { initialLocale: 'zh', children: inner })),
  );
}

describe('a Retry press shows its pending state in the same render', () => {
  test('the idle card offers Retry and nothing is pending', () => {
    const html = card(false);
    expect(html).toContain('data-testid="chief-turn-retry"');
    expect(html).toContain('重试');
    expect(html).not.toContain('data-pending');
  });

  test('the pressed card is busy, disabled and says Retrying', () => {
    const html = card(true);
    expect(html).toContain('data-testid="chief-turn-retry"');
    expect(html).toContain('data-pending="true"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('disabled');
    expect(html).toContain('重试中');
  });
});
