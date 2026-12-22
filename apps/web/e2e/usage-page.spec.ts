import { expect, type Page, test } from '@playwright/test';
import { mockLive } from './chief-home-mock';

const cell = (page: Page, date: string) =>
  page.locator(`[data-testid="usage-heatmap"] [data-day="${date}"]`);
const readout = (page: Page) => page.getByTestId('usage-readout');

const day = (date: string, coordinator: number, tasks: number, models: Record<string, number>) => ({
  date,
  coordinator,
  tasks,
  outside: 0,
  input: Math.round((coordinator + tasks) * 0.2),
  output: 0,
  cacheRead: Math.round((coordinator + tasks) * 0.8),
  cacheWrite: 0,
  models,
  projects: tasks > 0 ? { p1: tasks } : {},
  machines: {},
  todos: tasks > 0 ? ['todo-1'] : [],
  cost: null,
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
});

test.describe('live', () => {
  test.use({ timezoneId: 'Asia/Shanghai' });

  test('a full year of days: hover reads a day, a click scopes the rankings to it', async ({
    page,
  }) => {
    await page.clock.setFixedTime(new Date('2026-11-16T12:00:00Z'));
    const asked: URLSearchParams[] = [];
    await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
      if (path !== '/api/teams/t1/usage/daily') return undefined;
      asked.push(new URL(route.request().url()).searchParams);
      return json({
        days: [
          day('2026-11-15', 4000, 0, { 'cc/haiku': 4000 }),
          {
            ...day('2026-11-16', 612000, 248000, { 'cc/haiku': 612000, 'gw/big': 248000 }),
            outside: 100000,
          },
        ],
        models: [
          { key: 'cc/haiku', name: 'claude-haiku-5-5', provider: 'Claude Code' },
          { key: 'gw/big', name: 'Big Model', provider: 'Gateway' },
        ],
        projects: [{ id: 'p1', name: 'cairn' }],
        machines: [],
      });
    });
    await page.goto('/app/usage');
    await expect(page.getByRole('dialog', { name: 'Usage' })).toBeVisible();
    await expect.poll(() => asked.at(-1)?.get('tz')).toBe('Asia/Shanghai');
    expect(asked.at(-1)?.get('days')).toBe('371');
    const stats = page.getByTestId('usage-stats');
    await expect(stats).toContainText('Past year964k token');
    await expect(stats).toContainText('Coordinator 64% · Tasks 26% · Outside Cairn 10%');
    await expect(stats).toContainText('80%');
    await expect(page.locator('[data-testid="usage-heatmap"] [data-day]')).toHaveCount(365);
    await expect(page.getByTestId('usage-legend')).toHaveText('LessMore');
    await expect(page.getByTestId('usage-since')).toHaveText('Started 11/15');
    await expect(readout(page)).toHaveText(
      'This month · 964k token · Coordinator 616k · Tasks 248k · Outside Cairn 100k',
    );
    await expect(page.getByTestId('usage-current-month')).toBeVisible();
    const card = (await page.getByTestId('usage-year').boundingBox())!;
    const frame = (await page.getByTestId('usage-heatmap-frame').boundingBox())!;
    const map = (await page.getByTestId('usage-heatmap').boundingBox())!;
    expect(Math.abs(frame.x - card.x - (card.x + card.width - map.x - map.width))).toBeLessThan(3);
    await expect(stats.locator(':scope > div').nth(3)).toContainText('Cache read');

    await cell(page, '2026-11-16').hover();
    await expect(readout(page)).toHaveText(
      'Mon, November 16 · 960k token · Coordinator 612k · Tasks 248k · Outside Cairn 100k',
    );
    await expect(page.getByTestId('usage-models')).toContainText('Big ModelGateway');
    await expect(page.getByTestId('usage-projects')).toContainText('cairn248k100%');

    await cell(page, '2026-11-15').click();
    await expect(cell(page, '2026-11-15')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('usage-models')).not.toContainText('Big Model');
    await expect(page.getByTestId('usage-projects')).toHaveCount(0);
    await page.mouse.move(0, 0);
    await expect(readout(page)).toHaveText('Sun, November 15 · 4k token · Coordinator 4k · Tasks 0 · Outside Cairn 0');

    await page.keyboard.press('ArrowDown');
    await expect(cell(page, '2026-11-16')).toBeFocused();
    await expect(cell(page, '2026-11-16')).toHaveAttribute('aria-pressed', 'true');
    await cell(page, '2026-11-16').click();
    await expect(cell(page, '2026-11-16')).toHaveAttribute('aria-pressed', 'false');
    await expect(stats).toContainText('964k token');
  });

  test('the current month outline runs in the gaps around its days', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.clock.setFixedTime(new Date('2026-11-21T12:00:00Z'));
    await mockLive(page, { threads: [], messages: [] }, (path, _route, json) =>
      path === '/api/teams/t1/usage/daily'
        ? json({
            days: [day('2026-11-02', 4000, 0, { 'cc/haiku': 4000 })],
            models: [{ key: 'cc/haiku', name: 'claude-haiku-5-5', provider: 'Claude Code' }],
            projects: [],
            machines: [],
          })
        : undefined,
    );
    await page.goto('/app/usage');
    const days = page.locator('[data-testid="usage-heatmap"] [data-day^="2026-11-"]');
    await expect(days).toHaveCount(21);
    const boxes = await days.evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      }),
    );
    const outline = page.getByTestId('usage-current-month').locator('path');
    await expect(outline).toBeVisible();
    const line = await outline.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    const monday = (await cell(page, '2026-11-02').boundingBox())!;
    const nextMonday = (await cell(page, '2026-11-09').boundingBox())!;
    const half = (nextMonday.x - monday.x - monday.width) / 2;
    const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(1);
    near(line.left, Math.min(...boxes.map((b) => b.left)) - half);
    near(line.right, Math.max(...boxes.map((b) => b.right)) + half);
    near(line.top, Math.min(...boxes.map((b) => b.top)) - half);
    near(line.bottom, Math.max(...boxes.map((b) => b.bottom)) + half);
  });
});

