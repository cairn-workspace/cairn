import { expect, type Page, test } from '@playwright/test';

const SCENARIO = '/app?scenario=run-trace';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'zh'));
});

const traceToggle = (page: Page) => page.getByTestId('trace-toggle');
const traceDialog = (page: Page) => page.getByRole('dialog', { name: '运行记录' });

// The header status mark left with the 3-column port (bdbb65f0f); the trace button shows only while a run has a problem
// and carries the count for screen readers.
test('the top-right trace button opens the master-detail run log dialog, and focus returns to it', async ({
  page,
}) => {
  await page.goto(SCENARIO);
  await expect(page.getByTestId('trace-tab')).toHaveCount(0);
  await expect(traceToggle(page)).toHaveAttribute('aria-pressed', 'false');
  await expect(traceToggle(page).getByTestId('trace-badge')).toHaveText(/^[1-9]\d*$/);
  await traceToggle(page).click();
  await expect(page).toHaveURL(/trace=1/);
  await expect(traceToggle(page)).toHaveAttribute('aria-pressed', 'true');
  const dialog = traceDialog(page);
  const view = dialog.getByTestId('run-trace-view');
  await expect(view).toHaveCount(1);
  await expect(page.getByTestId('home-c').getByTestId('chief-composer-block')).toHaveCount(1);
  const inspector = page.getByTestId('run-trace-inspector');
  await expect(inspector).toHaveCount(1);
  await expect(dialog.getByTestId('run-trace-export')).toBeEnabled();
  await expect(view.locator('[data-run-row]').first()).toHaveAttribute('data-run-row', 'turn-s');
  await expect(view).toContainText('再把 CONTRIBUTING.md 的验收部分补全');
  await expect(view).toContainText('自动唤醒');
  await expect(view.getByText(/provenance=/)).toHaveCount(0);
  await view.locator('[data-run-row="turn-a"] button').first().click();
  await expect(inspector).toContainText('已创建并派工 #11，正在编写中。');
  await view.locator('[data-run-row="turn-b"] button').first().click();
  await expect(inspector).toContainText('ENOSPC: no space left on device, write');
  await dialog.getByRole('button', { name: '关闭' }).click();
  await expect(traceDialog(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(/trace=1/);
  await traceToggle(page).click();
  await expect(traceDialog(page)).toHaveCount(1);
  await dialog.getByRole('button', { name: '关闭' }).click();
  await expect(traceToggle(page)).toBeFocused();
});

// C32: a 详情 link is already marked by its underline, so hover changes its ink and paints no plate behind it.
test('a 详情 link answers hover with its ink alone, no plate behind the underline', async ({ page }) => {
  await page.goto(SCENARIO);
  const link = page.getByTestId('home-c').getByTestId('run-trace-link').first();
  await link.scrollIntoViewIfNeeded();
  const style = () =>
    link.evaluate((el) => {
      const computed = getComputedStyle(el);
      return { fill: computed.backgroundColor, ink: computed.color, line: computed.textDecorationLine };
    });
  const rest = await style();
  expect(rest.line).toBe('underline');
  await link.hover();
  await expect.poll(async () => (await style()).ink).not.toBe(rest.ink);
  expect((await style()).fill).toBe('rgba(0, 0, 0, 0)');
  await page.mouse.down();
  expect((await style()).fill).toBe('rgba(0, 0, 0, 0)');
  await page.mouse.up();
});

test('a click outside the run log closes it', async ({ page }) => {
  await page.goto(`${SCENARIO}&trace=1`);
  await expect(traceDialog(page)).toHaveCount(1);
  await page.mouse.click(4, 4);
  await expect(traceDialog(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(/trace=1/);
});

test('a failed turn opens the trace dialog on its run and its first failed step', async ({ page }) => {
  await page.goto(SCENARIO);
  await page.getByTestId('chief-turn-error').getByRole('link', { name: '详情' }).click();
  await expect(page).toHaveURL(/trace=1/);
  await expect(page).toHaveURL(/run=turn-b/);
  const inspector = page.getByTestId('run-trace-inspector');
  await expect(inspector).toContainText('ENOSPC: no space left on device, write');
  await expect(inspector).toContainText('错误');
});

test('the wake row reads as a wake, a model step reports its own usage, and one notification is one row', async ({
  page,
}) => {
  await page.goto(`${SCENARIO}&trace=1&run=turn-w`);
  const view = page.getByTestId('run-trace-view');
  const row = view.locator('[data-run-row="turn-w"]');
  await expect(row).toHaveCount(1);
  await expect(view.locator('[data-run-item="wake-turn-w"]')).toContainText('自动唤醒 · 任务失败');
  await expect(view.locator('[data-run-item^="call_notify"]')).toHaveCount(1);
  await expect(view.getByText(/使用 mcp__/)).toHaveCount(0);
  await view.locator('[data-run-item="model-turn-w-1"]').click();
  const inspector = page.getByTestId('run-trace-inspector');
  await expect(inspector).toContainText('claude-sonnet-5');
  await expect(inspector).toContainText('输入 4900 · 输出 310');
  await view.locator('[data-run-item="call_notify"]').click();
  await expect(inspector).toContainText('任务 #11 完成');
  await expect(view.locator('[data-run-item="msg-turn-w-dup"]')).toHaveCount(0);
});

test('the single-row duration strip, tabbed inspector, and header facts popover work together', async ({
  page,
}) => {
  await page.goto(`${SCENARIO}&trace=1&run=turn-b`);
  const view = page.getByTestId('run-trace-view');
  const stepsBox = await view.getByTestId('run-trace-steps').boundingBox();
  const writeStepBox = await view.locator('[data-run-item="call_write"]').boundingBox();
  expect(stepsBox).not.toBeNull();
  expect(writeStepBox).not.toBeNull();
  if (stepsBox !== null && writeStepBox !== null) {
    expect(writeStepBox.y + writeStepBox.height).toBeLessThanOrEqual(stepsBox.y + stepsBox.height + 2);
  }
  const overview = view.getByTestId('run-trace-overview');
  await expect(overview.locator('[data-overview-item]')).toHaveCount(8);
  const overviewBox = await overview.boundingBox();
  const lastSegmentBox = await overview.locator('[data-overview-item]').last().boundingBox();
  expect(overviewBox).not.toBeNull();
  expect(lastSegmentBox).not.toBeNull();
  if (overviewBox !== null && lastSegmentBox !== null) {
    expect(lastSegmentBox.x + lastSegmentBox.width).toBeLessThanOrEqual(
      overviewBox.x + overviewBox.width + 1,
    );
  }
  await overview.locator('[data-overview-item="call_ls"]').click();
  const inspector = page.getByTestId('run-trace-inspector');
  await expect(inspector).toContainText(/第 4 步/);
  await overview.locator('[data-overview-item="call_write"]').click();
  await expect(inspector).toContainText(/第 7 步/);
  await expect.poll(() => inspector.locator('h3').allInnerTexts()).toContain('错误');
  const headings = await inspector.locator('h3').allInnerTexts();
  expect(headings.indexOf('错误')).toBeGreaterThan(-1);
  expect(headings.indexOf('错误')).toBeLessThan(headings.indexOf('参数'));
  await overview.locator('[data-overview-item="call_ls"]').click();
  await expect(view.locator('[data-run-item="call_ls"] button')).toHaveAttribute('aria-current', 'true');
  await inspector.getByRole('tab', { name: '结果' }).click();
  await expect(inspector).toContainText('acceptance.md');
  await inspector.getByRole('tab', { name: '时间' }).click();
  await expect(inspector).toContainText('记录的开始和结束');
  await view.getByRole('textbox', { name: '搜索轨迹' }).fill('grep');
  await expect(view.locator('[data-run-item]')).toHaveCount(1);
  await view.getByRole('textbox', { name: '搜索轨迹' }).fill('');
  await view.getByTestId('run-trace-stats').getByRole('button', { name: /tokens/ }).click();
  await expect(page.getByText('缓存读')).toHaveCount(1);
  await expect(page.getByText('12000')).toHaveCount(1);
  await page.keyboard.press('Escape');
});

test('the scope popover switches conversations, quiet wakes fold and expand, and 1-step turns omit the strip', async ({
  page,
}) => {
  await page.goto('/app?scenario=run-trace-busy&trace=1&run=turn-r');
  const view = traceDialog(page).getByTestId('run-trace-view');
  const errored = view.locator('[data-run-item="call-r-todo-1"]');
  await expect(errored.locator('button')).toHaveAttribute('aria-current', 'true');
  await expect(errored.locator('[data-kind-badge="problem"]')).toHaveCount(1);
  await expect(view.locator('[data-run-row="turn-r6"] [data-trace-state="failed"]')).toHaveCount(1);
  await expect(view.locator('[data-run-row="turn-r5"] [data-trace-state="done"]')).toHaveCount(1);
  await expect(page.getByTestId('run-trace-inspector').getByRole('heading', { level: 3 }).first()).toHaveText(
    '第 6 轮 · 第 12 步',
  );

  const fold = view.getByTestId('wake-fold-row').first();
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(view.locator('[data-run-row="turn-r-q1"]')).toHaveCount(0);
  await fold.click();
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await expect(view.locator('[data-run-row="turn-r-q1"]')).toHaveCount(1);
  await view.locator('[data-run-row="turn-r-q1"] button').first().click();
  await expect(view.getByTestId('run-trace-overview')).toHaveCount(0);
  await expect(view.getByTestId('run-trace-stats')).toContainText('本轮 1 步');

  const scopeButton = traceDialog(page).getByTestId('run-trace-scope');
  await expect(scopeButton).toContainText('dogfood-e1-1128');
  await scopeButton.click();
  const rail = page.getByTestId('run-trace-rail');
  await expect(rail.locator('[data-rail-entry="p-idle-q5"]')).toContainText('异常 2');
  await expect(rail.locator('[data-rail-entry="p-dogfood"]')).toHaveAttribute('aria-current', 'true');
  await expect(rail.locator('[data-rail-task]')).toHaveCount(2);
  await rail.locator('[data-rail-entry="p-idle-q5"]').click();
  await expect(page.getByTestId('run-trace-rail')).toHaveCount(0);
  await expect(page).toHaveURL(/project=p-idle-q5/);
  await expect(page).toHaveURL(/chat=1/);
  await expect(page).toHaveURL(/trace=1/);
  await expect(page).not.toHaveURL(/run=turn-r/);
  await expect(traceDialog(page)).toHaveCount(1);
  // The scope names the project whose page is now open, even though it has no Coordinator thread of its own yet.
  await expect(scopeButton).toContainText('Idle Memory Default Q5Z1');
});

test('the wake filter and the problems filter keep only their runs', async ({ page }) => {
  await page.goto(`${SCENARIO}&trace=1`);
  const view = page.getByTestId('run-trace-view');
  await page.getByTestId('trace-filter-problems').click();
  await expect(view.locator('[data-run-row="turn-b"]')).toHaveCount(1);
  await expect(view.locator('[data-run-row="turn-a"]')).toHaveCount(0);
  await page.getByTestId('trace-filter-problems').click();
  await expect(view.locator('[data-run-row="turn-a"]')).toHaveCount(1);
  await page.getByTestId('trace-filter-wake').click();
  await expect(view.locator('[data-run-row="turn-w"]')).toHaveCount(1);
  await expect(view.locator('[data-run-row="turn-b"]')).toHaveCount(0);
});

test('an empty conversation shows the same dialog and one empty sentence', async ({ page }) => {
  await page.goto('/app?scenario=run-trace-empty&trace=1');
  const view = page.getByTestId('run-trace-view');
  await expect(view).toHaveCount(1);
  await expect(page.getByTestId('run-trace-empty')).toHaveText('暂无轨迹');
  await expect(page.getByTestId('run-trace-inspector')).toHaveCount(0);
});

test('an old run bookmark opens the same run log dialog', async ({ page }) => {
  await page.goto('/app/runs/turn-b?scenario=run-trace');
  await expect(page).toHaveURL(/\/app\?/);
  await expect(page).toHaveURL(/trace=1/);
  await expect(page).toHaveURL(/run=turn-b/);
  const view = traceDialog(page).getByTestId('run-trace-view');
  await expect(view.locator('[data-run-row="turn-b"]')).toHaveCount(1);
  await expect(page.getByTestId('run-trace-inspector')).toHaveCount(1);
});

test('a stopped step is described as stopped, not as an error', async ({ page }) => {
  await page.goto(`${SCENARIO}&trace=1&run=turn-s`);
  const inspector = page.getByTestId('run-trace-inspector');
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText('已停止');
  await expect(inspector).not.toContainText('报错');
});

test("a task run's error step names no Coordinator, which does not run that task", async ({ page }) => {
  await page.goto(`${SCENARIO}&trace=1&run=build-f`);
  const inspector = page.getByTestId('run-trace-inspector');
  await expect(inspector).toContainText('报错');
  await expect(inspector).not.toContainText('Coordinator');
});

test('Escape closes the run log dialog', async ({ page }) => {
  await page.goto(SCENARIO);
  await traceToggle(page).click();
  await expect(page.getByTestId('run-trace-view')).toHaveCount(1);
  const search = page.getByRole('textbox', { name: '搜索轨迹' });
  await search.fill('turn');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('run-trace-view')).toHaveCount(1);
  await search.blur();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('run-trace-view')).toHaveCount(0);
  await expect(page.getByTestId('chief-composer-input').first()).toHaveCount(1);
  await expect(page).not.toHaveURL(/trace=1/);
});

test('390px opens the run log from the same top-right trace button as a full-height sheet with one pane at a time', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(SCENARIO);
  await expect(traceToggle(page)).toHaveAccessibleName('运行记录');
  await expect(traceToggle(page).getByTestId('trace-badge')).toHaveText(/^[1-9]\d*$/);
  await traceToggle(page).click();
  const view = traceDialog(page).getByTestId('run-trace-view');
  await expect(view).toHaveCount(1);
  await expect.poll(async () => (await traceDialog(page).boundingBox())?.width).toBe(390);
  await expect
    .poll(async () => (await traceDialog(page).boundingBox())?.height ?? 0)
    .toBeGreaterThan(800);
  await expect(page.getByTestId('run-trace-inspector')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await view.locator('[data-run-row="turn-w"] button').first().click();
  const inspector = page.getByTestId('run-trace-inspector');
  await expect(inspector).toHaveCount(1);
  await view.getByRole('button', { name: '返回轨迹' }).click();
  await expect(page.getByTestId('run-trace-inspector')).toHaveCount(0);

  await page.goto(`${SCENARIO}&trace=1&run=missing-run-id`);
  const missingView = traceDialog(page).getByTestId('run-trace-view');
  await expect(missingView).toContainText('未能加载，重试');
  await missingView.getByRole('button', { name: '返回轨迹' }).click();
  await expect(missingView.locator('[data-run-row="turn-s"]')).toHaveCount(1);
});

async function redMarks(page: Page, selector: string): Promise<number> {
  return page.evaluate((sel) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--destructive)';
    document.body.append(probe);
    const red = getComputedStyle(probe).color;
    probe.remove();
    const root = document.querySelector(sel);
    if (root === null) return -1;
    const hits: Element[] = [];
    for (const node of root.querySelectorAll('*')) {
      const box = node.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      if (hits.some((hit) => hit.contains(node))) continue;
      const style = getComputedStyle(node);
      const inked = node.childElementCount === 0 && style.color === red;
      if (inked || style.backgroundColor === red || style.borderTopColor === red) hits.push(node);
    }
    return hits.length;
  }, selector);
}

