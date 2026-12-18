import { expect, type Page, test } from '@playwright/test';
import { mockLive, PROJECT, taskEntry, THREAD } from './chief-home-mock';

const MIN = 60_000;

type Project = typeof PROJECT & { group?: string | null; archivedAt?: number | null };

const project = (id: string, name: string, extra: Partial<Project> = {}): Project => ({
  ...PROJECT,
  id,
  name,
  ...extra,
});

const task = (id: string, projectId: string, title: string, phase: string, section: string) =>
  taskEntry({ id, projectId, title, phase, section, phaseAt: Date.now() - 5 * MIN });

async function open(
  page: Page,
  projects: Project[],
  tasks: unknown[] = [],
  patches: { id: string; body: unknown }[] = [],
  fail: { patch?: boolean } = {},
) {
  const todos = tasks.map((row) => ({ ...(row as Record<string, unknown>), kind: undefined }));
  await mockLive(page, { threads: [THREAD], messages: [], todos, tasks, projects }, (path, route, json) => {
    const m = /^\/api\/projects\/([^/]+)$/.exec(path);
    const method = route.request().method();
    if (m === null || method !== 'PATCH') return undefined;
    const index = projects.findIndex((row) => row.id === m[1]);
    const body = route.request().postDataJSON() as Partial<Project>;
    patches.push({ id: m[1]!, body });
    if (fail.patch === true) return json({ error: 'boom' }, 500);
    const target = projects[index];
    if (target === undefined) return json({ error: 'nope' }, 404);
    Object.assign(target, body);
    return json(target);
  });
  await page.goto('/app');
}

const sidebar = (page: Page) => page.locator('aside.board-sidebar');
const rows = (page: Page) => sidebar(page).locator('[data-slot="sidebar-project-row"]');
const names = (page: Page) => rows(page).locator('span[title]');
const groupHeaders = (page: Page) => sidebar(page).getByTestId('project-group-header');
/** The live drawer; a closing copy stays mounted under `aria-hidden` while it slides out. */
const drawer = (page: Page) => page.locator('aside.side-panel:not([aria-hidden="true"] *)');

/** Project actions live in the right drawer: open the project, then the drawer. */
const settled = (page: Page) =>
  page.waitForFunction(() =>
    document
      .getAnimations()
      .every(
        (animation) =>
          animation.timeline !== document.timeline || animation.playState !== 'running' ||
          animation.effect?.getTiming().iterations === Number.POSITIVE_INFINITY,
      ),
  );

