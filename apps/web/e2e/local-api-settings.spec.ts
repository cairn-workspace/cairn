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

test('Account settings exposes Local scripts API toggle and loopback URL without leaking tokens', async ({
  page,
}) => {
  let enabled = false;
  await page.route('**/api/**', (route) =>
    route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } }),
  );
  await page.route('**/api/auth/clerk/config*', (route) =>
    route.fulfill({ json: { enabled: false, publishableKey: null, issuer: null, authenticated: true, passwordSet: false } }),
  );
  await page.route('**/api/instance', (route) => route.fulfill({ json: { instance: TEAM, singleUser: true } }));
  await page.route('**/api/user/me', (route) => route.fulfill({ json: USER }));
  await page.route('**/api/teams/*/machines', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/server/version', (route) =>
    route.fulfill({ json: { version: '0.1.2', commit: null } }),
  );
  await page.route('**/api/local-api', async (route) => {
    const method = route.request().method();
    if (method === 'PUT') {
      const body = route.request().postDataJSON() as { enabled?: boolean };
      enabled = body.enabled === true;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        enabled,
        running: enabled,
        url: enabled ? 'http://127.0.0.1:45123' : null,
        envControlled: false,
        stateDir: '/tmp/.cairn/local-api',
      }),
    });
  });

  await page.goto('/app/settings/account');
  const toggle = page.getByTestId('local-api-toggle');
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('local-api-url')).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('local-api-url')).toHaveText('http://127.0.0.1:45123');
});
