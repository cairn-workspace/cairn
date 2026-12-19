import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, it } from 'vitest';
import { DetailsLinks } from '../src/board/details-links.js';
import { DRAWER_SECTION_PANE, drawerSectionOf, PhoneTabs } from '../src/board/phone-tabs.js';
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

it('PhoneTabs clears task query param when switching or resetting sections (#5592)', () => {
  const html = renderToStaticMarkup(
    h(
      MemoryRouter,
      { initialEntries: ['/app?task=task-42&pane=tasks&scenario=demo'] },
      h(I18nProvider, {
        initialLocale: 'zh',
        children: h(PhoneTabs, { pane: 'tasks', badge: 0, onSection: () => {} }),
      }),
    ),
  );
  const hrefOf = (testId: string) => {
    const tag = html.match(new RegExp(`<a[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? "";
    const match = tag.match(/href="([^"]*)"/);
    return match?.[1]?.replace(/&amp;/g, '&') ?? null;
  };
  expect(hrefOf('phone-tab-chat')).toBe('/app?scenario=demo');
  expect(hrefOf('phone-tab-tasks')).toBe('/app?pane=tasks&scenario=demo');
  expect(hrefOf('phone-tab-computer')).toBe('/app?pane=machines&scenario=demo');
  expect(hrefOf('phone-tab-memory')).toBe('/app?pane=memory&scenario=demo');
});
