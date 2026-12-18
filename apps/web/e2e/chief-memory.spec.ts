import { expect, type Locator, type Page, type Route, test } from '@playwright/test';
import { mockLive, PROJECT, THREAD } from './chief-home-mock';
import { evidenceShot } from './evidence';
import { pressAndExpect } from './helpers.js';

const DAY = 24 * 60 * 60 * 1000;
const NOV_8 = new Date(2026, 10, 8, 10).getTime();

const PROJECTS = [
  { ...PROJECT, id: 'p-notes', name: 'Field Notes' },
  { ...PROJECT, id: 'p-harbor', name: 'Harbor API' },
];

const row = (
  id: string,
  title: string,
  content: string,
  projectId: string | null,
  updatedAt: number,
  layer: 'core' | 'searchable' = 'core',
) => ({
  id,
  agentId: 't1',
  teamId: 't1',
  title,
  content,
  projectId,
  sourceTodoId: null,
  sourceBuildId: null,
  layer,
  createdAt: updatedAt,
  updatedAt,
});

const MEMORIES = [
  row(
    'm-verify',
    '验证命令',
    '推送代码前先跑受影响的测试。\n- 单测用 --changed\n- 界面改动再跑受影响的 e2e',
    null,
    NOV_8,
  ),
  row('m-review', '评审交接', '交给评审前写清验收证据。', null, NOV_8 - 2 * DAY),
  row('m-style', '代码风格', '命名表达意图，不写注释。', null, NOV_8 - 3 * DAY, 'searchable'),
  row('m-a11y', '无障碍检查', '请求评审前检查键盘导航和焦点顺序。', 'p-notes', NOV_8 - DAY),
  row(
    'm-release',
    '发布交接',
    '交付前在任务里记录验收证据。',
    'p-notes',
    NOV_8 - 6 * DAY,
    'searchable',
  ),
  row('m-api', '接口版本', '新增字段只加不改。', 'p-harbor', NOV_8 - 9 * DAY),
];

type ListReply = 'ok' | 'fail' | 'hang';

interface MockOptions {
  list?: ListReply;
  projects?: ListReply;
  archived?: boolean;
  projectRefreshFails?: boolean;
  patchGate?: Promise<void>;
  refreshFails?: boolean;
  refresh?: Promise<void>;
  deleteFails?: boolean;
  updateFails?: boolean;
  updateError?: { status: number; error: string };
  memories?: typeof MEMORIES;
  edit?: Record<string, unknown> | null;
  editReply?: 'done' | 'clarify' | 'fail';
  editReceipt?: { before: string; after: string };
  repoInstructions?: Record<
    string,
    { path: 'AGENTS.md' | 'CLAUDE.md' | 'GEMINI.md'; bytes: number }[]
  >;
}

