import { expect, type Page, test } from '@playwright/test';
import { mockLive, PROJECT, THREAD } from './chief-home-mock';

const ARCHIVED = { ...PROJECT, id: 'proj-old', name: 'old-landing', archivedAt: 5 };
const GROUPED = { ...PROJECT, id: 'proj-v1', name: 'acme-api-v1', group: '客户', archivedAt: 6 };

interface Calls {
  posts: string[];
}

async function open(page: Page, url = '/app', archived = [ARCHIVED, GROUPED]): Promise<Calls> {
  const projects = [PROJECT, ...archived].map((p) => ({ ...p })) as {
    id: string;
    archivedAt: number | null;
  }[];
  const calls: Calls = { posts: [] };
  await mockLive(page, { threads: [THREAD], messages: [], projects }, (path, route, json) => {
    const method = route.request().method();
    const flip = /^\/api\/projects\/([^/]+)\/(archive|unarchive)$/.exec(path);
    if (flip !== null && method === 'POST') {
      calls.posts.push(path);
      const target = projects.find((p) => p.id === flip[1]);
      if (target === undefined) return json({ error: 'nope' }, 404);
      target.archivedAt = flip[2] === 'archive' ? 123 : null;
      return json(target);
    }
    return undefined;
  });
  await page.goto(url);
  return calls;
}

const rows = (page: Page) => page.locator('aside [data-slot="sidebar-project-row"]');
const archivedRows = (page: Page) =>
  page.locator('aside [data-slot="sidebar-project-row"][data-archived]');
const toggle = (page: Page) => page.locator('aside').getByTestId('sidebar-archived-toggle');

test('L5: archived projects fold into one 已归档 section at the end of the list, groups included', async ({
  page,
}) => {
  await open(page);
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).locator('span[title]')).toHaveText('cairn');
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle(page)).toHaveText('已归档2');
  await expect(page.getByTestId('project-group-header')).toHaveCount(0);
  const section = await page.locator('aside').getByTestId('sidebar-archived-section').boundingBox();
  const active = await rows(page).first().boundingBox();
  expect(section!.y).toBeGreaterThan(active!.y);
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(archivedRows(page)).toHaveCount(2);
  await expect(page.getByTestId('project-group-header')).toHaveCount(0);
});

test('the open archived section survives a reload and folds again on click', async ({ page }) => {
  await open(page);
  await toggle(page).click();
  await expect(archivedRows(page)).toHaveCount(2);
  await page.reload();
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(archivedRows(page)).toHaveCount(2);
  await toggle(page).click();
  await expect(archivedRows(page)).toHaveCount(0);
  await page.reload();
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(rows(page)).toHaveCount(1);
});

test('only the archived rows are marked, and they say so', async ({ page }) => {
  await open(page);
  await toggle(page).click();
  await expect(rows(page)).toHaveCount(3);
  await expect(archivedRows(page)).toHaveCount(2);
  await expect(rows(page).filter({ hasText: 'cairn' })).not.toHaveAttribute('data-archived');
  await expect(rows(page).filter({ hasText: 'old-landing' })).toHaveAttribute(
    'aria-description',
    '已归档',
  );
});

test('with nothing archived there is no archived section', async ({ page }) => {
  await open(page, '/app', []);
  await expect(rows(page)).toHaveCount(1);
  await expect(page.locator('aside').getByTestId('sidebar-archived-section')).toHaveCount(0);
});

test('the unarchive button on an archived row brings it back into the active list', async ({
  page,
}) => {
  const calls = await open(page);
  await toggle(page).click();
  await rows(page).filter({ hasText: 'old-landing' }).hover();
  await page.getByTestId('sidebar-unarchive-proj-old').click();
  await expect.poll(() => calls.posts).toEqual(['/api/projects/proj-old/unarchive']);
  await expect(archivedRows(page)).toHaveCount(1);
  await expect(rows(page).filter({ hasText: 'old-landing' })).not.toHaveAttribute('data-archived');
});

