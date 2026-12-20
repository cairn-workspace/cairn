import { expect, test } from '@playwright/test';

test('feedback route is gone — old URL redirects to the home', async ({ page }) => {
  await page.goto('/app/feedback');
  await expect(page).toHaveURL('/app');
  await expect(page.locator('[data-route="feedback"]')).toHaveCount(0);
});

const EMPTY_SCHEDULES = '/app?scenario=11&pane=tasks&tab=scheduled';
const SCHEDULES = '/app?scenario=home-c&pane=tasks&tab=scheduled';

test('the empty schedules tab has no docs button; its `新建定时` really opens the editor (#149, #1037)', async ({
  page,
}) => {
  await page.goto(EMPTY_SCHEDULES);
  await expect(page.getByTestId('tasks-empty')).toBeVisible();
  await expect(page.getByRole('button', { name: '查看文档' })).toHaveCount(0);
  const emptyNew = page.getByTestId('schedule-new');
  await expect(emptyNew).toHaveText('新建定时');
  await emptyNew.click();
  const popover = page.getByRole('dialog', { name: '新建定时' });
  await expect(popover).toBeVisible();
  await expect(popover).toContainText('这里暂无可以定时的任务');
  await popover.getByRole('button', { name: '取消' }).click();
  await expect(popover).toBeHidden();
});

test('schedules fixture face: the new schedule editor frequency list responds and Save closes it (#1037)', async ({
  page,
}) => {
  await page.goto(SCHEDULES);
  await page.getByTestId('schedule-new').click();
  const popover = page.getByRole('dialog', { name: '新建定时' });
  await expect(popover).toBeVisible();

  await popover.getByRole('combobox', { name: '频率' }).click();
  await page.getByRole('option', { name: '每周', exact: true }).click();
  await expect(popover.getByRole('combobox', { name: '频率' })).toContainText('每周');
  await expect(popover.getByRole('button', { name: /^开始日期/ })).toBeVisible();
  const save = popover.getByRole('button', { name: '保存' });
  await expect(save).toBeEnabled();
  await save.click();
  await expect(popover).toBeHidden();
});

test('machines rows carry only live controls, no dead inline buttons (#222 shipped + #1108 narrowed)', async ({
  page,
}) => {
  await page.goto('/app/settings/machines?scenario=06&machine=TlZ2sSD4EJCxjNJqVhdo_');

  await expect(page.getByTestId('machine-menu').first()).toBeVisible();

  await expect(page.locator('[data-testid="machine-item"] > div:first-child button:not([data-testid])')).toHaveCount(0);
});

test('composer toolbar drops the `语音输入` button, keeps attachment', async ({ page }) => {
  // OAR vNext has one unified Coordinator composer (the task-detail toolbar
  // was retired), so the live surface is the home composer.
  await page.goto('/app?scenario=home-c');
  await expect(page.getByTestId('chief-composer-input')).toBeVisible();
  await expect(page.locator('button[aria-label="语音输入"]')).toHaveCount(0);
  await page.locator('[data-testid="composer-plus"]:visible').click();
  await expect(page.getByRole('menuitem', { name: '添加附件' })).toBeVisible();
});

test('resources empty state drops the `查看文档` link (#307); skills empty-state main button = `新建技能` dialog (XMON-114)', async ({
  page,
}) => {
  await page.goto('/app/resources/skills?scenario=01');

  const skillsEmpty = page.getByTestId('resource-empty');
  await expect(skillsEmpty).toBeVisible();

  await expect(page.getByRole('link', { name: '查看文档' })).toHaveCount(0);

  await expect(skillsEmpty.getByRole('button', { name: '新建技能' })).toHaveText('新建技能');
  await page.goto('/app/resources/secrets?scenario=01');
  const secretsEmpty = page.getByTestId('resource-empty');
  await expect(secretsEmpty).toBeVisible();
  await expect(page.getByRole('link', { name: '查看文档' })).toHaveCount(0);
  await expect(secretsEmpty.getByRole('button', { name: '添加', exact: true })).toBeVisible();
});