async function mockMemory(page: Page, options: MockOptions = {}) {
  const memories = structuredClone(options.memories ?? MEMORIES);
  const deleted: string[] = [];
  const projectPatches: unknown[] = [];
  const memoryPatches: { id: string; body: Record<string, string> }[] = [];
  const editPosts: Record<string, unknown>[] = [];
  const repoInstructions = options.repoInstructions ?? {};
  let edit: Record<string, unknown> | null = options.edit === undefined ? null : options.edit;
  let listReply = options.list ?? 'ok';
  let projectsReply = options.projects ?? 'ok';
  const projects = PROJECTS.map(project => ({ ...project, instructions: '保留已保存的项目说明。' as string | null, archivedAt: options.archived ? NOV_8 : null }));
  await mockLive(
    page,
    { threads: [THREAD], messages: [], projects: PROJECTS },
    (p, route: Route, json) => {
      if (p === '/api/projects') {
        if (projectsReply === 'hang') return new Promise<void>(() => {});
        if (projectsReply === 'fail' || (options.projectRefreshFails && projectPatches.length > 0)) return json({ error: 'boom' }, 500);
        return json(projects);
      }
      if (p.startsWith('/api/projects/') && route.request().method() === 'PATCH') {
        const body = route.request().postDataJSON() as { instructions: string | null };
        projectPatches.push(body);
        const index = projects.findIndex((project) => p.endsWith(project.id));
        const project = projects[index];
        if (project === undefined) return json({ error: 'missing project' }, 404);
        const result = { ...project, ...body };
        projects[index] = result;
        return options.patchGate === undefined ? json(result) : options.patchGate.then(() => json(result));
      }
      if (p.endsWith('/branches')) {
        return json({ defaultBranch: 'main', branches: [{ name: 'main', isDefault: true }] });
      }
      if (p.endsWith('/repo-instructions')) {
        const pid = p.split('/')[3] ?? '';
        return json({ files: repoInstructions[pid] ?? [] });
      }
      if (p === '/api/teams/t1/memory-edits' && route.request().method() === 'POST') {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        editPosts.push(body);
        if (options.editReply === 'fail') return json({ error: 'boom' }, 500);
        edit = {
          id: 'me-1',
          teamId: 't1',
          status: 'working',
          attempt: 1,
          instruction: body.text,
          file: body.file ?? null,
          projectId: body.projectId ?? null,
          reply: null,
          receipts: [],
          createdAt: NOV_8,
          updatedAt: NOV_8,
        };
        return json(edit, 201);
      }
      if (p === '/api/teams/t1/memory-edits/current') {
        if (edit !== null && options.editReply !== 'clarify' && options.editReply !== 'fail') {
          edit = {
            ...edit,
            status: 'done',
            receipts: [
              {
                id: 'mr-1',
                editId: 'me-1',
                callId: 'call-1',
                tool: 'update_memory',
                scope: 'team',
                file: '验证命令',
                beforeVersion: 'v1',
                afterVersion: 'v2',
                before: options.editReceipt?.before ?? '推送代码前先跑受影响的测试。',
                after: options.editReceipt?.after ?? '推送代码前只跑 vitest。',
                summary: '更新验证命令',
                createdAt: NOV_8,
              },
            ],
          };
        }
        if (edit !== null && options.editReply === 'clarify') {
          edit = { ...edit, status: 'awaiting_input', reply: '要改哪一条？' };
        }
        return json(edit);
      }
      if (p.match(/\/api\/teams\/t1\/memory-edits\/[^/]+\/stop$/)) {
        if (edit !== null) edit = { ...edit, status: 'stopped' };
        return json(edit);
      }
      if (p === '/api/teams/t1/memories') {
        if (deleted.length > 0 && options.refreshFails) return json({ error: 'boom' }, 500);
        if (deleted.length > 0 && options.refresh !== undefined)
          return options.refresh.then(() => json(memories));
        if (listReply === 'hang') return new Promise<void>(() => {});
        if (listReply === 'fail') return json({ error: 'boom' }, 500);
        return json(memories);
      }
      if (p.startsWith('/api/teams/t1/memories/') && route.request().method() === 'PATCH') {
        if (options.updateFails) return json({ error: 'boom' }, 500);
        if (options.updateError !== undefined) {
          return json({ error: options.updateError.error }, options.updateError.status);
        }
        const id = p.split('/').pop() ?? '';
        const body = route.request().postDataJSON() as Record<string, string>;
        memoryPatches.push({ id, body });
        const index = memories.findIndex((memory) => memory.id === id);
        const prior = memories[index];
        if (prior === undefined) return json({ error: 'missing memory' }, 404);
        const successor = {
          ...prior,
          id: `${id}-s1`,
          title: body.title ?? prior.title,
          content: body.content ?? prior.content,
          updatedAt: prior.updatedAt + 1,
        };
        memories[index] = successor;
        return json(successor);
      }
      if (p.startsWith('/api/teams/t1/memories/') && route.request().method() === 'DELETE') {
        if (options.deleteFails) return json({ error: 'boom' }, 500);
        const id = p.split('/').pop() ?? '';
        deleted.push(id);
        memories.splice(
          memories.findIndex((memory) => memory.id === id),
          1,
        );
        return route.fulfill({ status: 204, body: '' });
      }
      return undefined;
    },
  );
  return {
    deleted,
    projectPatches,
    memoryPatches,
    editPosts,
    recover: () => {
      listReply = 'ok';
      projectsReply = 'ok';
    },
  };
}

const memoryPanel = (page: Page) => page.getByTestId('memory-side-panel');

/** Team memory lives in the drawer: 高级 → 记忆 (on the phone 高级 is a tab of the bottom bar). */
async function openMemoryPanel(page: Page) {
  const drawer = page.locator('aside.side-panel');
  const narrow = (page.viewportSize()?.width ?? 1440) < 640;
  if (narrow) {
    await page
      .getByRole('navigation', { name: '对话和面板分区' })
      .getByRole('link', { name: '高级' })
      .click();
  } else {
    await expect(page.getByTestId('drawer-toggle')).toBeVisible();
    if ((await drawer.count()) === 0) await page.getByTestId('drawer-toggle').click();
    await drawer.getByTestId('drawer-tab-advanced').click();
  }
  await drawer.getByTestId('advanced-row-memory').click();
  await expect(memoryPanel(page)).toBeVisible();
}

async function openMemory(page: Page, options: MockOptions = {}) {
  const control = await mockMemory(page, options);
  await page.goto('/app');
  await openMemoryPanel(page);
  return control;
}

async function openProjectMemory(page: Page, options: MockOptions = {}) {
  const control = await mockMemory(page, options);
  await page.goto('/app/project/p-notes/settings?tab=memory');
  return control;
}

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

const memoryRow = (page: Page, title: string) =>
  page.getByRole('button', { name: `打开记忆：${title}` });

// The detail dialog keeps the file's actions behind one 更多操作 button in its head.
async function fileAction(page: Page, dialog: Locator, name: '编辑' | '删除…') {
  await dialog.getByTestId('dialog-head').getByRole('button', { name: '更多操作' }).click();
  await page.getByRole('menuitem', { name }).click();
}