test('an archived project opens read-only and unarchiving brings the composer back', async ({
  page,
}) => {
  const calls = await open(page);
  await toggle(page).click();
  await rows(page).filter({ hasText: 'old-landing' }).click();
  await expect(page).toHaveURL(/[?&]project=proj-old/);
  await expect(page).toHaveURL(/[?&]chat=1/);
  const block = page.getByTestId('chief-composer-block');
  await expect(block.getByTestId('archived-project-bar')).toContainText(
    '这个项目已归档。取消归档后才能发消息。',
  );
  await expect(block.getByRole('textbox')).toHaveCount(0);
  await expect(page.getByTestId('chief-quick-reply')).toHaveCount(0);
  await page.getByTestId('archived-project-bar-unarchive').click();
  await expect.poll(() => calls.posts).toEqual(['/api/projects/proj-old/unarchive']);
  await expect(block.getByTestId('archived-project-bar')).toHaveCount(0);
  await expect(block.getByRole('textbox')).toHaveCount(1);
});

test('the phone drawer carries the archived section', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await page.getByRole('button', { name: '展开侧边栏' }).first().click();
  const drawer = page.getByRole('dialog');
  await drawer.getByTestId('sidebar-archived-toggle').click();
  await expect(drawer.locator('[data-slot="sidebar-project-row"][data-archived]')).toHaveCount(2);
});

test('archived rows carry a plate-less 16px Archive glyph and no way to delete', async ({ page }) => {
  await open(page);
  await toggle(page).click();
  const section = page.locator('aside').getByTestId('sidebar-archived-section');
  await expect(section.getByRole('button', { name: /删除/ })).toHaveCount(0);
  const first = archivedRows(page).first();
  await expect(first).toHaveAttribute('aria-description', '已归档');
  const badge = first.locator('[data-slot="archived-tag"]');
  const badgeBox = await badge.boundingBox();
  expect(badgeBox!.width).toBeCloseTo(16, 0);
  expect(badgeBox!.height).toBeCloseTo(16, 0);
  expect(await badge.evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe('0px');
  await first.hover();
  await expect(badge).toBeHidden();
  await expect(section.getByRole('button', { name: '取消归档' }).first()).toBeVisible();
});

test('keyboard archiving a project moves focus to a neighboring project or archived toggle instead of body', async ({
  page,
}) => {
  const second = { ...PROJECT, id: 'proj-mobile', name: 'mobile-notes', archivedAt: null };
  const calls = await open(page, '/app', [second]);

  const secondRow = page.locator('aside [data-sidebar-project-id="proj-mobile"]');
  const secondMenu = secondRow.getByTestId('sidebar-project-menu');
  await secondMenu.focus();
  await page.keyboard.press('Enter');
  const archiveItem = page.getByRole('menuitem', { name: '归档' });
  await expect(archiveItem).toBeVisible();
  await archiveItem.focus();
  await page.keyboard.press('Enter');

  await expect.poll(() => calls.posts).toEqual(['/api/projects/proj-mobile/archive']);
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).filter({ hasText: 'cairn' })).toBeFocused();

  const firstRow = page.locator(`aside [data-sidebar-project-id="${PROJECT.id}"]`);
  const firstMenu = firstRow.getByTestId('sidebar-project-menu');
  await firstMenu.focus();
  await page.keyboard.press('Enter');
  const archiveLast = page.getByRole('menuitem', { name: '归档' });
  await expect(archiveLast).toBeVisible();
  await archiveLast.focus();
  await page.keyboard.press('Enter');

  await expect.poll(() => calls.posts).toEqual([
    '/api/projects/proj-mobile/archive',
    `/api/projects/${PROJECT.id}/archive`,
  ]);
  await expect(rows(page)).toHaveCount(0);
  await expect(toggle(page)).toBeFocused();
});
