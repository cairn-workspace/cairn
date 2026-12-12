import { expect, type Page, test } from '@playwright/test';
import { unfoldSidebar } from './helpers';

const sidebar = (page: Page) => page.getByRole('complementary').and(page.locator('.board-sidebar'));

const top = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => el.getBoundingClientRect().top);

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cairn-theme', 'light'));
});

test('L9: top row, Coordinator, projects and footer stack top to bottom in a --sidebar-w (240px) sidebar', async ({ page }) => {
  await page.goto('/app?scenario=01');
  const aside = sidebar(page);
  await expect(aside).toBeVisible();
  expect(await aside.evaluate((el) => el.getBoundingClientRect().width)).toBe(240);

  const team = page.getByTestId('team-row');
  await expect(team.getByTestId('brand-mark')).toHaveCount(0);
  await expect(team.locator('.sidebar-team-name')).toHaveClass(/\bsr-only\b/);
  const controls = [
    team.getByRole('button', { name: '收起侧边栏' }),
    team.getByRole('button', { name: '切换执行机' }),
    team.getByRole('button', { name: '搜索' }),
    team.getByRole('link', { name: '新建项目' }),
  ];
  const lefts: number[] = [];
  for (const control of controls) {
    await expect(control).toBeVisible();
    const box = await control.boundingBox();
    if (box === null) throw new Error('sidebar top control has no box');
    lefts.push(box.x);
  }
  expect([...lefts].sort((a, b) => a - b)).toEqual(lefts);

  const order = [
    await top(page, '[data-testid="team-row"]'),
    await aside.locator('[data-slot="sidebar-nav-row"]', { hasText: 'Coordinator' }).evaluate((el) => el.getBoundingClientRect().top),
    await top(page, 'aside [data-slot="sidebar-project-row"]'),
    await top(page, '[data-testid="sidebar-footer"]'),
  ];
  expect([...order].sort((a, b) => a - b)).toEqual(order);

  const userBottom = await page
    .getByTestId('sidebar-footer')
    .evaluate((el) => el.getBoundingClientRect().bottom);
  const asideBottom = await aside.evaluate((el) => el.getBoundingClientRect().bottom);
  expect(asideBottom - userBottom).toBeLessThanOrEqual(16);
});

test('L9: Rex geometry: the Coordinator and the projects are 32px rows on a 34px pitch, icon at x 20, label at x 48, 50px footer', async ({ page }) => {
  await page.goto('/app?scenario=sidebar-ref');
  const aside = sidebar(page);
  const listRows = '[data-testid="sidebar-projects-list"] [data-slot="sidebar-project-row"]';
  await expect(aside.locator(listRows).nth(1)).toBeVisible();
  const m = await aside.evaluate((el, selector) => {
    const left = el.getBoundingClientRect().left;
    const rect = (node: Element | null | undefined) => {
      if (node == null) throw new Error('sidebar part missing');
      return node.getBoundingClientRect();
    };
    const rows = [...el.querySelectorAll(selector)];
    const first = rows[0];
    return {
      coordinator: rect(el.querySelector('[data-slot="sidebar-nav-row"]')).height,
      rowHeight: rect(first).height,
      pitch: rect(rows[1]).top - rect(first).top,
      iconX: rect(first?.querySelector('[data-slot="sidebar-icon"]')).left - left,
      labelX: rect(first?.querySelector('span.truncate')).left - left,
      footer: rect(el.querySelector('[data-testid="sidebar-footer"]')).height,
    };
  }, listRows);
  expect(m).toEqual({ coordinator: 32, rowHeight: 32, pitch: 34, iconX: 20, labelX: 48, footer: 50 });
});

test('the top row folds the sidebar to the rail and the sheet title row unfolds it', async ({ page }) => {
  await page.goto('/app?scenario=01');
  const aside = sidebar(page);
  await aside.getByRole('button', { name: '收起侧边栏' }).click();
  await expect(aside).toHaveAttribute('data-collapsed', 'true');
  await expect.poll(() => aside.evaluate((el) => el.getBoundingClientRect().width)).toBe(84);
  await expect(aside.getByRole('button', { name: '展开侧边栏' })).toHaveCount(0);
  await page.getByTestId('home-c-pane-buttons').getByRole('button', { name: '展开侧边栏' }).click();
  await expect(aside).not.toHaveAttribute('data-collapsed', 'true');
  await expect.poll(() => aside.evaluate((el) => el.getBoundingClientRect().width)).toBe(240);
});

