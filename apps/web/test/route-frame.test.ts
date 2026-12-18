import { type ComponentType, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { DelayedRouteFrame } from '../src/components/route-frame.js';
import { HOME_COMPOSER_CLS, SHEET, SHEET_ROW } from '../src/components/sheet.js';
import { I18nProvider } from '../src/i18n/provider.js';

function render(frame: ComponentType = DelayedRouteFrame): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, { initialLocale: 'zh', children: createElement(frame) }),
  );
}

describe('DelayedRouteFrame (A4)', () => {
  test('draws the loaded shell from the first frame without exposing a complementary landmark', () => {
    const html = render();
    expect(html).toContain('bg-(--surface-1)');
    expect(html).toContain('w-(--sidebar-w)');
    expect(html).toContain(`class="${SHEET_ROW}"`);
    expect(html).toContain(`${SHEET} flex-col`);
    expect(html).toContain('data-testid="route-loading-composer"');
    expect(html).toContain(HOME_COMPOSER_CLS);
    expect(html).not.toContain('border-r');
    expect(html).not.toContain('<aside');
    expect(html).not.toContain('role="complementary"');
  });
});
