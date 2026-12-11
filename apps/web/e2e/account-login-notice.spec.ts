import { expect, type Page, test } from '@playwright/test';
import { mockLive, PROJECT, TASK, THREAD } from './chief-home-mock';

// An account's sign-in reaches the Coordinator chat only when work routed to it cannot run (C32): the notice waits above
// the composer. An account no route uses, or one that is only expiring, keeps its state on its settings row.

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

const rule = (use: 'coordinator' | 'session', provider: string, modelId: string) => ({
  id: `rule-${use}`,
  teamId: 't1',
  use,
  provider,
  modelId,
  thinkingLevel: null,
  machineId: null,
  requiredCapabilities: null,
  seededFromAgentId: null,
  createdAt: 1,
  updatedAt: 1,
});

// The owner's 12-11 routing: Coordinator and sessions both on an API provider, nothing on Antigravity.
const API_ONLY = [
  rule('coordinator', 'anthropic-ultra', 'claude-sonnet-5-5'),
  rule('session', 'anthropic-ultra', 'claude-sonnet-5-5'),
];

const SIGNED_OUT_AG = {
  id: 'ag-sub-1',
  kind: 'antigravity-subscription',
  label: 'Antigravity 订阅',
  hasToken: false,
  runnerId: 'm-mac',
  runnerLogin: 'missing_local_login',
  expiresAt: null,
  enabled: true,
  createdAt: 1,
};

async function home(
  page: Page,
  rules: unknown[],
  subscriptions: { antigravity?: unknown[]; claude?: unknown[] },
) {
  await mockLive(
    page,
    { threads: [THREAD], messages: [], todos: [TASK], projects: [PROJECT] },
    (path, _route, json) => {
      if (path === '/api/teams/t1/routing-settings') return json({ rules, policies: [] });
      if (path === '/api/teams/t1/antigravity-subscriptions')
        return json(subscriptions.antigravity ?? []);
      if (path === '/api/teams/t1/claude-subscriptions') return json(subscriptions.claude ?? []);
      return undefined;
    },
  );
  const loaded = Promise.all([
    page.waitForResponse((res) => res.url().includes('/routing-settings')),
    page.waitForResponse((res) => /\/(antigravity|claude)-subscriptions$/.test(res.url())),
  ]);
  await page.goto('/app');
  await loaded;
  await expect(page.getByTestId('chief-composer-input')).toBeVisible();
  // Two frames after the data lands, so a notice the data would raise has rendered.
  await page.evaluate(
    () =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

test('a signed-out Antigravity account that no route uses raises nothing in the chat', async ({
  page,
}) => {
  await home(page, API_ONLY, { antigravity: [SIGNED_OUT_AG] });
  await expect(page.getByTestId('antigravity-login-banner')).toHaveCount(0);
  await expect(page.getByText('Antigravity 登录需要处理')).toHaveCount(0);
});

test('sessions routed to a signed-out Antigravity account wait above the composer with 查看', async ({
  page,
}) => {
  await home(
    page,
    [
      rule('coordinator', 'anthropic-ultra', 'claude-sonnet-5-5'),
      rule('session', 'antigravity', 'gemini-3-pro'),
    ],
    { antigravity: [SIGNED_OUT_AG] },
  );
  const notice = page.getByTestId('antigravity-login-banner');
  await expect(notice).toBeVisible();
  await expect(notice).toHaveAttribute('data-variant', 'card');
  await expect(notice).toContainText('Antigravity 登录需要处理');
  await expect(notice.getByTestId('antigravity-login-warning')).toHaveAttribute(
    'data-login',
    'signed-out',
  );
  await expect(notice.getByRole('link', { name: '查看' })).toHaveAttribute(
    'href',
    '/app/settings/routing',
  );
  const noticeBox = await notice.boundingBox();
  const composerBox = await page.getByTestId('chief-composer-input').boundingBox();
  expect(noticeBox).not.toBeNull();
  expect(composerBox).not.toBeNull();
  expect(noticeBox!.y + noticeBox!.height).toBeLessThanOrEqual(composerBox!.y);
  await expect(page.locator('[data-home-banner]')).toHaveCount(0);
});

test('a routed Claude account that is only expiring, beside one that expired, raises nothing in the chat', async ({
  page,
}) => {
  await home(page, [rule('coordinator', 'claude-code', 'claude-opus-4-1')], {
    claude: [
      { id: 'sub-old', label: 'old', expiresAt: Date.now() - HOUR, createdAt: 1 },
      { id: 'sub-soon', label: 'soon', expiresAt: Date.now() + 2 * DAY, createdAt: 2 },
    ],
  });
  await expect(page.getByTestId('claude-login-banner')).toHaveCount(0);
});

test('every routed Claude account expired: one notice counts them above the composer', async ({
  page,
}) => {
  await home(page, [rule('coordinator', 'claude-code', 'claude-opus-4-1')], {
    claude: [
      { id: 'sub-a', label: 'a', expiresAt: Date.now() - HOUR, createdAt: 1 },
      { id: 'sub-b', label: 'b', expiresAt: Date.now() - 2 * HOUR, createdAt: 2 },
    ],
  });
  const notice = page.getByTestId('claude-login-banner');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('2 处 Claude 登录已过期');
  await expect(notice.getByTestId('claude-login-relogin')).toHaveText('重新登录');
});