async function openProjectDrawer(page: Page, name: string) {
  const heading = page.getByTestId('home-c').getByRole('heading', { level: 1 });
  // A row click drops the pane from the URL, so the open project's own row would close its drawer.
  if ((await heading.textContent()) !== name) {
    await rows(page).filter({ hasText: name }).click();
    await expect(heading).toHaveText(name);
    await settled(page);
  }
  const toggle = page.getByTestId('drawer-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(drawer(page)).toHaveCount(1);
  await expect(drawer(page)).toBeVisible();
  await settled(page);
}

async function openGroupMenu(page: Page, name: string) {
  await rows(page).filter({ hasText: name }).hover();
  await page.getByRole('button', { name: `${name} 的菜单` }).click();
  await page.getByTestId('sidebar-project-group').click();
}

test('the sidebar lists the Coordinator row and projects only, the needs-you count at the Coordinator row end', async ({
  page,
}) => {
  await open(
    page,
    [PROJECT],
    [task('t-rev', 'proj-1', 'Review the relay', 'needs_input', 'needs_input')],
  );
  const coordinator = sidebar(page).getByRole('button', { name: 'Coordinator', exact: true });
  await expect(coordinator).toBeVisible();
  await expect(coordinator.getByTestId('coordinator-count')).toHaveText('1');
  await expect(names(page)).toHaveText(['cairn']);
  const rows = sidebar(page).locator('nav button:not([data-testid="sidebar-project-menu"])');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAccessibleName('Coordinator');
  await expect(rows.nth(1)).toHaveAccessibleName(/^cairn/);
  await expect(sidebar(page).getByText('项目', { exact: true })).toHaveCount(0);
  await expect(sidebar(page).locator('[data-slot="thread-row"], [data-slot="task-row"]')).toHaveCount(0);
});

test('archived projects fold into one 已归档 section after the list, groups included', async ({ page }) => {
  await open(page, [
    PROJECT,
    project('proj-2', 'dogfood-sandbox'),
    project('proj-3', 'pacman-gh-probe', { archivedAt: 1 }),
    project('proj-4', 'harbor-eval-1518', { archivedAt: 1, group: '评测' }),
  ]);
  await expect(rows(page)).toHaveText(['cairn', 'dogfood-sandbox']);
  await expect(sidebar(page)).not.toContainText('pacman-gh-probe');
  const archived = sidebar(page).getByTestId('sidebar-archived-toggle');
  await expect(archived).toHaveAttribute('aria-expanded', 'false');
  await expect(archived).toHaveText('已归档2');
  await expect(groupHeaders(page)).toHaveCount(0);
});

test('without an owner-made group the projects are flat with no group header', async ({ page }) => {
  await open(page, [PROJECT, project('proj-2', 'dogfood-sandbox')]);
  await expect(rows(page)).toHaveText(['cairn', 'dogfood-sandbox']);
  await expect(groupHeaders(page)).toHaveCount(0);
});

test('groups follow the ungrouped projects in name order and fold on click', async ({ page }) => {
  await open(page, [
    project('proj-3', 'site', { group: 'Side' }),
    PROJECT,
    project('proj-4', 'atlas', { group: 'Archive tools' }),
  ]);
  await expect(rows(page)).toHaveText(['cairn', 'atlas', 'site']);
  await expect(groupHeaders(page)).toHaveText(['Archive tools', 'Side']);
  await groupHeaders(page).filter({ hasText: 'Side' }).click();
  await expect(groupHeaders(page).filter({ hasText: 'Side' })).toHaveAttribute('aria-expanded', 'false');
  await expect(rows(page)).toHaveText(['cairn', 'atlas']);
});

test('a waiting task says so in its project row and the count lives in the tab title', async ({
  page,
}) => {
  await open(
    page,
    [PROJECT, project('proj-2', 'dogfood-sandbox')],
    [
      task('t-rev', 'proj-1', 'Review the relay', 'needs_input', 'needs_input'),
      task('t-run', 'proj-2', 'Run the build', 'building', 'working'),
    ],
  );
  await expect(rows(page).filter({ hasText: 'cairn' })).toHaveAttribute(
    'aria-description',
    '待回答 · 在问你一个问题',
  );
  await expect(rows(page).filter({ hasText: 'dogfood-sandbox' })).toHaveAttribute(
    'aria-description',
    '1 件进行中',
  );
  await expect(sidebar(page).getByTestId('attention-badge')).toHaveCount(0);
  await expect(sidebar(page)).not.toContainText('Review the relay');
  await expect(sidebar(page)).not.toContainText('Run the build');
  await expect(page).toHaveTitle('(1) Cairn');
});

test('分组 in the project row menu files a project under a new group, then back out', async ({ page }) => {
  const projects = [PROJECT, project('proj-2', 'dogfood-sandbox')];
  const patches: { id: string; body: unknown }[] = [];
  await open(page, projects, [], patches);
  await openGroupMenu(page, 'dogfood-sandbox');
  await page.getByRole('menuitem', { name: '新建分组' }).click();
  const dialog = page.getByRole('dialog', { name: '新建分组' });
  await dialog.getByRole('textbox').fill('Sandboxes');
  await dialog.getByRole('button', { name: '保存' }).click();
  await expect(groupHeaders(page)).toHaveText(['Sandboxes']);
  expect(patches).toEqual([{ id: 'proj-2', body: { group: 'Sandboxes' } }]);

  await openGroupMenu(page, 'cairn');
  await page.getByRole('menuitem', { name: 'Sandboxes' }).click();
  await expect(names(page)).toHaveText(['cairn', 'dogfood-sandbox']);
  await expect(groupHeaders(page)).toHaveText(['Sandboxes']);

  for (const name of ['cairn', 'dogfood-sandbox']) {
    await openGroupMenu(page, name);
    await page.getByRole('menuitem', { name: '移出分组' }).click();
  }
  await expect(groupHeaders(page)).toHaveCount(0);
  expect(patches.slice(1)).toEqual([
    { id: 'proj-1', body: { group: 'Sandboxes' } },
    { id: 'proj-1', body: { group: null } },
    { id: 'proj-2', body: { group: null } },
  ]);
});

for (const theme of ['light', 'dark'] as const) {
  test(`a disabled Save is a pale capsule with dim text beside the tonal Cancel capsule (${theme})`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), theme);
    await open(page, [PROJECT]);
    await openGroupMenu(page, 'cairn');
    await page.getByRole('menuitem', { name: '新建分组' }).click();
    const dialog = page.getByRole('dialog', { name: '新建分组' });
    const save = dialog.getByRole('button', { name: '保存' });
    await expect(save).toBeDisabled();
    const look = await dialog.evaluate((el) => {
      const token = (name: string, alpha = '') => {
        const probe = document.createElement('span');
        probe.style.color =
          alpha === '' ? `var(${name})` : `color-mix(in oklab, var(${name}) ${alpha}, transparent)`;
        document.body.append(probe);
        const value = getComputedStyle(probe).color;
        probe.remove();
        return value;
      };
      const [cancel, save] = [...el.querySelectorAll('[data-testid="dialog-foot"] button')].map(
        (button) => getComputedStyle(button),
      );
      return {
        cancelFill: cancel!.backgroundColor,
        cancelInk: cancel!.color,
        saveFill: save!.backgroundColor,
        saveInk: save!.color,
        saveOpacity: save!.opacity,
        tonal: token('--tonal'),
        foreground: token('--foreground'),
        paleSecondary: token('--secondary', '50%'),
        faintInk: token('--text-faint'),
      };
    });
    expect(look.cancelFill).toBe(look.tonal);
    expect(look.cancelInk).toBe(look.foreground);
    expect(look.saveFill).toBe(look.paleSecondary);
    expect(look.saveInk).toBe(look.faintInk);
    expect(look.saveOpacity).toBe('1');
    expect(look.saveFill).not.toBe(look.cancelFill);
    expect(look.saveInk).not.toBe(look.cancelInk);
  });
}