test('the drawer memory page lists team memory only, with no scope headings or count', async ({
  page,
}) => {
  await openMemory(page);
  const list = page.getByTestId('memory-list');
  await expect(list).toBeVisible();
  await expect(list.getByRole('heading')).toHaveText(['自动记忆', '可自动注入', '记忆文件']);
  await expect(page.getByRole('heading', { name: /团队|Field Notes|Harbor API/ })).toHaveCount(0);
  await expect(page.getByText('记忆', { exact: true })).toHaveCount(1);
  await expect(page.getByText(/\d+ \/ \d+/)).toHaveCount(0);
  await expect(list.getByRole('button', { name: /打开记忆/ })).toHaveText([
    /验证命令/,
    /评审交接/,
    /代码风格/,
  ]);
  await expect(list.getByRole('list').getByRole('textbox')).toHaveCount(0);
  await expect(page.getByPlaceholder('告诉 Coordinator 要记住或改什么')).toHaveCount(1);

  const verify = memoryRow(page, '验证命令');
  await expect(verify).toContainText('推送代码前先跑受影响的测试。');
  await expect(verify).not.toContainText('单测用');
  await expect(verify).toContainText('更新于 11月8日');
  await expect(
    page.getByTestId('memory-list').locator('[data-slot="list-card"], [data-slot="card"]'),
  ).toHaveCount(0);

  const geometry = await verify.evaluate((el) => {
    const item = el.parentElement?.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return { rowWidth: box.width, itemWidth: item?.width, shadow: getComputedStyle(el).boxShadow };
  });
  expect(geometry.rowWidth).toBe(geometry.itemWidth);
  await verify.hover();
  expect(await verify.evaluate((el) => getComputedStyle(el).boxShadow)).toBe(geometry.shadow);
  await settled(page);
  await evidenceShot(page, 'memory-list-hover.png');
});

test('project settings has a 记忆 tab laid out like the Claude Code project memory page', async ({
  page,
}) => {
  await openProjectMemory(page);
  const list = page.getByTestId('memory-list');
  await expect(list.getByRole('heading')).toHaveText([
    '项目说明',
    '自动记忆',
    '可自动注入',
    '记忆文件',
  ]);
  await expect(list.getByRole('heading', { name: 'Field Notes' })).toHaveCount(0);
  await expect(list.getByRole('textbox', { name: '项目说明' })).toHaveValue('保留已保存的项目说明。');
  await expect(list.getByText('11 / 16,000')).toBeVisible();
  await expect(list.getByRole('button', { name: /打开记忆/ })).toHaveText([/无障碍检查/, /发布交接/]);
  await expect(page.getByTestId('project-instructions-input')).toHaveCount(1);
  await settled(page);
  await evidenceShot(page, 'project-memory.png');
});

