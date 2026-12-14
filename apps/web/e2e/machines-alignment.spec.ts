import { expect, type Page, test } from '@playwright/test';

const NOW = Date.now();
const OLD_PIN = NOW - 6 * 3_600_000;
const FRESH_PIN = NOW - 60_000;

const inv = (runtime: string, version: string) => ({
  runtime,
  installState: 'available',
  version,
  installable: true,
  authState: 'logged_in',
  probedAt: NOW,
});

const drift = (runtime: string, desired: string, reported: string, pinAt: number) => ({
  runtime,
  desiredVersion: desired,
  reportedVersion: reported,
  desiredUpdatedAt: pinAt,
  status: desired === reported ? 'matched' : 'version_mismatch',
});

const runner = (id: string, name: string, codex: string, pinAt: number, online = true) => ({
  id,
  name,
  teamId: 'team-1',
  online,
  lastSeenAt: online ? NOW : NOW - 3 * 3_600_000,
  latestCliVersion: '0.42.0',
  kind: 'remote',
  enabledRuntimes: [],
  capabilities: {
    mcpServers: [],
    skills: [],
    osPlatform: 'linux',
    runnerProtocolVersion: 6,
    runtimes: [inv('claude', '2.1.3'), inv('codex', codex)],
  },
  harnessDrift: [drift('claude', '2.1.3', '2.1.3', pinAt), drift('codex', '0.98.0', codex, pinAt)],
});

async function stubStack(page: Page) {
  const machines = [
    runner('m-ok', 'alpha', '0.98.0', OLD_PIN),
    runner('m-stuck', 'build-linux-01', '0.97.1', OLD_PIN),
    runner('m-fresh', 'gamma', '0.97.1', FRESH_PIN),
    runner('m-off', 'old-laptop', '0.98.0', OLD_PIN, false),
  ];
  await page.route('**/api/**', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } });
  });
  await page.route('**/api/instance', (route) =>
    route.fulfill({
      json: {
        instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null },
        singleUser: true,
      },
    }),
  );
  await page.route('**/api/user/me', (route) =>
    route.fulfill({ json: { id: 'user-1', displayName: '我', avatarUrl: null } }),
  );
  await page.route('**/api/teams/team-1/machines', (route) => route.fulfill({ json: machines }));
  await page.route('**/api/teams/team-1/members', (route) => route.fulfill({ json: [] }));
}

const item = (page: Page, name: string) =>
  page.getByTestId('machine-item').filter({ hasText: name });

test('only a gap that outlived the grace window offers 重试对齐; aligned runners stay quiet', async ({
  page,
}) => {
  await stubStack(page);
  await page.goto('/app/settings/machines');
  await expect(page.getByTestId('machine-item')).toHaveCount(4);

  await expect(page.getByTestId('machine-retry-align')).toHaveCount(1);
  await expect(item(page, 'build-linux-01').getByTestId('machine-retry-align')).toBeVisible();
  await expect(item(page, 'build-linux-01').getByTestId('machine-alignment')).toHaveText(
    '1 项与服务器不一致',
  );
  await expect(item(page, 'gamma').getByTestId('machine-alignment')).toHaveText('正在对齐');
  await expect(item(page, 'alpha').getByTestId('machine-alignment')).toHaveCount(0);
  await expect(item(page, 'old-laptop').getByTestId('machine-alignment')).toHaveCount(0);
  await expect(page.getByTestId('machine-runtimes-panel')).toHaveCount(0);
});

test('Agent tools list each tool once with one spread, and 添加工具 offers only missing tools', async ({
  page,
}) => {
  await stubStack(page);
  await page.goto('/app/settings/machines');
  const rows = page.getByTestId('agent-tool-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: 'Claude Code' }).getByTestId('agent-tool-spread')).toHaveText(
    '3 台均已安装',
  );
  await expect(rows.filter({ hasText: 'Codex' }).getByTestId('agent-tool-spread')).toHaveText(
    '2 台不一致',
  );

  await page.getByTestId('agent-tool-add-open').click();
  const catalog = page.getByTestId('agent-tool-catalog');
  await expect(catalog).toBeVisible();
  await expect(catalog.getByTestId('agent-tool-catalog-claude')).toHaveCount(0);
  await expect(catalog.getByTestId('agent-tool-catalog-opencode')).toBeVisible();
  await catalog.getByRole('textbox', { name: '筛选工具' }).fill('open');
  await expect(catalog.getByTestId('agent-tool-catalog-opencode')).toBeVisible();
  await expect(catalog.getByTestId('agent-tool-catalog-kimi')).toHaveCount(0);
});

test('a runner opens its own difference page and comes back to the list', async ({ page }) => {
  await stubStack(page);
  await page.goto('/app/settings/machines');
  await item(page, 'build-linux-01').getByTestId('machine-open-diff').click();
  await expect(page).toHaveURL(/detail=m-stuck/);
  const view = page.getByTestId('machine-diff-view');
  await expect(view).toBeVisible();
  const gaps = view.getByTestId('machine-diff-gap');
  await expect(gaps).toHaveCount(1);
  await expect(gaps.first()).toContainText('Codex');
  await expect(gaps.first()).toContainText('v0.97.1 → v0.98.0');
  await expect(view.getByTestId('machine-retry-align')).toBeVisible();
  await expect(view.getByTestId('runner-runtime-claude')).toBeVisible();

  await page.goBack();
  await expect(page.getByTestId('machine-diff-view')).toHaveCount(0);
  await expect(page.getByTestId('machine-item')).toHaveCount(4);
});
