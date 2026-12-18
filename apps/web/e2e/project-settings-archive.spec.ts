import { expect, type Page, test } from '@playwright/test';
import { mockLive } from './chief-home-mock';

const TEAM = { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null };
const USER = { id: 'user-1', displayName: '我', avatarUrl: null };
const PROJECT_ID = 'proj-archive';

async function stubWorld(
  page: Page,
  extra: { repoKind?: 'github' | 'local' | null; repoFullName?: string; baseBranch?: string; localPath?: string } = {},
) {
  let archivedAt: number | null = null;
  const calls: string[] = [];
  await page.route('{http,https}://*/api/**', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } });
  });
  await page.route('{http,https}://*/api/instance', (route) => route.fulfill({ json: { instance: TEAM, singleUser: true } }));
  await page.route('{http,https}://*/api/user/me', (route) => route.fulfill({ json: USER }));
  const project = () => ({
    id: PROJECT_ID,
    name: 'archive-probe',
    teamId: TEAM.id,
    archivedAt,
    ...extra,
  });
  await page.route('{http,https}://*/api/projects?*', (route) => route.fulfill({ json: [project()] }));
  await page.route(`{http,https}://*/api/projects/${PROJECT_ID}/*archive`, (route, request) => {
    const action = new URL(request.url()).pathname.split('/').pop() ?? '';
    calls.push(action);
    archivedAt = action === 'archive' ? 1 : null;
    return route.fulfill({ json: project() });
  });
  return calls;
}

test('settings archive the project in place, with undo, and never offer delete', async ({
  page,
}) => {
  const calls = await stubWorld(page);
  await page.goto(`/app/project/${PROJECT_ID}/settings`);
  await expect(page.getByRole('button', { name: '删除', exact: true })).toHaveCount(0);
  const button = page.getByTestId('project-archive');
  await expect(button).toHaveText('归档');
  await button.click();
  await expect.poll(() => calls).toEqual(['archive']);
  await expect(page.getByText('已归档「archive-probe」')).toBeVisible();
  await expect(button).toHaveText('取消归档');
  await button.click();
  await expect.poll(() => calls).toEqual(['archive', 'unarchive']);
  await expect(button).toHaveText('归档');
});

for (const [label, extra] of [
  ['no-repo', {}],
  ['github', { repoKind: 'github' as const, repoFullName: 'acme/cairn', baseBranch: 'main' }],
  ['local', { repoKind: 'local' as const, localPath: '/tmp/acme-cairn' }],
] as const) {
  for (const viewport of [
    { width: 1440, height: 732 },
    { width: 1440, height: 800 },
  ]) {
    test(`archive button (${label}) at ${viewport.width}x${viewport.height} is unobstructed and clickable`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      const calls = await stubWorld(page, extra);
      await page.goto(`/app/project/${PROJECT_ID}/settings`);
      const button = page.getByTestId('project-archive');
      await expect(button).toBeVisible();
      // A short window scrolls its rows (each field reserves its error line); in view, nothing may cover the button.
      await button.scrollIntoViewIfNeeded();

      const hit = await button.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const top = document.elementFromPoint(cx, cy);
        const dialog = el.closest('[data-slot="dialog-content"]');
        const dialogRect = dialog?.getBoundingClientRect() ?? null;
        return {
          rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
          dialogRect: dialogRect
            ? {
                top: dialogRect.top,
                bottom: dialogRect.bottom,
                left: dialogRect.left,
                right: dialogRect.right,
              }
            : null,
          sameOrInside: top !== null && (top === el || el.contains(top)),
          hitTag: top ? `${top.tagName}.${String(top.className)}` : null,
          hitSlot: top?.getAttribute('data-slot') ?? null,
        };
      });

      expect(hit.sameOrInside, `hit was ${hit.hitTag} (${hit.hitSlot})`).toBe(true);
      if (hit.dialogRect) {
        expect(hit.rect.bottom).toBeLessThanOrEqual(hit.dialogRect.bottom);
      }
      await button.click();
      await expect.poll(() => calls).toEqual(['archive']);
    });
  }
}

test('while projects load, both sections show the loading state and no archive control', async ({
  page,
}) => {
  await mockLive(page, { threads: [], messages: [], todos: [] });
  await page.route('{http,https}://*/api/projects?**', () => undefined);
  await page.route('{http,https}://*/api/projects', () => undefined);
  for (const tab of ['general', 'memory']) {
    await page.goto(`/app/project/p-loading/settings?tab=${tab}`);
    await expect(page.getByTestId('project-loading')).toBeVisible();
    await expect(page.getByTestId('project-archive')).toHaveCount(0);
  }
});

test('an id the fixture does not list shows not found instead of an empty form', async ({
  page,
}) => {
  await page.goto('/app/project/nope-project/settings?scenario=activity');
  const missing = page.getByTestId('project-settings-missing');
  await expect(missing).toContainText('找不到这个项目');
  await expect(page.getByTestId('project-archive')).toHaveCount(0);
  // The message sits in a dialog its own size, with the way out the project page offers.
  const box = await page.getByRole('dialog').boundingBox();
  expect(box?.height ?? 0).toBeLessThan(400);
  await missing.getByRole('button', { name: '打开 Coordinator' }).click();
  await expect(page).toHaveURL(/\/app$/);
});