test('a 新建分组 draft left open does not follow you to another project (#5582)', async ({ page }) => {
  const projects = [PROJECT, project('proj-2', 'dogfood-sandbox')];
  const patches: { id: string; body: unknown }[] = [];
  await open(page, projects, [], patches);
  await rows(page).filter({ hasText: 'cairn' }).click();
  await openGroupMenu(page, 'cairn');
  await page.getByRole('menuitem', { name: '新建分组' }).click();
  const dialog = page.getByRole('dialog', { name: '新建分组' });
  await dialog.getByRole('textbox').fill('Demo Group');
  await page.goBack();
  await rows(page).filter({ hasText: 'dogfood-sandbox' }).click();
  await expect(page.getByRole('dialog', { name: '新建分组' })).toHaveCount(0);
  await openGroupMenu(page, 'dogfood-sandbox');
  await page.getByRole('menuitem', { name: '新建分组' }).click();
  await expect(page.getByRole('dialog', { name: '新建分组' }).getByRole('textbox')).toHaveValue('');
  expect(patches).toEqual([]);
});

async function startRename(page: Page, name: string) {
  await rows(page).filter({ hasText: name }).hover();
  await page.getByRole('button', { name: `${name} 的菜单` }).click();
  await page.getByRole('menuitem', { name: '重命名' }).click();
}

test('C53: renaming a project edits its name in place in the sidebar: Enter saves, Escape and an unchanged name do not', async ({
  page,
}) => {
  const projects = [PROJECT, project('proj-2', 'dogfood-sandbox')];
  const patches: { id: string; body: unknown }[] = [];
  await open(page, projects, [], patches);
  await startRename(page, 'dogfood-sandbox');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const field = sidebar(page).getByRole('textbox', { name: '项目名称' });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('dogfood-sandbox');
  await field.fill('scratch');
  await field.press('Escape');
  await expect(field).toHaveCount(0);
  await expect(names(page)).toHaveText(['cairn', 'dogfood-sandbox']);
  await startRename(page, 'dogfood-sandbox');
  await field.press('Enter');
  await expect(field).toHaveCount(0);
  expect(patches).toEqual([]);
  await startRename(page, 'dogfood-sandbox');
  await field.fill('  sandbox ');
  await field.press('Enter');
  await expect(names(page)).toHaveText(['cairn', 'sandbox']);
  expect(patches).toEqual([{ id: 'proj-2', body: { name: 'sandbox' } }]);
});

test('a failed in-place rename keeps the old name and says so', async ({ page }) => {
  const projects = [PROJECT, project('proj-2', 'dogfood-sandbox')];
  const patches: { id: string; body: unknown }[] = [];
  await open(page, projects, [], patches, { patch: true });
  await startRename(page, 'dogfood-sandbox');
  const field = sidebar(page).getByRole('textbox', { name: '项目名称' });
  await field.fill('sandbox');
  await field.press('Enter');
  await expect(page.getByText('无法重命名项目。')).toBeVisible();
  await expect(names(page)).toHaveText(['cairn', 'dogfood-sandbox']);
  expect(patches).toEqual([{ id: 'proj-2', body: { name: 'sandbox' } }]);
});

