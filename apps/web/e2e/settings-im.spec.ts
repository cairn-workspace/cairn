import { expect, test } from '@playwright/test';

const SLACK = {
  id: 'conn-sl',
  platform: 'slack',
  accountLabel: 'Cairn HQ',
  status: 'ready',
  statusDetail: null,
  pairedSenders: [{ id: 'u-1', name: 'Mia Wong', chatKey: 'c-1', addedAt: 0 }],
  lastSendError: null,
  createdAt: 0,
};

test('IM: a connected Slack workspace is one row, and deleting it asks first', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
  await page.route('{http,https}://*/api/**', (route, request) =>
    request.method() === 'GET'
      ? route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } })
      : route.fallback(),
  );
  await page.route('{http,https}://*/api/instance', (route) =>
    route.fulfill({
      json: { instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null }, singleUser: true },
    }),
  );
  await page.route('{http,https}://*/api/user/me', (route) =>
    route.fulfill({ json: { id: 'user-1', displayName: 'Me', avatarUrl: null } }),
  );
  await page.route('{http,https}://*/api/teams/team-1/im/connections', (route) =>
    route.fulfill({ json: { connections: [SLACK] } }),
  );
  await page.route('{http,https}://*/api/teams/team-1/im/pairing-requests', (route) =>
    route.fulfill({ json: { requests: [] } }),
  );
  const deletes: string[] = [];
  await page.route('{http,https}://*/api/teams/team-1/im/connections/conn-sl', (route, request) => {
    if (request.method() !== 'DELETE') return route.fallback();
    deletes.push(request.url());
    return route.fulfill({ status: 204, body: '' });
  });

  await page.goto('/app/settings/im');
  const settings = page.getByRole('dialog', { name: 'Settings' });
  const row = settings.getByTestId('im-connection-conn-sl');
  await expect(row).toBeVisible();
  await expect(settings.getByTestId('settings-head')).toHaveText('Chat apps');
  await expect(settings.getByRole('heading', { name: 'Chat apps', exact: true })).toHaveCount(1);
  await expect(settings.getByTestId('im-platforms')).toBeVisible();
  await expect(settings.getByTestId('im-platform-slack')).toHaveCount(0);
  await expect(settings.getByTestId('im-connect-slack')).toHaveCount(0);
  await expect(settings.getByTestId('im-platform-telegram')).toHaveCount(0);
  await expect(settings.getByTestId('im-platform-imessage')).toHaveCount(0);
  await expect(row).toContainText('Connected · 1 paired contact');
  await expect(row).not.toContainText('contacts');
  await expect(settings.getByTestId('im-platform-wechat')).toBeVisible();
  const why = 'Connect Slack or WeChat and talk to the Coordinator from your phone.';
  await expect(page.getByText(why)).toHaveCount(0);
  await settings.getByRole('button', { name: why }).focus();
  await expect(page.getByText(why)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText(why)).toHaveCount(0);

  await row.getByRole('button', { name: 'Cairn HQ menu' }).click();
  await page.getByTestId('im-delete-conn-sl').click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toBeVisible();
  expect(deletes).toEqual([]);
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await expect.poll(() => deletes.length).toBe(1);
});

test.describe('IM InfoTip on touch device at 390px', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('tapping InfoTip opens the tooltip beside the single heading and Escape closes it with no overflow', async ({
    page,
  }) => {
    await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
    await page.route('{http,https}://*/api/**', (route, request) =>
      request.method() === 'GET'
        ? route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } })
        : route.fallback(),
    );
    await page.route('{http,https}://*/api/instance', (route) =>
      route.fulfill({
        json: { instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null }, singleUser: true },
      }),
    );
    await page.route('{http,https}://*/api/user/me', (route) =>
      route.fulfill({ json: { id: 'user-1', displayName: 'Me', avatarUrl: null } }),
    );
    await page.route('{http,https}://*/api/teams/team-1/machines', (route) => route.fulfill({ json: [] }));
    await page.route('{http,https}://*/api/teams/team-1/im/connections', (route) =>
      route.fulfill({ json: { connections: [] } }),
    );
    await page.route('{http,https}://*/api/teams/team-1/im/pairing-requests', (route) =>
      route.fulfill({ json: { requests: [] } }),
    );

    const why = 'Connect Slack or WeChat and talk to the Coordinator from your phone.';
    await page.goto('/app/settings/im');
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await expect(settings.getByTestId('settings-head')).toHaveText('Chat apps');
    await expect(settings.getByRole('heading', { name: 'Chat apps', exact: true })).toHaveCount(1);
    const infoButton = settings.getByRole('button', { name: why });
    await expect(infoButton).toBeVisible();
    await expect(page.getByText(why)).toHaveCount(0);
    await infoButton.tap();
    await expect(page.getByText(why)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByText(why)).toHaveCount(0);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(overflow).toBe(false);
  });
});