test('the project settings general section does not carry the instructions editor', async ({
  page,
}) => {
  await mockMemory(page);
  await page.goto('/app/project/p-notes/settings');
  await expect(page.getByRole('link', { name: '通用', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(page.getByTestId('project-instructions-input')).toHaveCount(0);
  await expect(page.getByTestId('memory-list')).toHaveCount(0);
});

test('project instructions save from the project memory tab', async ({ page }) => {
  const { projectPatches } = await openProjectMemory(page);
  const list = page.getByTestId('memory-list');
  const input = list.getByRole('textbox', { name: '项目说明' });
  await expect(list.getByRole('button', { name: /^保存/ })).toHaveCount(0);
  await input.fill('  仓库内容用英文。  ');
  await expect(list.getByText('12 / 16,000')).toBeVisible();
  await input.blur();
  await expect.poll(() => projectPatches).toEqual([{ instructions: '仓库内容用英文。' }]);
});

test('a project memory found in search opens under its own project, where the panel lists it', async ({ page }) => {
  await mockMemory(page);
  await page.goto('/app');
  const search = page.getByRole('dialog', { name: '搜索' });
  await pressAndExpect(page, 'Meta+k', search);
  await search.getByRole('combobox', { name: '搜索' }).fill('发布交接');
  await search.locator('[data-row-kind="memory"]').filter({ hasText: '发布交接' }).click();
  await expect(page).toHaveURL(/project=p-notes/);
  await expect(memoryRow(page, '发布交接')).toBeVisible();
});

test('a project memory opens the same detail dialog with the project as scope', async ({
  page,
}) => {
  await openProjectMemory(page);
  await memoryRow(page, '发布交接').click();
  const dialog = page.getByRole('dialog', { name: '发布交接' });
  await expect(dialog.getByText('Field Notes · 可检索 · 不自动注入')).toBeVisible();
  await expect(dialog.getByTestId('dialog-head').getByRole('button', { name: '更多操作' })).toBeVisible();
});

test('a row opens the detail dialog: updated, summary, details, with Delete in the header', async ({
  page,
}) => {
  await openMemory(page);
  await memoryRow(page, '验证命令').click();
  const dialog = page.getByRole('dialog', { name: '验证命令' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('团队 · 核心')).toBeVisible();
  await expect(dialog.locator('dt')).toHaveText(['更新于', '概要', '详情']);
  await expect(dialog.locator('dd').nth(1)).toHaveText('推送代码前先跑受影响的测试。');
  await expect(dialog.locator('dd li')).toHaveText(['单测用 --changed', '界面改动再跑受影响的 e2e']);
  const head = dialog.getByTestId('dialog-head');
  await expect(head.getByRole('button', { name: '更多操作' })).toBeVisible();
  await expect(head.getByRole('button', { name: '更多操作' })).not.toBeFocused();
  await settled(page);
  await evidenceShot(page, 'memory-detail.png');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(memoryRow(page, '验证命令')).toBeFocused();
});

test('a memory file written in Markdown reads as text: plain summary, numbered steps, code', async ({
  page,
}) => {
  const checklist = row(
    'm-checklist',
    'release-checklist.md',
    '# 发布检查清单\n\n1. rebase 后跑 `preflight`。\n2. 盯 CI 到绿。\n',
    null,
    NOV_8 - DAY,
    'searchable',
  );
  await openMemory(page, { memories: [...MEMORIES, checklist] });
  await memoryRow(page, 'release-checklist.md').click();
  const dialog = page.getByRole('dialog', { name: 'release-checklist.md' });
  await expect(dialog.locator('dd').nth(1)).toHaveText('发布检查清单');
  await expect(dialog.locator('dd ol > li')).toHaveText(['rebase 后跑 preflight。', '盯 CI 到绿。']);
  await expect(dialog.locator('dd code')).toHaveText('preflight');
});

test('on a phone the detail head keeps the file name and its scope line whole, its actions behind one button', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const checklist = row(
    'm-checklist',
    'release-checklist.md',
    '# 发布检查清单\n\n1. rebase 后跑 `preflight`。\n',
    null,
    NOV_8 - DAY,
    'searchable',
  );
  await openMemory(page, { memories: [...MEMORIES, checklist] });
  await memoryRow(page, 'release-checklist.md').click();
  const head = page.getByRole('dialog', { name: 'release-checklist.md' }).getByTestId('dialog-head');
  const lineCount = (text: string) =>
    head.getByText(text, { exact: true }).evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
    });
  expect(await lineCount('release-checklist.md')).toBe(1);
  expect(await lineCount('团队 · 可检索 · 不自动注入')).toBe(1);
  const actions = head.locator('[data-slot="dialog-head-action"]').getByRole('button');
  await expect(actions).toHaveCount(1);
  await expect(actions).toHaveAccessibleName('更多操作');
  await expect(actions).toHaveText('');
});

test('a searchable memory says it is not injected automatically', async ({ page }) => {
  await openMemory(page);
  await memoryRow(page, '代码风格').click();
  const dialog = page.getByRole('dialog', { name: '代码风格' });
  await expect(dialog.getByText('团队 · 可检索 · 不自动注入')).toBeVisible();
  await expect(dialog.locator('dt')).toHaveText(['更新于', '概要']);
});

test('delete confirms first, then removes the row and closes both dialogs', async ({ page }) => {
  const { deleted } = await openMemory(page);
  await memoryRow(page, '评审交接').click();
  await fileAction(page, page.getByRole('dialog', { name: '评审交接' }), '删除…');
  const confirm = page.getByRole('alertdialog', { name: '删除这条记忆' });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('只删除这条记忆，不影响保存它的对话。');
  await settled(page);
  await evidenceShot(page, 'memory-delete-confirm.png');
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(page.getByRole('dialog', { name: '评审交接' })).toHaveCount(0);
  expect(deleted).toEqual(['m-review']);
  await expect(memoryRow(page, '评审交接')).toHaveCount(0);
});

test('a failed delete keeps the row and says so in the confirmation', async ({ page }) => {
  await openMemory(page, { deleteFails: true });
  await memoryRow(page, '代码风格').click();
  await fileAction(page, page.getByRole('dialog', { name: '代码风格' }), '删除…');
  const confirm = page.getByRole('alertdialog', { name: '删除这条记忆' });
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm.getByRole('alert')).toHaveText('没有删除成功，记忆保持原样，请重试。');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(page.getByRole('dialog', { name: '代码风格' })).toBeVisible();
  await expect(memoryPanel(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '代码风格' })).toBeHidden();
  await expect(memoryRow(page, '代码风格')).toBeVisible();
});

test('edit a core memory inline: save PATCHes the changed text and follows the successor', async ({
  page,
}) => {
  const { memoryPatches } = await openMemory(page);
  await memoryRow(page, '验证命令').click();
  const dialog = page.getByRole('dialog', { name: '验证命令' });
  await fileAction(page, dialog, '编辑');
  const editor = dialog.getByTestId('memory-edit-content');
  await expect(editor).toBeVisible();
  await expect(editor).toHaveValue(
    '推送代码前先跑受影响的测试。\n- 单测用 --changed\n- 界面改动再跑受影响的 e2e',
  );
  await expect(dialog.getByTestId('memory-edit-title')).toHaveCount(0);
  const save = dialog.getByRole('button', { name: '保存' });
  await expect(save).toBeDisabled();
  await editor.fill('推送代码前先跑受影响的测试。\n- 单测用 --changed\n- 发布前再跑一次 e2e');
  await expect(save).toBeEnabled();
  await save.click();
  await expect.poll(() => memoryPatches.length).toBe(1);
  expect(memoryPatches[0]?.id).toBe('m-verify');
  expect(memoryPatches[0]?.body).toEqual({
    content: '推送代码前先跑受影响的测试。\n- 单测用 --changed\n- 发布前再跑一次 e2e',
  });
  const updated = page.getByRole('dialog', { name: '验证命令' });
  await expect(updated.getByTestId('memory-edit-content')).toHaveCount(0);
  await expect(updated).toContainText('发布前再跑一次 e2e');
  await updated.getByRole('button', { name: '关闭' }).click();
  await expect(updated).toBeHidden();
  await expect(memoryRow(page, '验证命令')).toBeVisible();
});

