import { expect, type Locator, type Page, test } from '@playwright/test';
import { enterDirectory, type PickerDirectory } from './provider-picker';

const PROVIDERS = '/app/resources/providers?scenario=01';
const PROBE_VALUE = 'local-probe';

async function openPicker(page: Page) {
  await page.goto(PROVIDERS);
  await page.getByTestId('routing-add-provider').click();
  const dialog = page.getByRole('dialog', { name: '添加服务商' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function addTypedModel(page: Page, dialog: Locator, id: string) {
  await dialog.getByRole('button', { name: '添加模型', exact: true }).click();
  await page.getByLabel('搜索模型或输入 ID').fill(id);
  await page.keyboard.press('Enter');
  await expect(dialog.locator(`[data-model-chip="${id}"]`)).toBeVisible();
}

async function openCustomForm(page: Page) {
  const dialog = await openPicker(page);
  await enterDirectory(dialog, 'api-key');
  await dialog.getByRole('button', { name: '自定义端点' }).click();
  await dialog.getByRole('button', { name: /连接设置/ }).click();
  await expect(dialog.locator('#dlg-provider-id')).toBeVisible();
  return dialog;
}

async function enterPreset(page: Page, id: string, directory: PickerDirectory = 'api-key') {
  const dialog = await openPicker(page);
  await enterDirectory(dialog, directory);
  await dialog.locator(`[data-preset-id="${id}"]`).click();
  return dialog;
}

async function openDirectory(page: Page, directory: PickerDirectory) {
  const dialog = await openPicker(page);
  await enterDirectory(dialog, directory);
  return dialog;
}

test('添加服务商 opens on the onboarding page’s three directories, with no flat list and no dead submit', async ({
  page,
}) => {
  const dialog = await openPicker(page);
  await expect(dialog).toHaveAccessibleName('添加服务商');
  const directories = dialog.getByTestId('first-run-provider-directories');
  await expect(directories.getByRole('button')).toHaveCount(3);
  for (const directory of ['subscription', 'api-key', 'ollama']) {
    await expect(dialog.getByTestId(`first-run-dir-${directory}`)).toBeVisible();
  }
  await expect(dialog.locator('[data-preset-id]')).toHaveCount(0);
  await expect(dialog.locator('fieldset')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '添加' })).toHaveCount(0);
});

test('订阅 lists every plan, the runner sign-ins first; API key lists the vendors and ends with 自定义端点', async ({
  page,
}) => {
  const dialog = await openDirectory(page, 'subscription');
  await expect(dialog).toHaveAccessibleName('添加服务商');
  await expect(dialog.locator('[data-preset-id]').first()).toContainText('Claude 订阅');
  for (const id of [
    'opencode-go',
    'opencode',
    'qwen-token-plan',
    'qwen-token-plan-cn',
    'qwen-token-plan-individual',
    'xiaomi-token-plan-ams',
    'xiaomi-token-plan-cn',
    'xiaomi-token-plan-sgp',
    'kimi-coding',
    'z-ai-coding-cn',
  ]) {
    await expect(dialog.locator(`[data-preset-id="${id}"]`)).toHaveCount(1);
  }
  await expect(dialog.locator('[data-preset-id="opencode-go"]')).toContainText('OpenCode Go');
  await expect(dialog.locator('[data-preset-id="opencode"]')).toContainText('OpenCode Zen');
  await expect(dialog.locator('[data-preset-id="deepseek"]')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '自定义端点' })).toHaveCount(0);

  await dialog.getByRole('button', { name: '返回' }).click();
  await enterDirectory(dialog, 'api-key');
  await expect(dialog.locator('[data-preset-id="deepseek"]')).toHaveCount(1);
  await expect(dialog.locator('[data-preset-id^="opencode"]')).toHaveCount(0);
  await expect(dialog.getByTestId('provider-picker-custom')).toHaveText('自定义端点');
});