test('IM: im-platforms keeps single heading and InfoTip across loading and error states', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
  await page.route('{http,https}://*/api/**', (route, request) =>
    request.method() === 'GET'
      ? route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } })
      : route.fallback(),
  );
  await page.route('{http,https}://*/api/instance', (route) =>
    route.fulfill({
      json: { instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null }, singleUser: true },
    }),
  );
  await page.route('{http,https}://*/api/user/me', (route) =>
    route.fulfill({ json: { id: 'user-1', displayName: 'Me', avatarUrl: null } }),
  );
  await page.route('{http,https}://*/api/teams/team-1/machines', (route) => route.fulfill({ json: [] }));
  await page.route('{http,https}://*/api/teams/team-1/im/pairing-requests', (route) =>
    route.fulfill({ json: { requests: [] } }),
  );
  await page.route('{http,https}://*/api/teams/team-1/im/connections', async (route) => {
    await new Promise((r) => setTimeout(r, 120));
    await route.fulfill({ status: 500, json: { error: 'boom' } });
  });

  await page.goto('/app/settings/im');
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await expect(settings.getByTestId('settings-head')).toHaveText('Chat apps');
  await expect(settings.getByRole('heading', { name: 'Chat apps', exact: true })).toHaveCount(1);
  await expect(settings.getByTestId('im-platforms')).toBeVisible();
  await expect(settings.getByText('Could not load chat apps')).toBeVisible();
});

test('IM: the Slack connect dialog opens with the App-Level Token field focused', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
  await page.route('{http,https}://*/api/**', (route, request) =>
    request.method() === 'GET'
      ? route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } })
      : route.fallback(),
  );
  await page.route('{http,https}://*/api/instance', (route) =>
    route.fulfill({
      json: { instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null }, singleUser: true },
    }),
  );
  await page.route('{http,https}://*/api/user/me', (route) =>
    route.fulfill({ json: { id: 'user-1', displayName: 'Me', avatarUrl: null } }),
  );
  await page.route('{http,https}://*/api/teams/team-1/im/connections', (route) =>
    route.fulfill({ json: { connections: [] } }),
  );
  await page.route('{http,https}://*/api/teams/team-1/im/pairing-requests', (route) =>
    route.fulfill({ json: { requests: [] } }),
  );

  await page.goto('/app/settings/im');
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await settings.getByTestId('im-connect-slack').click();
  const dialog = page.getByRole('dialog', { name: 'Connect Slack' });
  await expect(dialog.getByTestId('im-app-token-input')).toBeFocused();

  const link = dialog.getByRole('link', { name: "Create a Slack app with Cairn's settings" });
  await expect(link).toBeVisible();
  const instruction = dialog.getByText('Create a Slack app, then paste its two tokens here.');
  const linkBox = await link.boundingBox();
  const instructionBox = await instruction.boundingBox();
  if (linkBox === null || instructionBox === null) {
    throw new Error('expected both the manifest link and the instruction line to have boxes');
  }
  expect(linkBox.y).toBeGreaterThanOrEqual(instructionBox.y + instructionBox.height);
});

