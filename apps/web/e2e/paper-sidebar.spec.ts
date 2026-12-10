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

test('L9: Rex geometry: 44px Coordinator entry, 32px rows on a 34px pitch, tile at x 20, label at x 48, 50px footer', async ({ page }) => {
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
      tileX: rect(first?.querySelector('[data-slot="sidebar-tile"]')).left - left,
      labelX: rect(first?.querySelector('span.truncate')).left - left,
      footer: rect(el.querySelector('[data-testid="sidebar-footer"]')).height,
    };
  }, listRows);
  expect(m).toEqual({ coordinator: 44, rowHeight: 32, pitch: 34, tileX: 20, labelX: 48, footer: 50 });
});

test('the top row folds the sidebar to the rail and the rail unfolds it', async ({ page }) => {
  await page.goto('/app?scenario=01');
  const aside = sidebar(page);
  await aside.getByRole('button', { name: '收起侧边栏' }).click();
  await expect(aside).toHaveAttribute('data-collapsed', 'true');
  await expect.poll(() => aside.evaluate((el) => el.getBoundingClientRect().width)).toBe(84);
  await aside.getByRole('button', { name: '展开侧边栏' }).click();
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

test('long project names truncate to one line without growing the row', async ({ page }) => {
  await page.goto('/app?scenario=board-repos');
  const m = await page
    .locator('[data-slot="sidebar-project-row"]')
    .first()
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