test.describe('heatmap outline under a transformed ancestor', () => {
  test('the current month outline keeps its gaps while the page is still scaling in', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.clock.setFixedTime(new Date('2026-11-21T12:00:00Z'));
    await page.addInitScript(() => {
      const style = document.createElement('style');
      style.textContent =
        '[data-testid="usage-heatmap-frame"] { transform: scale(0.9); transform-origin: 0 0; }';
      document.addEventListener('DOMContentLoaded', () => document.head.append(style));
    });
    await mockLive(page, { threads: [], messages: [] }, (path, _route, json) =>
      path === '/api/teams/t1/usage/daily'
        ? json({
            days: [day('2026-11-02', 4000, 0, { 'cc/haiku': 4000 })],
            models: [{ key: 'cc/haiku', name: 'claude-haiku-5-5', provider: 'Claude Code' }],
            projects: [],
            machines: [],
          })
        : undefined,
    );
    await page.goto('/app/usage');
    const days = page.locator('[data-testid="usage-heatmap"] [data-day^="2026-11-"]');
    await expect(days).toHaveCount(21);
    const outline = page.getByTestId('usage-current-month').locator('path');
    await expect(outline).toBeVisible();
    const left = await days.evaluateAll((els) =>
      Math.min(...els.map((el) => el.getBoundingClientRect().left)),
    );
    const first = (await cell(page, '2026-11-02').boundingBox())!;
    const next = (await cell(page, '2026-11-09').boundingBox())!;
    const half = (next.x - first.x - first.width) / 2;
    const line = await outline.evaluate((el) => el.getBoundingClientRect().left);
    expect(Math.abs(line - (left - half))).toBeLessThan(1);
  });
});

test('each conversation lists what it cost by model, unpriced models in tokens', async ({
  page,
}) => {
  await mockLive(page, { threads: [], messages: [] }, (path, _route, json) => {
    if (path === '/api/teams/t1/usage/daily') {
      return json({
        days: [day('2026-11-16', 4000, 0, { 'cc/haiku': 4000 })],
        models: [{ key: 'cc/haiku', name: 'claude-haiku-5-5', provider: 'Claude Code' }],
        projects: [],
      });
    }
    if (path !== '/api/teams/t1/usage/conversations') return undefined;
    return json({
      conversations: [
        {
          id: 'th1',
          kind: 'coordinator',
          title: 'Release checklist',
          lastActivityAt: 2,
          tokens: 165,
          cost: 0.25,
          models: [
            { key: 'a/m', name: 'Model A', provider: 'Relay', tokens: 150, cost: 0.25 },
            { key: 'b/m', name: 'Model B', provider: null, tokens: 15, cost: null },
          ],
        },
      ],
    });
  });
  await page.goto('/app/usage');
  const row = page.getByTestId('usage-conversation');
  await expect(page.getByTestId('usage-conversations')).toContainText('Thread usage');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Release checklistCoordinator$0.25');
  await expect(row).toContainText('Model A $0.25 · Model B 15 token');
});