test('IM: degraded connections show Reconnect and expired WeChat shows Rescan', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
  await page.route('{http,https}://*/api/**', (route, request) =>
    request.method() === 'GET'
      ? route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } })
      : route.fallback(),
  );
  await page.route('{http,https}://*/api/instance', (route) =>
    route.fulfill({
      json: { instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null }, singleUser: true },
    }),
  );
  await page.route('{http,https}://*/api/user/me', (route) =>
    route.fulfill({ json: { id: 'user-1', displayName: 'Me', avatarUrl: null } }),
  );
  const connections = [
    {
      id: 'conn-sl-deg',
      platform: 'slack',
      accountLabel: 'Cairn HQ',
      status: 'degraded',
      statusDetail: 'socket closed',
      pairedSenders: [],
      lastSendError: null,
      createdAt: 0,
    },
    {
      id: 'conn-wx-deg',
      platform: 'wechat',
      accountLabel: 'WeChat bot',
      status: 'degraded',
      statusDetail: 'network error',
      pairedSenders: [],
      lastSendError: null,
      createdAt: 1,
    },
    {
      id: 'conn-wx-exp',
      platform: 'wechat',
      accountLabel: 'WeChat expired',
      status: 'expired',
      statusDetail: 'session expired',
      pairedSenders: [],
      lastSendError: null,
      createdAt: 2,
    },
  ];
  await page.route('{http,https}://*/api/teams/team-1/im/connections', (route) =>
    route.fulfill({ json: { connections } }),
  );
  await page.route('{http,https}://*/api/teams/team-1/im/pairing-requests', (route) =>
    route.fulfill({ json: { requests: [] } }),
  );
  const reconnects: string[] = [];
  await page.route('{http,https}://*/api/teams/team-1/im/connections/*/reconnect', (route, request) => {
    reconnects.push(request.url());
    return route.fulfill({ json: { connection: { ...connections[0], status: 'connecting' } } });
  });

  await page.goto('/app/settings/im');
  const settings = page.getByRole('dialog', { name: 'Settings' });

  await expect(settings.getByTestId('im-reconnect-conn-sl-deg')).toBeVisible();
  await expect(settings.getByTestId('im-reconnect-conn-wx-deg')).toBeVisible();
  await expect(settings.getByTestId('im-rescan-conn-wx-exp')).toBeVisible();
  await expect(settings.getByTestId('im-reconnect-conn-wx-exp')).toHaveCount(0);

  await settings.getByTestId('im-reconnect-conn-sl-deg').click();
  await expect.poll(() => reconnects.length).toBe(1);
});

test('IM: ready connection menu triggers reconnect and maps lastSendError across statuses', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
  await page.route('{http,https}://*/api/**', (route, request) =>
    request.method() === 'GET'
      ? route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } })
      : route.fallback(),
  );
  await page.route('{http,https}://*/api/instance', (route) =>
    route.fulfill({
      json: { instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null }, singleUser: true },
    }),
  );
  await page.route('{http,https}://*/api/user/me', (route) =>
    route.fulfill({ json: { id: 'user-1', displayName: 'Me', avatarUrl: null } }),
  );
  const connections = [
    {
      ...SLACK,
      id: 'conn-sl-ready',
      lastSendError: 'raw 500 upstream timeout',
    },
    {
      id: 'conn-sl',
      platform: 'slack',
      accountLabel: 'xmon',
      status: 'degraded',
      statusDetail: null,
      pairedSenders: [],
      lastSendError: 'raw socket closed',
      createdAt: 1,
    },
    {
      id: 'conn-wx',
      platform: 'wechat',
      accountLabel: 'wx-owner',
      status: 'ready',
      statusDetail: null,
      pairedSenders: [],
      lastSendError: 'WeChat could not prepare the reply (prepare failed)',
      lastSendErrorReason: 'wechat-needs-inbound',
      createdAt: 2,
    },
  ];
  await page.route('{http,https}://*/api/teams/team-1/im/connections', (route) =>
    route.fulfill({ json: { connections } }),
  );
  await page.route('{http,https}://*/api/teams/team-1/im/pairing-requests', (route) =>
    route.fulfill({ json: { requests: [] } }),
  );
  const reconnects: string[] = [];
  const deletes: string[] = [];
  await page.route('{http,https}://*/api/teams/team-1/im/connections/*/reconnect', (route, request) => {
    reconnects.push(request.url());
    return route.fulfill({ json: { connection: { ...connections[0], status: 'connecting' } } });
  });
  await page.route('{http,https}://*/api/teams/team-1/im/connections/conn-sl-ready', (route, request) => {
    if (request.method() === 'DELETE') deletes.push(request.url());
    return route.fallback();
  });

  await page.goto('/app/settings/im');
  const settings = page.getByRole('dialog', { name: 'Settings' });

  const slReadyRow = settings.getByTestId('im-connection-conn-sl-ready');
  await expect(slReadyRow).toContainText('Last reply failed to send');
  await expect(slReadyRow).not.toContainText('raw 500 upstream timeout');
  await expect(slReadyRow.locator('[title="raw 500 upstream timeout"]')).toBeVisible();

  const slRow = settings.getByTestId('im-connection-conn-sl');
  await expect(slRow).toContainText('Last reply failed to send');
  await expect(slRow).not.toContainText('raw socket closed');
  await expect(slRow.locator('[title="raw socket closed"]')).toBeVisible();

  const wxRow = settings.getByTestId('im-connection-conn-wx');
  await expect(wxRow).toContainText('WeChat cannot send a reply right now.');
  await expect(wxRow.getByTestId('im-reconnect-conn-wx')).toBeVisible();
  await expect(wxRow.locator('[title="WeChat could not prepare the reply (prepare failed)"]')).toBeVisible();

  await slReadyRow.getByRole('button', { name: 'Cairn HQ menu' }).click();
  await page.getByTestId('im-reconnect-menu-conn-sl-ready').click();
  await expect.poll(() => reconnects.length).toBe(1);
  expect(deletes).toEqual([]);
});

