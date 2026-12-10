import { expect, type Page, test } from '@playwright/test';
import { mockLive, PROJECT, THREAD } from './chief-home-mock';

const OLD = { ...PROJECT, id: 'proj-2', name: 'probe-old', archivedAt: null };

async function open(page: Page) {
  const projects = [PROJECT, OLD].map((p) => ({ ...p }));
  const calls: string[] = [];
  await mockLive(page, { threads: [THREAD], messages: [], projects }, (path, route, json) => {
    const m = /^\/api\/projects\/([^/]+)\/(archive|unarchive)$/.exec(path);
    if (m === null || route.request().method() !== 'POST') return undefined;
    calls.push(path);
    const target = projects.find((p) => p.id === m[1]);
    if (target === undefined) return json({ error: 'nope' }, 404);
    (target as { archivedAt: number | null }).archivedAt = m[2] === 'archive' ? 123 : null;
    return json(target);
  });
  await page.goto('/app');
  return calls;
}

const rows = (page: Page) =>
  page.locator('aside [data-slot="sidebar-project-row"]:not([data-archived])');

/** Archive lives in the project's drawer: open the project, then 高级 → 归档. */
async function archiveFromDrawer(page: Page, name: string) {
  await rows(page).filter({ hasText: name }).click();
  await expect(page).toHaveURL(/[?&]project=proj-2/);
  const drawer = page.locator('aside.side-panel:not([aria-hidden="true"] *)');
  const toggle = page.getByTestId('drawer-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await drawer.getByTestId('drawer-tab-advanced').click();
  await drawer.getByTestId('advanced-row-archive').click();
}

test('archive moves the project into the folded 已归档 section', async ({ page }) => {
  const calls = await open(page);
  await expect(rows(page)).toHaveCount(2);
  await archiveFromDrawer(page, 'probe-old');
  await expect(rows(page).filter({ hasText: 'probe-old' })).toHaveCount(0);
  await expect(rows(page)).toHaveCount(1);
  const toggle = page.locator('aside').getByTestId('sidebar-archived-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toHaveText('已归档1');
  expect(calls).toEqual(['/api/projects/proj-2/archive']);
});

test('archiving the open project returns to the Coordinator', async ({ page }) => {
  await open(page);
  await archiveFromDrawer(page, 'probe-old');
  await expect(page).not.toHaveURL(/[?&]project=/);
});

test('archiving never issues a delete', async ({ page }) => {
  await open(page);
  const deletes: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'DELETE') deletes.push(request.url());
  });
  await archiveFromDrawer(page, 'probe-old');
  await expect(rows(page).filter({ hasText: 'probe-old' })).toHaveCount(0);
  expect(deletes).toEqual([]);
});

test('archive toast names the project and Undo brings it back', async ({ page }) => {
  const calls = await open(page);
  await archiveFromDrawer(page, 'probe-old');
  await expect(page.getByText('已归档「probe-old」')).toBeVisible();
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(rows(page).filter({ hasText: 'probe-old' })).toHaveCount(1);
  expect(calls).toEqual(['/api/projects/proj-2/archive', '/api/projects/proj-2/unarchive']);
});