test('a new team sees an empty state instead of a blank chart', async ({ page }) => {
  await mockLive(page, { threads: [], messages: [] }, (path, _route, json) =>
    path === '/api/teams/t1/usage/daily' ? json({ days: [], models: [], projects: [] }) : undefined,
  );
  await page.goto('/app/usage');
  await expect(page.getByTestId('usage-empty')).toContainText('No usage');
  await expect(page.getByTestId('usage-heatmap')).toHaveCount(0);
});

test('the year and its totals share one card, and the rankings separate rows by space, not lines', async ({
  page,
}) => {
  await page.goto('/app/usage?scenario=home-c');
  const year = page.getByTestId('usage-year');
  const stats = page.getByTestId('usage-stats');
  await expect(year).toBeVisible();
  await expect(stats).toBeVisible();
  const sameCard = await stats.evaluate((node) => {
    const card = document.querySelector('[data-testid="usage-year"]')?.closest('[data-slot="usage-card"]');
    return card != null && card.contains(node);
  });
  expect(sameCard).toBe(true);
  for (const list of ['usage-models', 'usage-projects']) {
    await expect(page.getByTestId(list).locator('[data-slot="separator"]')).toHaveCount(0);
  }
});

test('usage keeps one typeface, softened top heat step, and faded scroll edges', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 760 });
  await page.addInitScript(() => localStorage.setItem('cairn.theme', 'light'));
  await page.goto('/app/usage?scenario=home-c');
  await expect(page.getByTestId('usage-heatmap')).toBeVisible();

  const typography = await page.evaluate(() => {
    const dialog = document.querySelector('[data-testid="route-dialog-body"]');
    const stat = document.querySelector('[data-testid="usage-stats"] .text-title');
    const ranking = document.querySelector('[data-testid="usage-models"] .tabular-nums');
    const conv = document.querySelector('[data-testid="usage-conversation"] .tabular-nums');
    const font = (el: Element | null) => (el ? getComputedStyle(el).fontFamily : '');
    return {
      base: font(dialog),
      stat: font(stat),
      ranking: font(ranking),
      conv: font(conv),
    };
  });
  expect(typography.base).not.toBe('');
  expect(typography.stat).toBe(typography.base);
  expect(typography.ranking).toBe(typography.base);
  expect(typography.conv).toBe(typography.base);

  const heat4Rgb = await page
    .locator('[data-testid="usage-heatmap"] [data-level="4"]')
    .first()
    .evaluate((el) => {
      const match = getComputedStyle(el).backgroundColor.match(/\d+/g);
      return match ? match.slice(0, 3).map(Number) : [];
    });
  expect(heat4Rgb).toHaveLength(3);
  expect(Math.min(...heat4Rgb)).toBeGreaterThan(60);

  const body = page.getByTestId('route-dialog-body');
  await expect(body).toHaveClass(/\bscroll-fade\b/);
  await expect
    .poll(() =>
      body.evaluate((el) => ({
        overflow: el.scrollHeight > el.clientHeight,
        top: Number.parseFloat(getComputedStyle(el).getPropertyValue('--scroll-fade-top')) || 0,
        bottom:
          Number.parseFloat(getComputedStyle(el).getPropertyValue('--scroll-fade-bottom')) || 0,
      })),
    )
    .toEqual({ overflow: true, top: 0, bottom: expect.any(Number) });
  await expect
    .poll(() =>
      body.evaluate(
        (el) =>
          Number.parseFloat(getComputedStyle(el).getPropertyValue('--scroll-fade-bottom')) || 0,
      ),
    )
    .toBeGreaterThan(0);

  await body.evaluate((el) => {
    el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.45);
  });
  await expect
    .poll(() =>
      body.evaluate(
        (el) => Number.parseFloat(getComputedStyle(el).getPropertyValue('--scroll-fade-top')) || 0,
      ),
    )
    .toBeGreaterThan(0);
  await expect
    .poll(() =>
      body.evaluate(
        (el) =>
          Number.parseFloat(getComputedStyle(el).getPropertyValue('--scroll-fade-bottom')) || 0,
      ),
    )
    .toBeGreaterThan(0);
});