test('项目设置 in the row menu is the one page a project row leads to', async ({ page }) => {
  await open(page, [PROJECT]);
  await rows(page).filter({ hasText: 'cairn' }).hover();
  await page.getByRole('button', { name: 'cairn 的菜单' }).click();
  await page.getByRole('menuitem', { name: '项目设置' }).click();
  await expect(page).toHaveURL(/\/app\/project\/proj-1\/settings(\?|$)/);
});

test('the group menu renames a group and ungroups its projects', async ({ page }) => {
  const projects = [
    PROJECT,
    project('proj-2', 'atlas', { group: 'Side' }),
    project('proj-3', 'site', { group: 'Side' }),
  ];
  const patches: { id: string; body: unknown }[] = [];
  await open(page, projects, [], patches);
  await groupHeaders(page).hover();
  await page.getByRole('button', { name: '分组 Side 的菜单' }).click();
  await page.getByRole('menuitem', { name: '重命名分组' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const field = sidebar(page).getByRole('textbox', { name: '分组名称' });
  await field.fill('Clients');
  await field.press('Enter');
  await expect(groupHeaders(page)).toHaveText(['Clients']);
  await groupHeaders(page).hover();
  await page.getByRole('button', { name: '分组 Clients 的菜单' }).click();
  await page.getByRole('menuitem', { name: '解散分组' }).click();
  await expect(groupHeaders(page)).toHaveCount(0);
  await expect(rows(page)).toHaveText(['cairn', 'atlas', 'site']);
  const byId = (list: typeof patches) => [...list].sort((a, b) => a.id.localeCompare(b.id));
  expect(byId(patches.slice(0, 2))).toEqual([
    { id: 'proj-2', body: { group: 'Clients' } },
    { id: 'proj-3', body: { group: 'Clients' } },
  ]);
  expect(byId(patches.slice(2))).toEqual([
    { id: 'proj-2', body: { group: null } },
    { id: 'proj-3', body: { group: null } },
  ]);
});

test.describe('on a touch screen', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('group headers and project rows in the drawer are 44px touch targets that do not overlap', async ({ page }) => {
    await open(page, [PROJECT, project('proj-3', 'site', { group: 'Side' })]);
    await page.getByRole('button', { name: '展开侧边栏' }).click();
    const header = groupHeaders(page).filter({ hasText: 'Side' });
    await expect(header).toBeVisible();
    await page
      .getByRole('dialog')
      .evaluate((el) =>
        Promise.all(el.getAnimations({ subtree: true }).filter((animation) => animation.timeline === document.timeline).map((animation) => animation.finished)),
      );
    const boxes = await page.locator('aside.board-sidebar').evaluate((aside) => {
      const rect = (node: Element | null) => {
        const box = node!.getBoundingClientRect();
        return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, height: box.height, width: box.width };
      };
      const row = [...aside.querySelectorAll('[data-slot="sidebar-project-row"]')].find(
        (node) => node.querySelector('span[title="cairn"]') !== null,
      )!;
      return {
        header: rect(aside.querySelector('[data-testid="project-group-header"]')),
        row: rect(row),
        name: rect(row.querySelector('span[title]')),
      };
    });
    expect(boxes.header.height).toBeGreaterThanOrEqual(44);
    expect(boxes.row.height).toBeGreaterThanOrEqual(44);
    expect(boxes.header.bottom <= boxes.row.top || boxes.row.bottom <= boxes.header.top).toBe(true);
    expect(boxes.name.left).toBeGreaterThanOrEqual(boxes.row.left);
    expect(boxes.name.right).toBeLessThanOrEqual(boxes.row.right);
  });
});

test('a project that arrives from elsewhere grows into the sidebar; the ones there at load do not @motion', async ({
  page,
}) => {
  const projects = [project('proj-1', 'cairn')];
  await open(page, projects);
  await expect(rows(page)).toHaveCount(1);
  projects.push(project('proj-2', 'relay'));
  await page.waitForFunction(() => window.__es.some((es) => es.url.includes('/api/teams/t1/stream')));
  await page.evaluate(() =>
    (
      window.__es.find((es) => es.url.includes('/api/teams/t1/stream')) as unknown as {
        onerror: () => void;
      }
    ).onerror(),
  );
  await expect(rows(page)).toHaveCount(2);
  const grown = sidebar(page).locator('[data-grow]');
  await expect(grown).toHaveCount(1);
  await expect(grown).toContainText('relay');
});