test('search inside a directory filters by display name and id, case-insensitive', async ({ page }) => {
  const dialog = await openDirectory(page, 'api-key');
  const search = dialog.getByLabel('搜索服务商…');
  const all = await dialog.locator('[data-preset-id]').count();
  await search.fill('deepseek');
  await expect(dialog.locator('[data-preset-id]')).toHaveCount(1);
  await expect(dialog.locator('[data-preset-id]').first()).toContainText('DeepSeek');
  await search.fill('MOONSHOT');
  await expect(dialog.locator('[data-preset-id]')).toHaveCount(2);
  await search.fill('no-such-provider');
  await expect(dialog.locator('[data-preset-id]')).toHaveCount(0);
  await expect(dialog.getByText('没有匹配的服务商')).toBeVisible();
  await search.fill('');
  await expect(dialog.locator('[data-preset-id]')).toHaveCount(all);
});

test('rows carry no badge; the wired sign-ins (GitHub Copilot, Codex device login) are offered', async ({
  page,
}) => {
  const dialog = await openDirectory(page, 'subscription');
  await expect(dialog.getByText('OAuth', { exact: true })).toHaveCount(0);
  await expect(dialog.locator('[data-preset-id]', { hasText: 'GitHub Copilot' })).toHaveCount(1);
  const codex = dialog.locator('[data-preset-id]', { hasText: 'ChatGPT 订阅' });
  await expect(codex).toBeEnabled();
  await expect(dialog.getByText('暂未开通')).toHaveCount(0);
  await dialog.getByRole('button', { name: '返回' }).click();
  await enterDirectory(dialog, 'api-key');
  await expect(dialog.locator('[data-preset-id="xai"]')).toContainText('xAI');
  await expect(dialog.locator('[data-preset-id="google-vertex"]').getByText('VertexAI')).toHaveCount(
    0,
  );
  await expect(dialog.getByText('SuperGrok')).toHaveCount(0);
});

test('the back arrow sits in the dialog header, left of the title, and walks back', async ({
  page,
}) => {
  const dialog = await enterPreset(page, 'deepseek');
  const head = dialog.getByTestId('dialog-head');
  const back = head.getByRole('button', { name: '返回' });
  await expect(back).toBeVisible();
  await expect(dialog.getByRole('button', { name: '返回' })).toHaveCount(1);
  await back.click();
  await expect(dialog.locator('[data-preset-id="deepseek"]')).toBeVisible();
  await expect(dialog.locator('#dlg-provider-apikey')).toHaveCount(0);
  await back.click();
  await expect(dialog.getByTestId('first-run-provider-directories')).toBeVisible();
  await expect(back).toHaveCount(0);
});

test('a preset form is only 名称 and API 密钥; models come from the provider once the key is in', async ({
  page,
}) => {
  const dialog = await enterPreset(page, 'deepseek');
  await expect(dialog.locator('#dlg-provider-label')).toHaveValue('DeepSeek');
  await expect(dialog.locator('#dlg-provider-apikey')).toBeVisible();
  await expect(dialog.locator('#dlg-provider-id')).toHaveCount(0);
  await expect(dialog.locator('#dlg-provider-baseurl')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: /连接设置/ })).toHaveCount(0);
  await expect(dialog.getByText('模型（至少一个）')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '添加模型', exact: true })).toHaveCount(0);
  await expect(dialog.getByText('密钥将加密存储，保存后无法再次查看。')).toHaveCount(0);
  await expect(dialog.locator('[data-model-chip]')).toHaveCount(0);

  const submit = dialog.getByRole('button', { name: '添加', exact: true });
  await expect(submit).toBeDisabled();
  await dialog.locator('#dlg-provider-apikey').fill(PROBE_VALUE);
  await expect(dialog.getByTestId('provider-key-status')).toHaveAttribute('data-phase', 'ok');
  await expect(dialog.getByTestId('provider-key-status')).toContainText('已读取 2 个模型');
  await expect(submit).toBeEnabled();

  await dialog.locator('#dlg-provider-apikey').fill('');
  await expect(dialog.getByTestId('provider-key-status')).toHaveAttribute('data-phase', 'idle');
  await expect(submit).toBeDisabled();
});