test('C53: a project row\'s ••• menu renames it in place', async ({ page }) => {
  await page.goto('/app?scenario=sidebar-ref');
  const row = sidebar(page).locator('[data-testid="sidebar-projects-list"] [data-slot="sidebar-project-row"]').first();
  const before = (await row.locator('span.truncate').textContent()) ?? '';
  await row.hover();
  await sidebar(page).getByTestId('sidebar-project-menu').first().click();
  await page.getByRole('menuitem', { name: '重命名' }).click();
  const field = sidebar(page).getByRole('textbox', { name: '项目名称' });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(before);
  await field.fill('renamed-in-place');
  await field.press('Enter');
  await expect(sidebar(page).locator('[data-testid="sidebar-projects-list"]')).toContainText('renamed-in-place');
});

test('`Coordinator` opens the home view and keeps the scenario', async ({ page }) => {
  await page.goto('/app?scenario=01');
  await sidebar(page).locator('[data-slot="sidebar-project-row"]').first().click();
  await expect(page).toHaveURL(/\/app\?scenario=01&project=/);
  const home = sidebar(page).locator('[data-slot="sidebar-nav-row"]', { hasText: 'Coordinator' });
  await expect(home).not.toHaveAttribute('aria-current');

  await home.click();
  await expect(page).toHaveURL(/\/app\?scenario=01$/);
  await expect(page.getByTestId('home-c')).toBeVisible();
  await expect(home).toHaveAttribute('aria-current', 'page');

  await page.reload();
  await expect(page.getByTestId('home-c')).toBeVisible();
});

test('L7: active row = the selection capsule (--select-fill under --select-edge)', async ({ page }) => {
  await page.goto('/app?scenario=01');
  await expect(
    page.locator('aside [data-slot="sidebar-nav-row"]').first(),
  ).toBeVisible();
  const m = await page.evaluate(() => {
    const row = document.querySelector('aside [data-slot="sidebar-nav-row"][aria-current="page"]');
    const main = document.querySelector('.board-sheet');
    if (!row || !main) throw new Error('active row missing');
    const cs = getComputedStyle(row);
    const tokenProbe = document.createElement('span');
    tokenProbe.style.backgroundColor = 'var(--select-fill)';
    tokenProbe.style.boxShadow = 'var(--select-edge)';
    document.body.append(tokenProbe);
    const probe = getComputedStyle(tokenProbe);
    const fill = probe.backgroundColor;
    const edge = probe.boxShadow;
    tokenProbe.remove();
    return {
      bg: cs.backgroundColor,
      fill,
      edge,
      sheet: getComputedStyle(main).backgroundColor,
      ring: cs.boxShadow,
    };
  });
  expect(m.bg).toBe(m.fill);
  expect(m.ring.endsWith(m.edge)).toBe(true);
});

test('L2 L3: project rows carry a neutral glyph, no colored tile and no count', async ({ page }) => {
  await page.goto('/app?scenario=board-repos');
  const rows = page.locator('[data-slot="sidebar-project-row"]');
  await expect(rows).toHaveCount(3);
  const probe = await rows.evaluateAll((els) =>
    els.map((el) => ({
      glyphColor: getComputedStyle(el.querySelector('[data-slot="project-glyph"]')!).color,
      tile: el.querySelector('.project-avatar') !== null,
      count: el.querySelector('[data-slot="sidebar-project-count"]') !== null,
    })),
  );
  expect(new Set(probe.map((r) => r.glyphColor)).size).toBe(1);
  expect(probe.some((r) => r.tile || r.count)).toBe(false);
});

// OWN-1: the toolbar glyphs match Rex's: each draws 10.5–12.5px tall (Rex 11–12pt) with one stroke width, all centred on
// the 25px corner line the traffic lights sit on.
test('V14 OWN-1: top-row glyphs draw 11–12px tall with one stroke, centred on the corner line', async ({ page }) => {
  await page.goto('/app?scenario=sidebar-ref');
  const glyphsLocator = page.getByTestId('team-row').locator('svg');
  await expect(glyphsLocator).toHaveCount(4);
  const glyphs = await glyphsLocator.evaluateAll((svgs) =>
    svgs.map((svg) => {
      const scale = svg.getBoundingClientRect().height / 24;
      let top = Infinity;
      let bottom = -Infinity;
      for (const part of svg.querySelectorAll<SVGGraphicsElement>('path, rect, circle, line, polyline')) {
        const box = part.getBBox();
        top = Math.min(top, box.y);
        bottom = Math.max(bottom, box.y + box.height);
      }
      // A calc() stroke computes as `calc(2.14286px)`: read the number inside.
      const stroke = Number(getComputedStyle(svg).strokeWidth.match(/[\d.]+/)?.[0] ?? Number.NaN) * scale;
      const rect = svg.getBoundingClientRect();
      return {
        name: svg.getAttribute('class')?.match(/lucide-([a-z-]+)/)?.[1] ?? '',
        height: Math.round(((bottom - top) * scale + stroke) * 100) / 100,
        stroke: Math.round(stroke * 100) / 100,
        centre: rect.top + rect.height / 2,
      };
    }),
  );
  expect(glyphs.length).toBeGreaterThanOrEqual(4);
  for (const glyph of glyphs) {
    expect(glyph.height, glyph.name).toBeGreaterThanOrEqual(10.5);
    expect(glyph.height, glyph.name).toBeLessThanOrEqual(12.5);
    expect(glyph.centre, glyph.name).toBe(25);
  }
  expect(new Set(glyphs.map((glyph) => glyph.stroke)).size).toBe(1);
});

