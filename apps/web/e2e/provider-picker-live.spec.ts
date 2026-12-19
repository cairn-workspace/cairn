import { ENV_VARS } from '@cairn/shared';
import { expect, type Page, test } from '@playwright/test';
import { bootLiveServer, type LiveServer } from './live-server';
import { enterDirectory } from './provider-picker';


test.describe.configure({ mode: 'serial' });
async function openPicker(page: Page, server: LiveServer) {
  await page.goto(`${server.base}/app/settings/routing`);
  await page.getByRole('dialog', { name: '设置' }).getByRole('button', { name: '添加服务商' }).click();
  const picker = page.getByRole('dialog', { name: '添加服务商' });
  await enterDirectory(picker, 'subscription');
  await expect(picker.locator('[data-preset-id="openai-codex"]')).toBeVisible();
  return picker;
}

test.describe('a fresh install with no GitHub OAuth client', () => {
  let server: LiveServer;
  test.beforeAll(async () => {
    server = await bootLiveServer(null, {
      [ENV_VARS.githubOauthClientId]: '',
      [ENV_VARS.githubOauthClientSecret]: '',
    });
  });
  test.afterAll(async () => {
    await server?.dispose();
  });

  test('the picker hides GitHub Copilot and keeps the Codex device sign-in', async ({ page }) => {
    const picker = await openPicker(page, server);
    await expect(picker.locator('[data-preset-id="github-copilot"]')).toHaveCount(0);
    await expect(picker.locator('[data-preset-id="openai-codex"]')).toBeVisible();
    await expect(picker.locator('[data-preset-id="claude-subscription"]')).toBeVisible();
    await expect(picker.locator('[data-preset-id="codebuddy-subscription"]')).toHaveText(
      'CodeBuddy 订阅',
    );
  });
});

test.describe('a server with a GitHub OAuth client', () => {
  let server: LiveServer;
  test.beforeAll(async () => {
    server = await bootLiveServer(null, {
      [ENV_VARS.githubOauthClientId]: 'e2e-client',
      [ENV_VARS.githubOauthClientSecret]: 'e2e-secret',
    });
  });
  test.afterAll(async () => {
    await server?.dispose();
  });

  test('the picker offers GitHub Copilot alongside the Codex device sign-in', async ({ page }) => {
    const picker = await openPicker(page, server);
    await expect(picker.locator('[data-preset-id="github-copilot"]')).toHaveText(
      'GitHub Copilot 订阅',
    );
    await expect(picker.locator('[data-preset-id="openai-codex"]')).toBeVisible();
  });

  test('the 订阅 directory holds every monthly plan, sign-in or key', async ({ page }) => {
    const picker = await openPicker(page, server);
    const group = picker.getByTestId('first-run-dir-panel-subscription');
    const labels = (await group.locator('[data-preset-id]').allInnerTexts()).map((label) =>
      label.trim(),
    );
    for (const expected of [
      'Antigravity 订阅',
      'ChatGPT 订阅',
      'Claude 订阅',
      'CodeBuddy 订阅',
      'Devin 订阅',
      'GitHub Copilot 订阅',
      'OpenCode Go',
      'OpenCode Zen',
      'Qwen Token Plan',
      'Kimi For Coding',
    ]) {
      expect(labels).toContain(expected);
    }
  });

  test('searching and clicking CodeBuddy 订阅 hands off to the CodeBuddy account sign-in dialog', async ({
    page,
  }) => {
    const picker = await openPicker(page, server);
    const search = picker.getByLabel('搜索服务商…');
    await search.fill('codebuddy');
    const codebuddyRow = picker.locator('[data-preset-id="codebuddy-subscription"]');
    await expect(picker.locator('[data-preset-id]')).toHaveCount(1);
    await expect(codebuddyRow).toHaveText('CodeBuddy 订阅');
    await expect(codebuddyRow.locator('svg image')).toHaveCount(2);

    await codebuddyRow.click();
    await expect(page.getByRole('dialog', { name: '添加服务商' })).toBeHidden();
    await expect(page.getByRole('dialog', { name: '添加 CodeBuddy 账号' })).toBeVisible();
  });
});