test('the API key storage sentence lives in an info tooltip instead of a paragraph', async ({
  page,
}) => {
  const dialog = await enterPreset(page, 'deepseek');
  const hint = dialog.getByRole('button', { name: '密钥将加密存储，保存后无法再次查看。' });
  await expect(hint).toBeVisible();
  await hint.hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
    '密钥将加密存储，保存后无法再次查看。',
  );
});

test('a templated preset keeps one Base URL field and blocks 添加 until the placeholders are gone', async ({
  page,
}) => {
  const dialog = await enterPreset(page, 'cloudflare-workers-ai');
  await expect(dialog.locator('#dlg-provider-baseurl')).toHaveValue(/\{CLOUDFLARE_ACCOUNT_ID\}/);
  await expect(dialog.getByRole('button', { name: /连接设置/ })).toHaveCount(0);
  const submit = dialog.getByRole('button', { name: '添加', exact: true });
  await expect(submit).toBeDisabled();
  await dialog
    .locator('#dlg-provider-baseurl')
    .fill('https://api.cloudflare.com/client/v4/accounts/acc-1/ai/v1');
  await dialog.locator('#dlg-provider-apikey').fill(PROBE_VALUE);
  await expect(dialog.getByTestId('provider-key-status')).toHaveAttribute('data-phase', 'ok');
  await expect(submit).toBeEnabled();
});

test('a rejected key keeps its error inline and keeps 添加 disabled', async ({ page }) => {
  const dialog = await enterPreset(page, 'deepseek');
  // fixture mode treats a key shorter than 8 characters as the provider rejecting it
  await dialog.locator('#dlg-provider-apikey').fill('bad');
  await expect(dialog.getByTestId('provider-key-status')).toHaveAttribute('data-phase', 'error');
  await expect(dialog.getByTestId('provider-key-status')).toContainText('密钥被服务商拒绝');
  await expect(dialog.getByRole('button', { name: '添加', exact: true })).toBeDisabled();
});

test('xAI keeps its SuperGrok alternative above the key field', async ({ page }) => {
  const dialog = await enterPreset(page, 'xai');
  await expect(dialog.locator('#dlg-provider-label')).toHaveValue('xAI');
  await expect(dialog.getByText('用 SuperGrok 或 X Premium 登录')).toBeVisible();
  await expect(dialog.getByRole('button', { name: /连接设置/ })).toHaveCount(0);
});

test('`自定义端点` keeps the connection settings (collapsed) and the model editor', async ({
  page,
}) => {
  const dialog = await openDirectory(page, 'api-key');
  await dialog.getByRole('button', { name: '自定义端点' }).click();
  await expect(dialog.locator('#dlg-provider-label')).toBeVisible();
  await expect(dialog.locator('#dlg-provider-apikey')).toBeVisible();
  await expect(dialog.locator('#dlg-provider-id')).toHaveCount(0);
  await expect(dialog.locator('#dlg-provider-baseurl')).toHaveCount(0);
  await expect(dialog.getByText('至少添加一个模型', { exact: false })).toHaveCount(0);

  await dialog.getByRole('button', { name: /连接设置/ }).click();
  await expect(dialog.locator('#dlg-provider-id')).toHaveValue('');
  await expect(dialog.locator('#dlg-provider-baseurl')).toBeVisible();
  await expect(dialog.getByRole('combobox', { name: 'API 协议' })).toContainText(
    'OpenAI Completions',
  );
  await expect(dialog.locator('#dlg-provider-authheader')).toBeChecked();
  await expect(dialog.getByRole('button', { name: '添加', exact: true })).toBeDisabled();

  await dialog.getByRole('button', { name: '返回' }).click();
  await expect(dialog.getByTestId('provider-picker-custom')).toBeVisible();
  await expect(dialog.locator('#dlg-provider-id')).toHaveCount(0);
});