test('IM pairing banner pops up on /app, enforces arm delay, and fits 390px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
  await page.route('{http,https}://*/api/**', (route, request) =>
    request.method() === 'GET'
      ? route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } })
      : route.fallback(),
  );
  await page.route('{http,https}://*/api/instance', (route) =>
    route.fulfill({
      json: { instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null }, singleUser: true },
    }),
  );
  await page.route('{http,https}://*/api/user/me', (route) =>
    route.fulfill({ json: { id: 'user-1', displayName: 'Me', avatarUrl: null } }),
  );
  let approved = false;
  await page.route('{http,https}://*/api/teams/team-1/im/pairing-requests', (route) =>
    route.fulfill({
      json: {
        requests: approved
          ? []
          : [
              {
                id: 'pair-im-1',
                connId: 'conn-sl',
                platform: 'slack',
                senderId: 'U0TEST1',
                senderName: 'Alex Rivera With An Unusually Long Workspace Display Name',
                chatKey: 'D0CHAT1',
                status: 'pending',
                requestedAt: 1,
                decidedAt: null,
              },
            ],
      },
    }),
  );
  const approvals: string[] = [];
  await page.route('{http,https}://*/api/teams/team-1/im/pairing-requests/pair-im-1/approve', (route) => {
    approvals.push('pair-im-1');
    approved = true;
    return route.fulfill({
      json: {
        request: {
          id: 'pair-im-1',
          connId: 'conn-sl',
          platform: 'slack',
          senderId: 'U0TEST1',
          senderName: 'Alex Rivera With An Unusually Long Workspace Display Name',
          chatKey: 'D0CHAT1',
          status: 'approved',
          requestedAt: 1,
          decidedAt: 2,
        },
      },
    });
  });

  await page.goto('/app');
  const banner = page.getByTestId('im-pairing-request-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('New chat app pairing request');
  await expect(banner).toContainText('Slack · Alex Rivera With An Unusually Long Workspace Display Name');

  const approve = banner.getByTestId('im-pairing-banner-approve');
  await expect(approve).toBeDisabled();

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(overflow).toBe(false);

  await expect(approve).toBeEnabled({ timeout: 3_000 });
  await approve.click();
  await expect.poll(() => approvals.length).toBe(1);
  await expect(banner).toHaveCount(0);
});

test('IM pairing banner refreshes and clears immediately when approval fails with 410 expired', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
  await page.route('{http,https}://*/api/**', (route, request) =>
    request.method() === 'GET'
      ? route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } })
      : route.fallback(),
  );
  await page.route('{http,https}://*/api/instance', (route) =>
    route.fulfill({
      json: { instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null }, singleUser: true },
    }),
  );
  await page.route('{http,https}://*/api/user/me', (route) =>
    route.fulfill({ json: { id: 'user-1', displayName: 'Me', avatarUrl: null } }),
  );
  let expired = false;
  let fetches = 0;
  await page.route('{http,https}://*/api/teams/team-1/im/pairing-requests', (route) => {
    fetches += 1;
    return route.fulfill({
      json: {
        requests: expired
          ? []
          : [
              {
                id: 'pair-expired-1',
                connId: 'conn-sl',
                platform: 'slack',
                senderId: 'U0EXPIRED',
                senderName: 'Stale Sender',
                chatKey: 'D0EXPIRED',
                status: 'pending',
                requestedAt: 1,
                decidedAt: null,
              },
            ],
      },
    });
  });
  await page.route('{http,https}://*/api/teams/team-1/im/pairing-requests/pair-expired-1/approve', (route) => {
    expired = true;
    return route.fulfill({ status: 410, json: { error: 'pairing request expired' } });
  });

  await page.goto('/app');
  const banner = page.getByTestId('im-pairing-request-banner');
  await expect(banner).toBeVisible();
  const approve = banner.getByTestId('im-pairing-banner-approve');
  await expect(approve).toBeEnabled({ timeout: 3_000 });
  const fetchesBeforeClick = fetches;
  await approve.click();

  await expect.poll(() => fetches, { timeout: 1_000 }).toBeGreaterThan(fetchesBeforeClick);
  await expect(banner).toHaveCount(0, { timeout: 1_000 });
});