test.describe('in the mac desktop window', () => {
  test.use({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36 CairnDesktop/mac',
  });

  // OWN-1: past the traffic lights (close centred at x 25), the toolbar glyphs sit where Rex's do: the sidebar toggle at
  // x 107, then the runner, search and + glyphs at x 156, 186 and 216 (Rex 106.75, 156, 186, 215.75).
  test('V14 OWN-1: top-row glyphs sit on Rex\'s x positions past the traffic lights', async ({ page }) => {
    await page.goto('/app?scenario=sidebar-ref');
    const glyphs = page.getByTestId('team-row').locator('svg');
    await expect(glyphs).toHaveCount(4);
    const centres = await glyphs
      .evaluateAll((svgs) => svgs.map((svg) => svg.getBoundingClientRect().left + svg.getBoundingClientRect().width / 2));
    expect(centres).toHaveLength(4);
    for (const [index, x] of [107, 156, 186, 216].entries()) expect(Math.abs((centres[index] ?? 0) - x)).toBeLessThanOrEqual(1);
  });
});

// OWN-3: every control in the sheet heads is rounded like the sidebar's own: an icon button is the sidebar's 28px plate
// with its 8px corner, a drawer tab is a labelled capsule in the selected sidebar row's material (V33, V38), and all of
// them centre on the corner line with the main pane title.
test('OWN-3: sheet-head controls are the sidebar plates and capsules, centred on the corner line', async ({ page }) => {
  await page.goto('/app?scenario=sidebar-ref&pane=tasks');
  await expect(page.locator('aside.side-panel').getByRole('tab')).toHaveCount(3);
  const geometry = await page.evaluate(() => {
    const box = (el: Element | null) => {
      if (el === null) return null;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        width: rect.width,
        height: rect.height,
        centre: rect.top + rect.height / 2,
        radius: style.borderTopLeftRadius,
        material: [style.backgroundColor, style.boxShadow],
      };
    };
    const tabs = [...document.querySelectorAll('aside.side-panel [role="tab"]')];
    return {
      sidebar: box(document.querySelector('[data-testid="team-row"] [data-testid="sidebar-toggle"]')),
      plates: ['drawer-toggle', 'side-panel-close'].map((id) => box(document.querySelector(`[data-testid="${id}"]`))),
      tabs: tabs.map(box),
      selected: box(tabs.find((tab) => tab.getAttribute('aria-selected') === 'true') ?? null),
      row: box(document.querySelector('.board-sidebar [aria-current="page"]')),
      title: box(document.querySelector('[data-testid="home-c"] h1'))?.centre ?? null,
    };
  });
  expect(geometry.sidebar).not.toBeNull();
  for (const plate of geometry.plates) {
    expect(plate).toMatchObject({
      width: geometry.sidebar?.width,
      height: geometry.sidebar?.height,
      radius: geometry.sidebar?.radius,
      centre: 25,
    });
  }
  expect(geometry.tabs.map((tab) => tab?.centre)).toEqual([25, 25, 25]);
  for (const tab of geometry.tabs) expect(tab?.radius).toBe(geometry.row?.radius);
  if (geometry.title !== null) expect(geometry.title).toBe(25);
  expect(geometry.selected?.material).toEqual(geometry.row?.material);
});