test('edit a searchable memory shows the file name and PATCHes renames', async ({ page }) => {
  const { memoryPatches } = await openMemory(page);
  await memoryRow(page, '代码风格').click();
  const dialog = page.getByRole('dialog', { name: '代码风格' });
  await fileAction(page, dialog, '编辑');
  const title = dialog.getByTestId('memory-edit-title');
  await expect(title).toBeVisible();
  await expect(title).toHaveValue('代码风格');
  await title.fill('code-style.md');
  await dialog.getByRole('button', { name: '保存' }).click();
  await expect.poll(() => memoryPatches.length).toBe(1);
  expect(memoryPatches[0]?.body).toEqual({ title: 'code-style.md' });
  await expect(page.getByRole('dialog', { name: 'code-style.md' })).toBeVisible();
});

test('cancel leaves the memory untouched and sends no write', async ({ page }) => {
  const { memoryPatches } = await openMemory(page);
  await memoryRow(page, '评审交接').click();
  const dialog = page.getByRole('dialog', { name: '评审交接' });
  await fileAction(page, dialog, '编辑');
  await dialog.getByTestId('memory-edit-content').fill('改动后的内容');
  await dialog.getByRole('button', { name: '取消' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '放弃修改' }).click();
  await expect(dialog.getByTestId('memory-edit-content')).toHaveCount(0);
  await expect(dialog).toContainText('交给评审前写清验收证据。');
  expect(memoryPatches).toEqual([]);
});

test('a failed save keeps the edit open and says so', async ({ page }) => {
  const { memoryPatches } = await openMemory(page, { updateFails: true });
  await memoryRow(page, '代码风格').click();
  const dialog = page.getByRole('dialog', { name: '代码风格' });
  await fileAction(page, dialog, '编辑');
  await dialog.getByTestId('memory-edit-content').fill('新的内容');
  await dialog.getByRole('button', { name: '保存' }).click();
  await expect(dialog.getByRole('alert')).toHaveText(
    '没有保存成功，原内容保持不变，请重试。',
  );
  expect(memoryPatches).toEqual([]);
  await expect(dialog.getByTestId('memory-edit-content')).toHaveValue('新的内容');
  await dialog.getByRole('button', { name: '取消' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '放弃修改' }).click();
  await expect(dialog).toContainText('命名表达意图，不写注释。');
});

test('rename validation explains unsafe names, reserved index, and 409 conflicts', async ({ page }) => {
  await openMemory(page, {
    updateError: { status: 409, error: 'memory file memory/other.md already exists' },
  });
  await memoryRow(page, '代码风格').click();
  const dialog = page.getByRole('dialog', { name: '代码风格' });
  await fileAction(page, dialog, '编辑');
  const title = dialog.getByTestId('memory-edit-title');
  const save = dialog.getByRole('button', { name: '保存' });

  await title.fill('../escape');
  await expect(save).toBeDisabled();
  await expect(dialog.getByRole('alert')).toHaveText('文件名格式有误，不能包含路径或以点开头。');

  await title.fill('MEMORY.md');
  await expect(save).toBeDisabled();
  await expect(dialog.getByRole('alert')).toHaveText('MEMORY.md 为索引保留名称，请使用其他文件名。');

  await title.fill('other-v2');
  await expect(save).toBeEnabled();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await save.click();
  await expect(dialog.getByRole('alert')).toHaveText('已有同名记忆文件，请使用其他文件名。');

  await title.fill('code-style-v2');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(dialog.getByTestId('memory-edit-title-hint')).toHaveText(
    '保存时自动补全为 code-style-v2.md',
  );
  await title.fill('');
  await expect(save).toBeDisabled();
  await expect(dialog.getByTestId('memory-edit-title-hint')).toHaveText('请输入文件名。');
});

test('rename without .md suffix previews and saves normalized .md filename', async ({ page }) => {
  const { memoryPatches } = await openMemory(page);
  await memoryRow(page, '代码风格').click();
  const dialog = page.getByRole('dialog', { name: '代码风格' });
  await fileAction(page, dialog, '编辑');
  const title = dialog.getByTestId('memory-edit-title');
  const hint = dialog.getByTestId('memory-edit-title-hint');
  const save = dialog.getByRole('button', { name: '保存' });

  await title.fill('code-style-v2');
  await expect(hint).toHaveText('保存时自动补全为 code-style-v2.md');
  await expect(save).toBeEnabled();
  await save.click();
  await expect.poll(() => memoryPatches.length).toBe(1);
  expect(memoryPatches[0]?.body).toEqual({ title: 'code-style-v2.md' });

  const renamed = page.getByRole('dialog', { name: 'code-style-v2.md' });
  await expect(renamed).toBeVisible();
  await fileAction(page, renamed, '编辑');
  const renamedTitle = renamed.getByTestId('memory-edit-title');
  const renamedSave = renamed.getByRole('button', { name: '保存' });
  await expect(renamed.getByTestId('memory-edit-title-hint')).toHaveText(
    '可省略 .md 后缀，保存时自动补全',
  );
  await renamedTitle.fill('code-style-v2');
  await expect(renamedSave).toBeDisabled();
});

test('loading shows row-shaped skeletons, not an empty list', async ({ page }) => {
  await openMemory(page, { list: 'hang' });
  await expect(page.getByRole('status', { name: '正在加载记忆' })).toBeVisible();
  await expect(page.getByText(/还没有/)).toHaveCount(0);
  await settled(page);
  await evidenceShot(page, 'memory-loading.png');
});