test('mcp page: catalog cards connect, add-server opens a form, only importable 本机配置 rows offer 导入', async ({
  page,
}) => {
  await page.goto('/app/resources/mcp-servers?scenario=01');
  const catalog = page.getByTestId('mcp-catalog');
  await expect(catalog.locator('[data-connector-card]')).toHaveCount(40);
  await expect(page.getByTestId('resource-empty')).toHaveCount(0);
  await catalog.getByRole('button', { name: '接入 Linear' }).click();
  const signIn = page.getByRole('dialog', { name: '前往 mcp.linear.app 登录' });
  await expect(signIn).toBeVisible();
  await expect(signIn.getByTestId('mcp-signin-host')).toHaveText('mcp.linear.app');
  await signIn.getByRole('button', { name: '改用令牌' }).click();
  await expect(page.getByRole('dialog', { name: '连接 Linear' })).toBeVisible();
  await page.getByRole('button', { name: '取消' }).click();
  await catalog.getByRole('button', { name: '接入 GitHub' }).click();
  await expect(page.getByRole('dialog', { name: '连接 GitHub' })).toContainText('Pull requests');
  await page.getByRole('button', { name: '取消' }).click();
  await page.getByTestId('connect-apps-view-plugins').click();
  await page.getByTestId('mcp-add-server').click();
  await expect(page.getByRole('dialog', { name: '添加 MCP 服务器' })).toBeVisible();

  await page.goto('/app/resources/mcp-servers?scenario=mcp-manage-needs-auth');
  const manage = page.getByRole('dialog', { name: 'Cloudflare' });
  await expect(manage.getByTestId('dialog-foot').getByRole('button').last()).toHaveText('重新连接');
  await manage.getByRole('button', { name: '删除' }).click();
  const confirm = page.getByRole('alertdialog', { name: '删除连接' });
  await expect(confirm).toBeVisible();
  await expect(manage).toHaveCount(0);
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(manage).toBeVisible();

  await page.goto('/app/resources/mcp-servers?scenario=mcp-oauth-denied');
  const banner = page.getByTestId('mcp-oauth-error');
  await expect(banner).toContainText('未能连接 Linear');
  await expect(banner.getByRole('button', { name: '重试' })).toBeVisible();

  await page.goto('/app/resources/mcp-servers?scenario=07');
  const local = page.getByTestId('mcp-local');
  await expect(local.getByRole('button')).toHaveCount(1);
  await expect(local.getByRole('button', { name: '导入 playwright' })).toBeVisible();
  await expect(local).toContainText('browsermcp-mac');
  await expect(page.getByRole('dialog', { name: '设置' })).toBeVisible();
});

test('project settings drops the avatar `更换` ink (#307, supersedes the #177 chrome verdict)', async ({
  page,
}) => {
  await page.goto('/app/project/ZAQczKCu0MOAzC1ZqcFlX/settings?scenario=r2-24c');
  await expect(page.locator('.prj-set-change')).toHaveCount(0);

  await expect(page.getByTestId('project-icon-trigger')).toBeVisible();
  await expect(page.locator('span.prj-set-branch')).toBeVisible();
});

test('schedule row `更多` opens a menu and its delete asks through the confirm (#306)', async ({
  page,
}) => {
  await page.goto('/app?scenario=r3-93&pane=tasks&tab=scheduled');
  const frame = page.locator('[data-slot="schedule-row-frame"]', {
    hasText: 'r3 lifecycle probe2',
  });
  await expect(frame).toHaveCount(1);
  const more = frame.getByTestId('schedule-row-menu-button');
  await frame.hover();
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await more.click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expect(more).toHaveAttribute('aria-expanded', 'true');

  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();

  await more.click();
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: /删除/ }).click();

  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('删除定时？');
  await expect(confirm).toContainText('此操作不可撤销。');
  await expect(confirm).not.toContainText('#1');
  await confirm.getByRole('button', { name: '删除' }).click();
  await expect(confirm).toBeHidden();
});

test('skills `排序` opens the single-select listbox, picking an option closes it (#306)', async ({
  page,
}) => {
  await page.goto('/app/resources/skills?scenario=08');

  const sort = page.getByRole('button', { name: '排序' });
  await expect(sort).toHaveAttribute('aria-expanded', 'false');
  await sort.click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expect(sort).toHaveAttribute('aria-expanded', 'true');

  await expect(menu.getByRole('menuitemradio')).toHaveCount(2);
  await expect(menu.locator('[role="menuitemradio"][aria-checked="true"]')).toHaveText(/默认/);

  await menu.getByRole('menuitemradio', { name: '名称' }).click();
  await expect(menu).toBeHidden();
  await expect(page.getByTestId('resource-row')).toHaveCount(1);

  await sort.click();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
});

test('account drops the `更换` button, keeps the avatar head (#306 wontfix shipped)', async ({
  page,
}) => {
  await page.goto('/app/account?scenario=13');
  await expect(page.locator('.account-swap')).toHaveCount(0);
  await expect(page.locator('.account-avatar [data-slot="avatar"]')).toBeVisible();
});