// OWN-2: a row draws its icon as the bare glyph in the row's ink. Every box between the glyph and the row it sits in
// paints nothing: no fill, no edge, no shadow (a tile there reads as a shell inside a shell).
const platesAroundGlyphs = async (page: Page, rowSelector: string) => {
  await expect(page.locator(rowSelector).first()).toBeVisible();
  return page.locator(rowSelector).evaluateAll((rows) =>
    rows.flatMap((row) =>
      [...row.querySelectorAll('svg')].flatMap((svg) => {
        const plates: string[] = [];
        for (let box = svg.parentElement; box !== null && box !== row; box = box.parentElement) {
          const style = getComputedStyle(box);
          const filled = style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent';
          if (filled || style.boxShadow !== 'none' || Number.parseFloat(style.borderTopWidth) > 0)
            plates.push(`${row.textContent?.trim().slice(0, 24)}: ${style.backgroundColor} / ${style.boxShadow}`);
        }
        return plates;
      }),
    ),
  );
};

test('V14 OWN-2: row icons are bare glyphs, with no tile around them in the sidebar, the rail, the runner menu or the settings nav', async ({
  page,
}) => {
  await page.goto('/app?scenario=sidebar-ref');
  const aside = sidebar(page);
  await expect(aside.locator('[data-slot="sidebar-project-row"]').first()).toBeVisible();
  expect(await platesAroundGlyphs(page, '.board-sidebar [data-slot="sidebar-nav-row"]')).toEqual([]);
  expect(await platesAroundGlyphs(page, '.board-sidebar [data-slot="sidebar-project-row"]')).toEqual([]);
  // The Coordinator's spiral in the chat header's title is bare too.
  expect(await platesAroundGlyphs(page, '[data-testid="home-c"] h1')).toEqual([]);

  await aside.getByTestId('sidebar-place-switcher').click();
  await expect(page.getByTestId('sidebar-place-menu')).toBeVisible();
  expect(await platesAroundGlyphs(page, '[data-testid="sidebar-place-menu"] [role="menuitem"]')).toEqual([]);
  await page.keyboard.press('Escape');

  await aside.getByRole('button', { name: '收起侧边栏' }).click();
  await expect(aside).toHaveAttribute('data-collapsed', 'true');
  expect(await platesAroundGlyphs(page, '.board-sidebar nav [data-slot="sidebar-nav-row"], .board-sidebar nav [data-slot="sidebar-project-row"]')).toEqual([]);

  await page.goto('/app/settings/account?scenario=sidebar-ref');
  await expect(page.locator('[data-slot="settings-nav-row"]').first()).toBeVisible();
  expect(await platesAroundGlyphs(page, '[data-slot="settings-nav-row"]')).toEqual([]);
});

test('long project names truncate to one line without growing the row', async ({ page }) => {
  await page.goto('/app?scenario=board-repos');
  const firstRow = page.locator('[data-slot="sidebar-project-row"]').first();
  await expect(firstRow).toBeVisible();
  const m = await firstRow
    .evaluate((row) => {
      const label = row.querySelector('span.truncate') as HTMLElement;
      const before = row.getBoundingClientRect().height;
      label.textContent = '一个非常非常非常长的项目名字用来压测侧栏截断行为-with-latin-tail';
      return {
        overflow: label.scrollWidth > label.clientWidth,
        ellipsis: getComputedStyle(label).textOverflow,
        before,
        after: row.getBoundingClientRect().height,
      };
    });
  expect(m.overflow).toBe(true);
  expect(m.ellipsis).toBe('ellipsis');
  expect(m.after).toBe(m.before);
});

test('collapsed folds to the 84px rail; its Coordinator tile opens home and the edge unfolds it', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cairn.sidebar-collapsed', '1'));
  await page.goto('/app?scenario=01');
  const aside = sidebar(page);
  await expect(aside).toHaveAttribute('data-collapsed', 'true');
  await expect.poll(() => aside.evaluate((el) => el.getBoundingClientRect().width)).toBe(84);
  await expect(aside.getByTestId('sidebar-search-btn')).toHaveCount(0);

  await aside.locator('[data-slot="sidebar-project-row"]').first().click();
  await expect(page).toHaveURL(/\/app\?scenario=01&project=/);
  const home = aside.getByRole('button', { name: 'Coordinator', exact: true });
  await expect(home).not.toHaveAttribute('aria-current');
  await home.click();
  await expect(page).toHaveURL(/\/app\?scenario=01$/);
  await expect(page.getByTestId('home-c')).toBeVisible();
  await expect(home).toHaveAttribute('aria-current', 'page');
  await expect(aside).toHaveAttribute('data-collapsed', 'true');

  await unfoldSidebar(page);
  await expect.poll(() => aside.evaluate((el) => el.getBoundingClientRect().width)).toBe(240);
});