test('a failed read says so and retries, never claiming the list is empty', async ({ page }) => {
  const control = await openMemory(page, { list: 'fail' });
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('记忆未能加载，请重试。', { timeout: 15_000 });
  await expect(page.getByText(/还没有/)).toHaveCount(0);
  await settled(page);
  await evidenceShot(page, 'memory-error.png');
  control.recover();
  await alert.getByRole('button', { name: '重试' }).click();
  await expect(page.getByTestId('memory-list')).toBeVisible();
});

test('with no team memory the Coordinator tab says so in one line', async ({ page }) => {
  await openMemory(page, { memories: MEMORIES.filter((memory) => memory.projectId !== null) });
  await expect(page.getByText('Coordinator 尚未记录团队笔记。')).toBeVisible();
  await expect(page.getByRole('button', { name: /打开记忆/ })).toHaveCount(0);
  await settled(page);
  await evidenceShot(page, 'memory-empty.png');
});

test('a project with no memory still shows its instructions and one empty line', async ({
  page,
}) => {
  await openProjectMemory(page, { memories: [] });
  const list = page.getByTestId('memory-list');
  await expect(list.getByRole('textbox', { name: '项目说明' })).toBeVisible();
  await expect(list.getByText('Coordinator 尚未在这个项目里记录笔记。')).toBeVisible();
  await expect(list.getByRole('heading')).toHaveText(['项目说明', '自动记忆']);
});

test('on a phone each row is two lines and nothing scrolls sideways', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openMemory(page);
  const verify = memoryRow(page, '验证命令');
  await expect(verify).toBeVisible();
  const lines = await verify.evaluate((el) => {
    const [title, summary, date] = ['memory-title', 'memory-summary', 'memory-date'].map((id) =>
      el.querySelector(`[data-slot="${id}"]`)?.getBoundingClientRect(),
    );
    return {
      titleTop: title?.top,
      dateTop: date?.top,
      summaryTop: summary?.top,
      titleBottom: title?.bottom,
    };
  });
  expect(Math.abs((lines.titleTop ?? 0) - (lines.dateTop ?? 99))).toBeLessThan(4);
  expect(lines.summaryTop ?? 0).toBeGreaterThanOrEqual(lines.titleBottom ?? 99);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await settled(page);
  await evidenceShot(page, 'memory-list-phone.png');
});

for (const last of [false, true]) {
  test(`successful deletion settles despite a hanging refresh, last=${last}`, async ({ page }) => {
    let release = () => {};
    const refresh = new Promise<void>(resolve => { release = resolve; });
    await openMemory(page, { memories: MEMORIES.slice(0, last ? 1 : 2), refresh });
    await memoryRow(page, '验证命令').click();
    await fileAction(page, page.getByRole('dialog', { name: '验证命令' }), '删除…');
    const refreshed = page.waitForRequest(request => request.method() === 'GET' && new URL(request.url()).pathname === '/api/teams/t1/memories');
    await page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click();
    await refreshed;
    try {
      await expect(page.getByRole('alertdialog')).toBeHidden();
      await expect(memoryRow(page, '验证命令')).toHaveCount(0);
      await settled(page);
      await expect(last ? page.getByRole('heading', { name: '自动记忆' }) : memoryRow(page, '评审交接')).toBeFocused();
    } finally { release(); }
  });

  test(`a failed post-delete refresh cannot restore a deleted row, last=${last}`, async ({ page }) => {
    const { deleted } = await openMemory(page, { memories: MEMORIES.slice(0, last ? 1 : 2), refreshFails: true });
    await memoryRow(page, '验证命令').click();
    await fileAction(page, page.getByRole('dialog', { name: '验证命令' }), '删除…');
    const failed = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/teams/t1/memories' && response.status() === 500);
    await page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }).click();
    await failed;
    await expect(page.getByRole('alertdialog')).toBeHidden();
    await expect(memoryRow(page, '验证命令')).toHaveCount(0);
    await settled(page);
    await expect(last ? page.getByRole('heading', { name: '自动记忆' }) : memoryRow(page, '评审交接')).toBeFocused();
    expect(deleted).toEqual(['m-verify']);
  });
}

for (const projects of ['hang', 'fail'] as const) {
  test(`project instructions wait for the real project when lookup is ${projects}`, async ({ page }) => {
    const control = await openProjectMemory(page, { projects });
    if (projects === 'fail') await expect(page.getByRole('heading', { name: '项目未能加载' })).toBeVisible({ timeout: 15000 });
    else await expect(page.getByLabel('正在加载项目').last()).toBeVisible();
    await expect(page.getByRole('textbox', { name: '项目说明' })).toHaveCount(0);
    if (projects === 'fail') {
      control.recover();
      await page.getByTestId('project-load-error').getByRole('button', { name: '重试' }).click();
      await expect(page.getByRole('textbox', { name: '项目说明' })).toHaveValue('保留已保存的项目说明。');
    }
  });
}

test('team memory does not depend on project lookup or claim a removed project', async ({ page }) => {
  await openMemory(page, { projects: 'hang' });
  await expect(memoryRow(page, '验证命令')).toBeVisible();
  await expect(page.getByText('已移除的项目')).toHaveCount(0);
});

test('an archived project keeps its instructions, memory and scope name', async ({ page }) => {
  await openProjectMemory(page, { archived: true });
  await expect(page.getByRole('textbox', { name: '项目说明' })).toHaveValue('保留已保存的项目说明。');
  await memoryRow(page, '无障碍检查').click();
  await expect(page.getByRole('dialog').getByText('Field Notes · 核心')).toBeVisible();
  await expect(page.getByText('已移除的项目')).toHaveCount(0);
});

