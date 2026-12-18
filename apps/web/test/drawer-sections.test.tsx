import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { DetailsLinks } from '../src/board/details-links.js';
import { DRAWER_SECTION_PANE, drawerSectionOf } from '../src/board/phone-tabs.js';
import { I18nProvider } from '../src/i18n/provider.js';

it('the drawer has 详情, 电脑 and 记忆, and 成果 is a page of 详情', () => {
  expect(Object.keys(DRAWER_SECTION_PANE)).toEqual(['tasks', 'computer', 'memory']);
  expect(drawerSectionOf('made')).toBe('tasks');
  expect(drawerSectionOf('memory')).toBe('memory');
  expect(drawerSectionOf('trace' as never)).toBeNull();
});

it('详情 ends in 成果 with its count and 定时 rows', () => {
  const html = renderToStaticMarkup(
    h(I18nProvider, {
      initialLocale: 'zh',
      children: h(DetailsLinks, {
        made: { phase: 'ready', count: 2 },
        onOpenMade: () => {},
        onOpenSchedules: () => {},
      }),
    }),
  );
  expect(html).toContain('data-testid="details-row-made"');
  expect(html).toContain('成果');
  expect(html).toContain('>2<');
  expect(html).toContain('data-testid="details-row-schedules"');
});