for (const [surface, url] of [
  ['dialog', `${SCENARIO}&trace=1`],
  ['drawer', `${SCENARIO}&pane=trace`],
] as const) {
  test(`a failed run is marked red once in its row and once in its detail (${surface})`, async ({
    page,
  }) => {
    await page.goto(url);
    const row = page.locator('[data-run-row="turn-b"]');
    await expect(row).toBeVisible();
    await expect(row).toContainText('未完成');
    expect(await redMarks(page, '[data-run-row="turn-b"]')).toBe(1);
    await row.getByRole('button').first().click();
    await expect(page.getByTestId('run-trace-inspector')).toBeVisible();
    expect(await redMarks(page, '[data-testid="run-trace-steps"]')).toBe(0);
    expect(await redMarks(page, '[data-testid="run-trace-inspector"]')).toBe(0);
    expect(await redMarks(page, '[data-testid="run-trace-overview"]')).toBeGreaterThanOrEqual(1);
  });

  test(`the scope picker counts problems without a second red (${surface})`, async ({ page }) => {
    await page.goto(url);
    const scope = page.getByTestId('run-trace-scope');
    await expect(scope).toContainText(/异常 \d+/);
    expect(await redMarks(page, '[data-testid="run-trace-scope"]')).toBe(0);
    await scope.click();
    const rail = page.getByTestId('run-trace-rail');
    await expect(rail).toContainText(/异常 \d+/);
    expect(await redMarks(page, '[data-testid="run-trace-rail"]')).toBe(0);
  });
}