test('saved instructions survive a failed projects refresh and a tab remount', async ({ page }) => {
  await openProjectMemory(page, { projectRefreshFails: true });
  const input = page.getByRole('textbox', { name: '项目说明' });
  await input.fill('  保存后仍然显示。  ');
  const failed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/projects' && response.status() === 500);
  await input.blur();
  await failed;
  await expect(input).toHaveValue('保存后仍然显示。');
  await page.getByRole('link', { name: '通用', exact: true }).click();
  await page.getByRole('link', { name: '记忆', exact: true }).click();
  await expect(input).toHaveValue('保存后仍然显示。');
});


test('edits made while instructions are saving remain a draft', async ({ page }) => {
  let release = () => {};
  const patchGate = new Promise<void>(resolve => { release = resolve; });
  await openProjectMemory(page, { patchGate });
  const input = page.getByRole('textbox', { name: '项目说明' });
  await input.fill('本次保存的内容。');
  const pending = page.waitForRequest(request => request.method() === 'PATCH');
  await input.blur();
  await pending;
  await input.fill('保存期间补充的草稿。');
  release();
  await expect.poll(() => input.inputValue()).toBe('保存期间补充的草稿。');
});


test('memory edit composer submits an instruction and shows the applied result', async ({ page }) => {
  const control = await openMemory(page);
  const input = page.getByPlaceholder('告诉 Coordinator 要记住或改什么');
  await input.fill('把验证命令改成只跑 vitest');
  await memoryPanel(page).getByRole('button', { name: '发送' }).click();
  await expect.poll(() => control.editPosts).toHaveLength(1);
  expect(control.editPosts[0].text).toBe('把验证命令改成只跑 vitest');
  await expect(page.getByText('已按你的话改了 1 处')).toBeVisible();
  await expect(page.getByTestId('memory-edit-composer').getByText('推送代码前只跑 vitest。')).toHaveCount(0);
  await expect(memoryRow(page, '验证命令')).toContainText('刚刚更新');
  await page.getByTestId('memory-edit-show-changes').click();
  const changed = page.locator('li[data-memory-id="m-verify"]');
  await expect(changed).toHaveAttribute('data-revealed', '');
  await expect(changed.getByText('- 推送代码前先跑受影响的测试。')).toBeVisible();
  await expect(changed.getByText('+ 推送代码前只跑 vitest。')).toBeVisible();
  await expect(input).toHaveValue('');
  await evidenceShot(page, 'memory-edit-applied.png');
});


test('a one-line change to a long memory file keeps the composer one line and shows only that change on its row', async ({
  page,
}) => {
  const rules = Array.from({ length: 60 }, (_, i) => `- 第 ${i + 1} 条团队约定：保持原样。`);
  const after = [...rules.slice(0, 30), '- 发布前先跑 lint。', ...rules.slice(30)];
  await openMemory(page, {
    editReceipt: { before: `${rules.join('\n')}\n`, after: `${after.join('\n')}\n` },
  });
  const dialog = memoryPanel(page);
  await page.getByPlaceholder('告诉 Coordinator 要记住或改什么').fill('记一条：发布前先跑 lint');
  await memoryPanel(page).getByRole('button', { name: '发送' }).click();
  await expect(dialog.getByText('已按你的话改了 1 处')).toBeVisible();
  const dialogBox = await dialog.boundingBox();
  const composerBox = await dialog.getByTestId('memory-edit-composer').boundingBox();
  expect(composerBox?.height ?? Infinity).toBeLessThan((dialogBox?.height ?? 0) / 4);
  await dialog.getByTestId('memory-edit-show-changes').click();
  const diff = dialog.locator('li[data-memory-id="m-verify"] [data-slot="memory-edit-diff"]');
  await expect(diff.getByText('+ - 发布前先跑 lint。')).toBeVisible();
  await expect(diff.getByText('第 30 条团队约定', { exact: false })).toBeVisible();
  await expect(diff.getByText('第 1 条团队约定', { exact: false })).toHaveCount(0);
  await expect(diff.getByText('第 60 条团队约定', { exact: false })).toHaveCount(0);
  await expect(diff).toBeInViewport();
  await evidenceShot(page, 'memory-edit-long-file.png');
});


test('opening from a 已记住 receipt lands on that memory with only its change', async ({ page }) => {
  const memories = structuredClone(MEMORIES);
  const verify = memories[0];
  if (verify === undefined) throw new Error('fixture');
  Object.assign(verify, {
    history: [{ title: '验证命令', content: '推送代码前跑全部测试。\n- 单测用 --changed\n- 界面改动再跑受影响的 e2e', updatedAt: NOV_8 - DAY }],
  });
  await mockMemory(page, { memories });
  await page.goto('/app?memories=1&memoryId=m-verify');
  const dialog = memoryPanel(page);
  const changed = dialog.locator('li[data-memory-id="m-verify"]');
  await expect(changed).toHaveAttribute('data-revealed', '');
  await expect(changed.getByText('- 推送代码前跑全部测试。')).toBeVisible();
  await expect(changed.getByText('+ 推送代码前先跑受影响的测试。')).toBeVisible();
  await expect(changed.getByText('- 界面改动再跑受影响的 e2e', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: '验证命令' })).toHaveCount(0);
  await evidenceShot(page, 'memory-receipt-deep-link.png');
});