test('family law: X, Escape and backdrop dismiss; panel clicks do not', async ({ page }) => {
  let dialog = await openPicker(page);
  await dialog.getByRole('button', { name: '关闭' }).click();
  await expect(page.getByRole('dialog', { name: '添加服务商' })).toBeHidden();

  dialog = await openPicker(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: '添加服务商' })).toBeHidden();

  dialog = await openPicker(page);
  await dialog.getByTestId('dialog-head').click();
  await expect(page.getByRole('dialog', { name: '添加服务商' })).toBeVisible();
  await page.mouse.click(20, 20);
  await expect(page.getByRole('dialog', { name: '添加服务商' })).toBeHidden();
});

test('custom providerId/label/baseUrl and one model gate the submit; protocol select swaps', async ({
  page,
}) => {
  const dialog = await openCustomForm(page);
  const submit = dialog.getByRole('button', { name: '添加', exact: true });
  await expect(submit).toBeDisabled();
  await dialog.locator('#dlg-provider-id').fill('relay-355');
  await expect(submit).toBeDisabled();
  await dialog.locator('#dlg-provider-label').fill('R 355 网关');
  await expect(submit).toBeDisabled();
  await dialog.locator('#dlg-provider-baseurl').fill('https://relay-355.example.com/v1');
  await expect(submit).toBeDisabled();
  await dialog.getByRole('button', { name: '添加模型', exact: true }).click();
  await expect(page.getByText('输入模型 ID，按回车添加')).toBeVisible();
  await page.getByLabel('搜索模型或输入 ID').fill('relay-small');
  await page.keyboard.press('Enter');
  await expect(dialog.locator('[data-model-chip="relay-small"]')).toBeVisible();
  await expect(submit).toBeEnabled();

  const api = dialog.getByRole('combobox', { name: 'API 协议' });
  await api.click();
  await page.getByRole('option', { name: 'Anthropic Messages' }).click();
  await expect(api).toContainText('Anthropic Messages');
});

test('fixture submit closes the dialog (accept law) and reopens a clean picker', async ({
  page,
}) => {
  const dialog = await openCustomForm(page);
  await dialog.locator('#dlg-provider-id').fill('relay-355');
  await dialog.locator('#dlg-provider-label').fill('R 355 网关');
  await dialog.locator('#dlg-provider-baseurl').fill('https://relay-355.example.com/v1');
  await addTypedModel(page, dialog, 'relay-small');
  await dialog.getByRole('button', { name: '添加', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '添加服务商' })).toBeHidden();

  const again = await openPicker(page);
  await expect(again.getByTestId('first-run-provider-directories')).toBeVisible();
  await enterDirectory(again, 'api-key');
  await expect(again.getByLabel('搜索服务商…')).toHaveValue('');
  await again.getByRole('button', { name: '自定义端点' }).click();
  await expect(again.locator('#dlg-provider-label')).toHaveValue('');
  await expect(again.locator('#dlg-provider-apikey')).toHaveValue('');
  await expect(again.getByRole('button', { name: /连接设置/ })).toBeVisible();
  await expect(again.getByRole('button', { name: '添加', exact: true })).toBeDisabled();
});

test('model rows keep the submit reachable (dialog body scrolls)', async ({ page }) => {
  const dialog = await openCustomForm(page);
  await dialog.locator('#dlg-provider-id').fill('relay-355');
  await dialog.locator('#dlg-provider-label').fill('R 355 网关');
  await dialog.locator('#dlg-provider-baseurl').fill('https://relay-355.example.com/v1');
  for (const id of ['relay-a', 'relay-b', 'relay-c']) {
    await dialog.getByRole('button', { name: '添加模型', exact: true }).click();
    await page.getByLabel('搜索模型或输入 ID').fill(id);
    await page.keyboard.press('Enter');
  }
  await expect(dialog.locator('[data-model-chip]')).toHaveCount(3);
  const submit = dialog.getByRole('button', { name: '添加', exact: true });
  await expect(submit).toBeInViewport();
  await submit.click();
  await expect(page.getByRole('dialog', { name: '添加服务商' })).toBeHidden();
});
