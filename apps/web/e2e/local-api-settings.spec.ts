import { expect, test } from '@playwright/test';

const TEAM = {
  id: 'team-1',
  name: 'Cairn',
  createdAt: 1,
  plan: 'free',
  avatarStyle: null,
  defaultMachineId: null,
  providerOrder: null,
};

const USER = {
  id: 'user-1',
  displayName: 'Owner',
  avatarUrl: null,
  locale: 'zh',
};

test('Account settings omits the redundant Local scripts API toggle and does not call /api/local-api', async ({
  page,
}) => {
  const localApiRequests: string[] = [];
  await page.route('{http,https}://*/api/**', (route) =>
    route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } }),
  );
  await page.route('{http,https}://*/api/auth/clerk/config*', (route) =>
    route.fulfill({
      json: {
        enabled: false,
        publishableKey: null,
        issuer: null,
        authenticated: true,
        passwordSet: false,
      },
    }),
  );
  await page.route('{http,https}://*/api/instance', (route) =>
    route.fulfill({ json: { instance: TEAM, singleUser: true } }),
  );
  await page.route('{http,https}://*/api/user/me', (route) => route.fulfill({ json: USER }));
  await page.route('{http,https}://*/api/teams/*/machines', (route) => route.fulfill({ json: [] }));
  await page.route('{http,https}://*/api/server/version', (route) =>
    route.fulfill({ json: { version: '0.1.2', commit: null } }),
  );
  await page.route('{http,https}://*/api/local-api', async (route) => {
    localApiRequests.push(route.request().method());
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        enabled: true,
        running: true,
        url: 'http://127.0.0.1:45123',
        envControlled: false,
        stateDir: '/tmp/.cairn/local-api',
      }),
    });
  });

  await page.goto('/app/settings/account');
  await expect(page.getByTestId('account-appearance')).toBeVisible();
  await expect(page.getByTestId('account-local-api')).toHaveCount(0);
  await expect(page.getByTestId('local-api-toggle')).toHaveCount(0);
  await expect(page.getByTestId('local-api-url')).toHaveCount(0);
  expect(localApiRequests).toEqual([]);
});