test('search with no matches keeps no stale run detail and shows no blank steps or inspector', async ({
  page,
}) => {
  await page.goto(`${SCENARIO}&trace=1&run=turn-b`);
  const view = page.getByTestId('run-trace-view');
  const inspector = page.getByTestId('run-trace-inspector');
  await expect(inspector).toContainText('ENOSPC: no space left on device, write');

  await view.getByRole('textbox', { name: '搜索轨迹' }).fill('zzzz-no-match');
  await expect(view.locator('[data-run-row="turn-b"]')).toHaveCount(0);
  await expect(view.locator('[data-run-row]')).toHaveCount(0);
  await expect(page.getByTestId('run-trace-steps')).toHaveCount(0);
  await expect(page.getByTestId('run-trace-inspector')).toHaveCount(0);
});

test('search keeps a run only when first line or a step matches and shows empty step state when no step matches', async ({
  page,
}) => {
  await page.goto(`${SCENARIO}&trace=1&run=build-r`);
  const view = page.getByTestId('run-trace-view');
  await expect(view.getByTestId('run-trace-steps').locator('[data-run-item]')).toHaveCount(5);

  await view.getByRole('textbox', { name: '搜索轨迹' }).fill('横向滚动');
  await expect(view.locator('[data-run-row="build-r"]')).toHaveCount(1);
  await expect(view.getByTestId('run-trace-steps')).toContainText('没有符合条件的步骤');
  await expect(view.getByTestId('run-trace-steps').locator('[data-run-item]')).toHaveCount(0);
  await expect(view.getByTestId('run-trace-inspector')).toHaveCount(0);

  await view.getByRole('textbox', { name: '搜索轨迹' }).fill('overflow');
  await expect(view.locator('[data-run-row="build-r"]')).toHaveCount(1);
  await expect(view.getByTestId('run-trace-steps').locator('[data-run-item]')).toHaveCount(2);
  await expect(view.getByTestId('run-trace-inspector')).toHaveCount(1);
});

