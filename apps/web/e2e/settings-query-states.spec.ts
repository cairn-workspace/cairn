import { expect, type Page, test } from '@playwright/test';

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const PANES = [
  { section: 'machines', endpoint: 'machines', empty: '[data-testid="resource-empty"]', ok: [] },
  {
    section: 'routing',
    endpoint: 'providers',
    errText: '服务商未能加载',
    empty: '[data-testid="providers-empty"]',
    ok: { providers: [] },
  },
  {
    section: 'routing?tab=routing',
    endpoint: 'routing-settings',
    errText: '模型未能加载',
    empty: '[data-testid="routing-section"]',
    ok: { rules: [], policies: [], ruleIssues: [] },
  },
  { section: 'mcp', endpoint: 'mcp-*', empty: '[data-testid="mcp-catalog"]', ok: [] },
  { section: 'secrets', endpoint: 'secrets', empty: '[data-testid="resource-empty"]', ok: [] },
] as const;

const ROUTING_PAGE_OK: Record<string, unknown> = {
  'routing-settings': { rules: [], policies: [], ruleIssues: [] },
  'model-routing': { connections: [] },
  providers: { providers: [] },
};

async function stub(page: Page, endpoint: string, state: { fail: boolean; ok: unknown }) {
  await page.route('{http,https}://*/api/**', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } });
  });
  await page.route('{http,https}://*/api/instance', (route) =>
    route.fulfill({
      json: { instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null }, singleUser: true },
    }),
  );
  await page.route('{http,https}://*/api/user/me', (route) =>
    route.fulfill({ json: { id: 'user-1', displayName: '我', avatarUrl: null } }),
  );
  for (const [other, json] of Object.entries(ROUTING_PAGE_OK)) {
    if (other !== endpoint)
      await page.route(`{http,https}://*/api/teams/team-1/${other}`, (route) => route.fulfill({ json }));
  }
  await page.route(`{http,https}://*/api/teams/team-1/${endpoint}`, (route) =>
    state.fail
      ? route.fulfill({ status: 500, json: { error: 'boom' } })
      : route.fulfill({ json: state.ok }),
  );
}

for (const pane of PANES) {
  test(`${pane.section} ${pane.endpoint}: a failed list fetch shows the error with a retry, never the empty state`, async ({
    page,
  }) => {
    const state = { fail: true, ok: pane.ok as unknown };
    await stub(page, pane.endpoint, state);
    await page.goto(`/app/settings/${pane.section}`);
    const settings = page.getByRole('dialog', { name: '设置' });
    const err = 'errText' in pane
      ? settings.getByTestId('query-error').filter({ hasText: pane.errText })
      : settings.getByTestId('query-error');
    await expect(err).toBeVisible();
    await expect(err).toContainText('未能加载');
    await expect(settings.locator(pane.empty)).toHaveCount(0);
    await expect(settings.getByTestId('query-loading')).toHaveCount(0);

    state.fail = false;
    await err.getByRole('button', { name: '重试' }).click();
    await expect(err).toHaveCount(0);
  });
}

test('machines: a slow list fetch shows a skeleton, not the empty state', async ({ page }) => {
  const state = { fail: false, ok: [] as unknown };
  await stub(page, 'machines', state);
  await page.route('{http,https}://*/api/teams/team-1/machines', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.fulfill({ json: [] });
  });
  await page.goto('/app/settings/machines');
  const settings = page.getByRole('dialog', { name: '设置' });
  await expect(settings.getByTestId('query-loading')).toBeVisible();
  await expect(settings.getByTestId('resource-empty')).toHaveCount(0);
  await expect(settings.getByTestId('resource-empty')).toBeVisible();
});

for (const width of [768, 1024]) {
  test(`machines: at ${width}px every row stays inside the panel`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/app/settings/machines?scenario=machines-master-detail&machine=md-omarchy');
    const settings = page.getByRole('dialog', { name: '设置' });
    await expect(settings.getByTestId('machine-list')).toBeVisible();
    const clipped = await settings.getByTestId('machine-list').evaluate((root) => {
      const rootRight = root.getBoundingClientRect().right;
      return [...root.querySelectorAll('[data-testid="machine-item"]')]
        .filter((row) => {
          const box = row.getBoundingClientRect();
          return (
            box.right > rootRight + 1 ||
            [...row.children].some((child) => child.getBoundingClientRect().right > box.right + 1)
          );
        })
        .map((row) => row.textContent?.slice(0, 30));
    });
    expect(clipped).toEqual([]);
  });
}
