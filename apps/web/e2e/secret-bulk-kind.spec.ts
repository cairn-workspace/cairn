import { expect, test } from '@playwright/test';

test('bulk add stores credential-looking names as secret and the rest as env', async ({ page }) => {
  const secrets: Record<string, unknown>[] = [];
  const posted: unknown[] = [];
  await page.route('{http,https}://*/api/**', (route) =>
    route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } }),
  );
  await page.route('{http,https}://*/api/instance', (route) =>
    route.fulfill({
      json: { instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null }, singleUser: true },
    }),
  );
  await page.route('{http,https}://*/api/user/me', (route) =>
    route.fulfill({ json: { id: 'user-1', displayName: 'Owner', avatarUrl: null } }),
  );
  await page.route('{http,https}://*/api/projects?*', (route) => route.fulfill({ json: [] }));
  await page.route('{http,https}://*/api/teams/team-1/secrets', (route, request) => {
    if (request.method() === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      posted.push(body);
      const record = {
        id: `sec-${posted.length}`,
        teamId: 'team-1',
        projectId: null,
        name: body.name,
        description: null,
      };
      secrets.push(record);
      return route.fulfill({ status: 201, json: record });
    }
    return route.fulfill({ json: secrets });
  });

  await page.goto('/app/resources/secrets');
  await page.getByTestId('secret-bulk').click();
  const dialog = page.getByRole('dialog', { name: '批量添加密钥和环境变量' });
  await dialog
    .getByLabel('内容', { exact: true })
    .fill('NODE_ENV=development\nLANGFUSE_SECRET_KEY=sk-live\nLANGFUSE_BASE_URL=https://cloud.langfuse.com');
  await dialog.getByRole('button', { name: '添加 3 条', exact: true }).click();
  await expect.poll(() => posted).toEqual([
    { name: 'NODE_ENV', value: 'development', kind: 'env' },
    { name: 'LANGFUSE_SECRET_KEY', value: 'sk-live', kind: 'secret' },
    { name: 'LANGFUSE_BASE_URL', value: 'https://cloud.langfuse.com', kind: 'env' },
  ]);
});

test('an empty secret line is not scolded until the paste field loses focus', async ({ page }) => {
  await page.goto('/app/resources/secrets?scenario=secrets-list');
  await page.getByTestId('secret-bulk').click();
  const dialog = page.getByRole('dialog', { name: '批量添加密钥和环境变量' });
  const alert = dialog.getByRole('alert');
  await dialog.getByLabel('内容', { exact: true }).fill('STRIPE_API_KEY=');
  await expect(alert).toHaveCount(0);
  await dialog.getByRole('button', { name: '取消' }).focus();
  await expect(alert).toHaveText('机密的值不能为空：STRIPE_API_KEY');
  await dialog.getByLabel('内容', { exact: true }).fill('STRIPE_API_KEY=sk-live');
  await expect(alert).toHaveCount(0);
});