test('a failed task trace shows task guidance instead of coordinator guidance', async ({ page }) => {
  await page.goto(`${SCENARIO}&trace=1&run=build-fail`);
  const view = page.getByTestId('run-trace-view');
  await view.locator('[data-run-item="err-build-fail"]').click();
  const inspector = page.getByTestId('run-trace-inspector');
  await expect(inspector).toContainText('Runner error: command failed');
  await expect(inspector).toContainText('这次任务运行出了问题，可以在任务页继续处理。');
  await expect(inspector).not.toContainText('再发一条消息，Coordinator 会接着这一轮继续。');
});

test('a failed coordinator trace keeps the coordinator recovery hint', async ({ page }) => {
  await page.goto(`${SCENARIO}&trace=1&run=turn-b`);
  const view = page.getByTestId('run-trace-view');
  await view.locator('[data-run-item="chief-err-turn-b"]').click();
  const inspector = page.getByTestId('run-trace-inspector');
  await expect(inspector).toContainText('再发一条消息，Coordinator 会接着这一轮继续。');
  await expect(inspector).not.toContainText('这次任务运行出了问题，可以在任务页继续处理。');
});

test('a task trace hides coordinator trigger filters and uses task search placeholder', async ({
  page,
}) => {
  await page.goto(`${SCENARIO}&trace=1&run=build-r`);
  const view = page.getByTestId('run-trace-view');
  await expect(view.getByTestId('trace-filter-all')).toHaveCount(0);
  await expect(view.getByTestId('trace-filter-sent')).toHaveCount(0);
  await expect(view.getByTestId('trace-filter-wake')).toHaveCount(0);
  await expect(view.getByRole('textbox', { name: '搜索轨迹' })).toHaveAttribute(
    'placeholder',
    '在这个任务里搜索',
  );
});

test('long run durations format as minutes instead of raw seconds', async ({ page }) => {
  await page.goto(`${SCENARIO}&trace=1&run=build-r`);
  const view = page.getByTestId('run-trace-view');
  const row = view.locator('[data-run-row="build-r"]');
  await expect(row).toContainText('11m');
  await expect(row).not.toContainText('660.0s');
});
