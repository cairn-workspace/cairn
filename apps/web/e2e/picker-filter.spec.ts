import { expect, type Page, test } from '@playwright/test';
import { mockLive, teamProvider } from './chief-home-mock';

const PROXY = ['MiniMax-M3', 'glm-5.3', 'grok-4.3-fast', 'claude-opus-4-8', 'claude-sonnet-5'];
const CLAUDE = [
  'claude-haiku-4-5',
  'claude-opus-4-5',
  'claude-opus-4-6',
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-opus-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
];

async function open(page: Page, patches: unknown[]) {
  let rule: Record<string, unknown> | null = null;
  await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    const method = route.request().method();
    if (path === '/api/teams/t1/routing-settings')
      return json({ rules: rule === null ? [] : [rule], policies: [] });
    if (path === '/api/teams/t1/machines') return json([]);
    if (path === '/api/teams/t1/providers')
      return json({
        presets: [],
        providers: [teamProvider('proxy', 'domestic-proxy'), teamProvider('dclaude', 'domestic-claude')],
      });
    if (path === '/api/teams/t1/model-sources')
      return json({
        sources: [
          {
            runtime: 'pi',
            provider: 'proxy',
            providerLabel: 'domestic-proxy',
            installed: true,
            models: PROXY.map((id) => ({ id, name: id })),
          },
          {
            runtime: 'pi',
            provider: 'dclaude',
            providerLabel: 'domestic-claude',
            installed: true,
            models: CLAUDE.map((id) => ({ id, name: id })),
          },
        ],
      });
    if (path === '/api/teams/t1/routing-rules/coordinator' && method === 'PATCH') {
      const body = route.request().postDataJSON() as { provider: string; modelId: string };
      patches.push({ provider: body.provider, modelId: body.modelId });
      rule = {
        id: 'r1',
        teamId: 't1',
        use: 'coordinator',
        provider: body.provider,
        modelId: body.modelId,
        thinkingLevel: null,
        machineId: null,
        requiredCapabilities: null,
        seededFromAgentId: null,
        createdAt: 1,
        updatedAt: 1,
      };
      return json(rule);
    }
    return undefined;
  });
  await page.goto('/app/settings/routing?tab=routing');
  return page
    .getByRole('dialog', { name: '设置' })
    .getByTestId('role-matrix-row-coordinator')
    .locator('.routing-rule-model-select');
}

test('C19: a long model list opens on its search, which lists matches from every provider; Escape clears before it closes', async ({
  page,
}) => {
  const patches: unknown[] = [];
  const trigger = await open(page, patches);
  await trigger.click();
  const menu = page.locator('.routing-rule-model-menu');
  await expect(menu.getByTestId('model-search')).toBeFocused();
  const rows = menu.getByTestId('model-option');
  await expect(menu.locator('[data-provider-key^="provider:"]')).toHaveText([
    /domestic-proxy\s*5/,
    /domestic-claude\s*8/,
  ]);
  await expect(rows).toHaveCount(5);

  await page.keyboard.type('opus48');
  await expect(menu.getByTestId('model-search')).toHaveValue('opus48');
  await expect(menu.getByTestId('model-providers')).toHaveCount(0);
  await expect(rows).toHaveText([
    /claude-opus-4-8\s*domestic-proxy/,
    /claude-opus-4-8\s*domestic-claude/,
  ]);

  await page.keyboard.press('Escape');
  await expect(menu).toBeVisible();
  await expect(rows).toHaveCount(5);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();

  await trigger.click();
  await expect(menu.getByTestId('model-search')).toBeFocused();
  await page.keyboard.type('gpt-9');
  await expect(menu).toContainText('没有匹配「gpt-9」的模型');

  await page.keyboard.press('Escape');
  await page.keyboard.type('opus domestic-claude');
  await expect(rows).toHaveCount(5);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  await expect.poll(() => patches).toEqual([{ provider: 'dclaude', modelId: 'claude-opus-4-6' }]);
});

test('a model picker with nothing to pick says so instead of opening an empty bar', async ({
  page,
}) => {
  await mockLive(page, { threads: [], messages: [] }, (path, _route, json) => {
    if (path === '/api/teams/t1/model-sources') return json({ sources: [] });
    if (path === '/api/teams/t1/machines') return json([]);
    return undefined;
  });
  await page.goto('/app/settings/routing?tab=routing');
  const trigger = page
    .getByRole('dialog', { name: '设置' })
    .locator('.routing-rule-model-select')
    .first();
  await expect(trigger).toContainText('未设置模型');
  await trigger.click();
  const menu = page.locator('.routing-rule-model-menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByTestId('model-option')).toHaveCount(0);
  await expect(menu.getByTestId('model-empty')).toHaveText('暂无可选的模型');
  expect((await menu.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(40);
});

test('the trigger shows its open state with a neutral fill, not a mouse focus box', async ({
  page,
}) => {
  const patches: unknown[] = [];
  const trigger = await open(page, patches);
  await trigger.click();
  await expect(page.locator('.routing-rule-model-menu')).toBeVisible();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(trigger).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(trigger).toHaveCSS('border-color', 'rgba(0, 0, 0, 0)');
});

test('C20: the trigger names the picked model with its provider', async ({ page }) => {
  const patches: unknown[] = [];
  const trigger = await open(page, patches);
  await trigger.click();
  await expect(page.getByTestId('model-search')).toBeFocused();
  await page.keyboard.type('opus-4-8 proxy');
  await page.keyboard.press('Enter');
  await expect.poll(() => patches).toEqual([{ provider: 'proxy', modelId: 'claude-opus-4-8' }]);
  await expect(
    page.getByRole('dialog', { name: '设置' }).locator('#route-coordinator .routing-rule-model-select'),
  ).toContainText(/claude-opus-4-8\s*domestic-proxy/);
});
