import { expect, test } from '@playwright/test';
import { mockLive } from './chief-home-mock';

const NOW = Date.now();
const PROVIDER_ROWS = '[data-testid="provider-instance"][data-instance-id^="provider:"]';

test('fixture: the routing page separates providers from the rule graph tab', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=model-routing');
  await expect(page.getByTestId('routing-tab-providers')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('routing-tab-routing')).toHaveAttribute('aria-checked', 'false');
  const rows = page.locator(PROVIDER_ROWS);
  await expect(rows).toHaveCount(3);
  await expect(rows.first().getByTestId('provider-subtitle')).toHaveCount(0);

  await page.getByTestId('routing-tab-routing').click();
  const matrix = page.getByTestId('role-routing-matrix');
  await expect(matrix).toBeVisible();
  await expect(matrix.locator('[data-testid^="role-matrix-row-"]')).toHaveCount(3);
  await expect(matrix.getByTestId('role-matrix-row-coordinator')).toBeVisible();
  await expect(matrix.getByTestId('role-matrix-row-session')).toBeVisible();
  await expect(matrix.getByTestId('role-matrix-row-review')).toBeVisible();
  await expect(
    matrix.getByTestId('role-matrix-row-coordinator').locator('[data-route-glyph="coordinator"]'),
  ).toBeVisible();
  await expect(matrix.getByTestId('role-matrix-row-citation_check')).toHaveCount(0);
  await expect(matrix.getByTestId('role-matrix-row-coordinator')).not.toHaveAttribute(
    'data-unavailable',
    '',
  );
});

test('old provider, subscription and routing links all land on the routing page', async ({
  page,
}) => {
  await page.goto('/app/resources/model-routing?scenario=model-routing');
  await expect(page).toHaveURL(/\/app\/settings\/routing\?scenario=model-routing$/);
  await page.goto('/app/resources/model-routing?scenario=model-routing&vendor=grok');
  await expect(page).toHaveURL(/\/app\/settings\/routing\?scenario=model-routing$/);
  await page.goto('/app/resources/model-routing?scenario=model-routing&tab=routing');
  await expect(page).toHaveURL(/\/app\/settings\/routing\?scenario=model-routing$/);
  await page.goto('/app/settings/routing?scenario=model-routing&vendor=codex');
  await expect(page).toHaveURL(/\/app\/settings\/routing\?scenario=model-routing$/);
  await page.goto('/app/resources/model-routing?scenario=model-routing&scope=m1&vendor=claude');
  await expect(page).toHaveURL(/\/app\/settings\/routing\?scenario=model-routing$/);
  await page.goto('/app/settings/routing?scenario=model-routing&scope=m1&vendor=claude');
  await expect(page).toHaveURL(/\/app\/settings\/routing\?scenario=model-routing$/);
  await page.goto('/app/settings/routing?scenario=model-routing&tab=routing&vendor=codex');
  await expect(page).toHaveURL(/\/app\/settings\/routing\?/);
  await expect(page.getByTestId('routing-section')).toBeVisible();
});

test('fixture: with no rules the routing page shows the providers and no rule graph', async ({ page }) => {
  await page.goto('/app/settings/routing?scenario=model-routing-empty');
  await expect(page.locator(PROVIDER_ROWS).first()).toBeVisible();
  await expect(page.getByTestId('routing-section')).toHaveCount(0);
});

test('the settings nav lists one Model page, not Providers or the old selector', async ({ page }) => {
  await page.goto('/app/resources/providers?scenario=10');
  const settings = page.getByRole('dialog', { name: '设置' });
  await expect(settings.getByRole('link', { name: '用量与连接' })).toHaveCount(0);
  await expect(settings.getByRole('link', { name: '规则与策略' })).toHaveCount(0);
  await expect(settings.getByRole('link', { name: '服务商', exact: true })).toHaveCount(0);
  await expect(settings.getByRole('link', { name: '模型路由', exact: true })).toHaveCount(0);
  await expect(settings.getByRole('link', { name: '模型选择', exact: true })).toHaveCount(0);
  await settings.getByRole('link', { name: '模型', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/settings\/routing\?scenario=10/);
  await expect(settings.getByTestId('settings-head')).toHaveText('模型');
});

test('live: the ChatGPT Pro provider opens its own editor, labelled as a subscription', async ({
  page,
}) => {
  await mockLive(page, { threads: [], messages: [] }, (path, _route, json) => {
    if (path === '/api/teams/t1/providers')
      return json({
        presets: [],
        providers: [
          {
            kind: 'custom',
            id: 'p1',
            providerId: 'openai-codex',
            label: 'ChatGPT Pro',
            baseUrl: '',
            api: 'openai-responses',
            authHeader: false,
            compat: {},
            models: [],
            createdBy: 'u1',
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      });
    return undefined;
  });
  await page.goto('/app/resources/providers');

  const codex = page.locator('[data-instance-id="provider:p1"]');
  await expect(codex.getByTestId('provider-subtitle')).toHaveCount(0);
  await codex.click();
  const editor = page.getByTestId('provider-editor');
  await expect(editor.getByTestId('provider-rename')).toHaveText('ChatGPT Pro');
  await expect(editor).toContainText('订阅');
});
