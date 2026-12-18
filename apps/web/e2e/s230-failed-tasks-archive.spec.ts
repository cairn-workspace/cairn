import { expect, type Page, test } from '@playwright/test';
import { mockLive, TASK, taskEntry, THREAD } from './chief-home-mock';

const panel = (page: Page) => page.getByRole('complementary', { name: '任务' });

test('failed section renders status icon (no checkbox), 1-click archive with Undo toast, and archive-all', async ({
  page,
}) => {
  const archived = new Set<string>();
  const failedA = {
    ...TASK,
    id: 'todo-fail-a',
    seqNum: 41,
    title: '拉取 GitHub 状态失败',
    phase: 'failed' as const,
    phaseAt: Date.now() - 10 * 60_000,
    owner: 'owner' as const,
    section: 'failed' as const,
    lastFailureSummary: '远端 API 返回 502',
    archivedAt: null as number | null,
  };
  const failedB = {
    ...TASK,
    id: 'todo-fail-b',
    seqNum: 42,
    title: '构建测试镜像超时',
    phase: 'failed' as const,
    phaseAt: Date.now() - 5 * 60_000,
    owner: 'owner' as const,
    section: 'failed' as const,
    lastFailureSummary: '执行机磁盘空间不足',
    archivedAt: null as number | null,
  };
  const running = {
    ...TASK,
    id: 'todo-run-1',
    seqNum: 43,
    title: '整理周报数据',
    phase: 'building' as const,
    phaseAt: Date.now() - 2 * 60_000,
    owner: null,
    section: 'working' as const,
    archivedAt: null as number | null,
  };

  const currentTodos = () =>
    [failedA, failedB, running].map((item) => ({
      ...item,
      archivedAt: archived.has(item.id) ? Date.now() : null,
      section: archived.has(item.id) ? null : item.section,
    }));

  await mockLive(page, {
    threads: [THREAD],
    messages: [],
    todos: currentTodos(),
    tasks: currentTodos()
      .filter((item) => item.section != null)
      .map((item) => taskEntry(item)),
  });

  await page.route('{http,https}://*/api/tasks**', async (route) => {
    const entries = currentTodos()
      .filter((item) => item.section != null)
      .map((item) => taskEntry(item));
    await route.fulfill({ json: { entries } });
  });

  await page.route('{http,https}://*/api/todos/*/archive', async (route) => {
    const url = new URL(route.request().url());
    const id = url.pathname.split('/')[3] ?? '';
    archived.add(id);
    const found = currentTodos().find((item) => item.id === id) ?? failedA;
    await route.fulfill({ json: found });
  });

  await page.route('{http,https}://*/api/todos/*/unarchive', async (route) => {
    const url = new URL(route.request().url());
    const id = url.pathname.split('/')[3] ?? '';
    archived.delete(id);
    const found = currentTodos().find((item) => item.id === id) ?? failedA;
    await route.fulfill({ json: found });
  });

  await page.goto('/app?pane=tasks');
  const failedSection = panel(page).locator('[data-section="failed"]');
  await expect(failedSection).toBeVisible();
  await expect(failedSection.locator('[data-slot="task-row-frame"]')).toHaveCount(2);

  const rowA = failedSection.locator('[data-slot="task-row-frame"]').filter({ hasText: '拉取 GitHub 状态失败' });
  await expect(rowA.locator('[data-slot="checkbox"]')).toHaveCount(0);
  await expect(rowA.locator('[data-slot="task-row-why"]')).toHaveCount(0);
  await expect(rowA.locator('[data-slot="task-status-icon"][data-status-icon="failed"]')).toHaveCount(1);
  await expect(rowA.locator('[data-testid="task-row-retry"]')).toBeVisible();
  await expect(rowA.locator('[data-testid="task-row-archive"]')).toBeVisible();

  await rowA.locator('[data-testid="task-row-archive"]').click();
  await expect(failedSection.locator('[data-slot="task-row-frame"]')).toHaveCount(1);
  await expect(page.getByText('已归档「拉取 GitHub 状态失败」')).toBeVisible();

  await page.getByRole('button', { name: '撤销' }).click();
  await expect(failedSection.locator('[data-slot="task-row-frame"]')).toHaveCount(2);

  await failedSection.locator('[data-testid="failed-archive-all"]').click();
  await expect(failedSection).toHaveCount(0);
  await expect(page.getByText('已归档 2 个失败任务')).toBeVisible();
});