test('memory edit composer keeps the draft when the post fails', async ({ page }) => {
  await openMemory(page, { editReply: 'fail' });
  const input = page.getByPlaceholder('告诉 Coordinator 要记住或改什么');
  await input.fill('这条会失败');
  await memoryPanel(page).getByRole('button', { name: '发送' }).click();
  await expect(page.getByText('未能发送，内容仍在输入框里，请重试。')).toBeVisible();
  await expect(input).toHaveValue('这条会失败');
});


test('memory edit composer shows a clarification request', async ({ page }) => {
  await openMemory(page, { editReply: 'clarify' });
  const input = page.getByPlaceholder('告诉 Coordinator 要记住或改什么');
  await input.fill('改一下端口');
  await memoryPanel(page).getByRole('button', { name: '发送' }).click();
  await expect(page.getByText('要改哪一条？')).toBeVisible();
  await evidenceShot(page, 'memory-edit-clarify.png');
});


test('project memory shows live read-only repo instruction link without import card', async ({
  page,
}) => {
  await openProjectMemory(page, {
    repoInstructions: {
      'p-notes': [
        { path: 'AGENTS.md', bytes: 120 },
        { path: 'CLAUDE.md', bytes: 80 },
      ],
    },
  });
  await expect(page.getByTestId('project-repo-instructions')).toContainText(
    '已自动关联仓库 AGENTS.md、CLAUDE.md',
  );
  await expect(page.getByTestId('memory-import')).toHaveCount(0);
});

const MANY = Array.from({ length: 24 }, (_, index) =>
  row(`m-many-${index}`, `发布节奏 ${index + 1}`, '每周四晚上 8 点发 B 站。', 'p-notes', NOV_8 - index * DAY),
);

for (const memories of [[], MANY]) {
  test(`project memory has one composer pinned under the content, memories=${memories.length}`, async ({ page }) => {
    await openProjectMemory(page, { memories });
    const body = page.getByTestId('project-settings-body');
    const instructions = body.getByRole('textbox', { name: '项目说明' });
    await expect(instructions).toBeVisible();
    await expect(body.getByRole('textbox')).toHaveCount(2);
    const composer = body.getByRole('textbox', { name: '告诉 Coordinator 要记住或改什么' });
    await expect(composer).toBeVisible();
    const box = async () => {
      const [outer, field, inner] = await Promise.all([
        body.boundingBox(),
        page.getByTestId('memory-edit-composer').locator('> div').boundingBox(),
        instructions.boundingBox(),
      ]);
      return { outer: outer!, field: field!, inner: inner! };
    };
    const bottomGap = ({ outer, field }: Awaited<ReturnType<typeof box>>) =>
      Math.abs(outer.y + outer.height - 16 - (field.y + field.height));
    await expect.poll(async () => bottomGap(await box())).toBeLessThan(2);
    await expect
      .poll(async () => {
        const top = await box();
        return Math.max(
          Math.abs(top.field.x - top.inner.x),
          Math.abs(top.field.width - top.inner.width),
        );
      })
      .toBeLessThan(2);
    await body.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await expect.poll(async () => bottomGap(await box())).toBeLessThan(2);
  });
}

const MANY_TEAM = MANY.map((memory) => ({ ...memory, projectId: null }));

for (const memories of [[], MANY_TEAM]) {
  test(`the drawer memory page has one composer pinned to the drawer bottom, memories=${memories.length}`, async ({ page }) => {
    await openMemory(page, { memories });
    const panel = memoryPanel(page);
    await expect(panel.getByRole('textbox')).toHaveCount(1);
    await expect(panel.getByRole('textbox', { name: '告诉 Coordinator 要记住或改什么' })).toBeVisible();
    await settled(page);
    const surface = (selector: string) =>
      page.locator(selector).first().evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(await surface('[data-testid="memory-edit-composer"]')).toBe(
      await surface('aside.side-panel'),
    );
    const box = async () => {
      const [outer, field, inner] = await Promise.all([
        page.locator('aside.side-panel').boundingBox(),
        page.getByTestId('memory-edit-composer').locator('> div').boundingBox(),
        page.getByTestId('memory-list').boundingBox(),
      ]);
      return { outer: outer!, field: field!, inner: inner! };
    };
    const bottomGap = ({ outer, field }: Awaited<ReturnType<typeof box>>) =>
      outer.y + outer.height - (field.y + field.height);
    const resting = bottomGap(await box());
    expect(resting).toBeGreaterThanOrEqual(0);
    expect(resting).toBeLessThanOrEqual(48);
    await expect
      .poll(async () => {
        const top = await box();
        return Math.max(
          Math.abs(top.field.x - top.inner.x),
          Math.abs(top.field.width - top.inner.width),
        );
      })
      .toBeLessThan(2);
    await panel.evaluate((el) => {
      let node: HTMLElement | null = el;
      while (node !== null && node.scrollHeight <= node.clientHeight) node = node.parentElement;
      node?.scrollTo(0, node.scrollHeight);
    });
    await expect.poll(async () => Math.abs(bottomGap(await box()) - resting)).toBeLessThan(2);
  });
}
