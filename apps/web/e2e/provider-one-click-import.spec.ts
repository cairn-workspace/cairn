import type {
  DesktopLocalProvider,
  DesktopProviderImportInput,
  DesktopProviderImportResult,
} from '@cairn/shared';
import { expect, type Page, test } from '@playwright/test';
import { enterDirectory } from './provider-picker';
import { mockLive } from './chief-home-mock';
import { evidenceShot } from './evidence.js';

const MODELS = [
  { id: 'glm-5.3', name: 'GLM-5.3' },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
];

const record = (providerId: string, label: string, fingerprint: string) => ({
  id: `p-${providerId}`,
  providerId,
  label,
  kind: 'custom',
  baseUrl: 'https://models.example.test/v1',
  api: 'openai-completions',
  authHeader: false,
  compat: {},
  models: MODELS,
  configurationFingerprint: fingerprint,
  createdBy: 'fixture-owner',
  createdAt: 1,
  updatedAt: 1,
});

interface World {
  found: DesktopLocalProvider[];
  imports: string[][];
  providers: ReturnType<typeof record>[];
  tests: string[];
  failedKey: boolean;
  gate: Promise<void> | null;
  open: (() => void) | null;
  machines?: unknown[];
  activated?: { accountId: string }[];
}

const FOUND: DesktopLocalProvider[] = [
  {
    providerId: 'opencode-go',
    label: 'OpenCode Go',
    state: 'ready',
    source: 'opencode',
  },
  {
    providerId: 'deepseek',
    label: 'DeepSeek',
    state: 'ready',
    source: 'opencode',
  },
  {
    providerId: 'anthropic-ultra',
    label: 'anthropic-ultra',
    state: 'key-only',
    source: 'pi',
  },
  {
    providerId: 'acme',
    label: 'acme',
    state: 'key-only',
    source: 'pi',
  },
];

function world(overrides: Partial<World> = {}): World {
  return {
    found: FOUND,
    imports: [],
    providers: [],
    tests: [],
    failedKey: false,
    gate: null,
    open: null,
    activated: [],
    ...overrides,
  };
}

async function open(page: Page, state: World) {
  await page.exposeFunction(
    'importProvidersOnDesktop',
    async ({ teamId, providerIds }: DesktopProviderImportInput): Promise<DesktopProviderImportResult[]> => {
      expect(teamId).toBe('t1');
      state.imports.push(providerIds);
      if (state.gate !== null) await state.gate;
      return providerIds.map((providerId) => {
        if (providerId === 'acme') return { providerId, status: 'unsupported' };
        const existing = state.providers.find((row) => row.providerId === providerId);
        if (existing !== undefined) {
          existing.configurationFingerprint = `${providerId}-updated-fp`;
          state.failedKey = providerId === 'anthropic-ultra';
          return { providerId, status: 'saved', id: existing.id, action: 'updated' };
        }
        const label = state.found.find((row) => row.providerId === providerId)?.label ?? providerId;
        const created = record(providerId, label, `${providerId}-fp`);
        state.providers.push(created);
        return { providerId, status: 'saved', id: created.id, action: 'created' };
      });
    },
  );
  await page.addInitScript((rows) => {
    const desktop = window as Window & {
      importProvidersOnDesktop: (
        input: DesktopProviderImportInput,
      ) => Promise<DesktopProviderImportResult[]>;
    };
    Object.assign(window, {
      cairnDesktop: {
        localProviders: {
          scan: async () => rows,
          import: desktop.importProvidersOnDesktop,
        },
      },
    });
  }, state.found);
  await mockLive(page, { threads: [], messages: [], machines: state.machines ?? [] }, (path, route, json) => {
    if (
      path === '/api/teams/t1/machines/m1/accounts/antigravity/active' &&
      route.request().method() === 'PUT'
    ) {
      state.activated?.push(route.request().postDataJSON() as { accountId: string });
      return json({ ok: true, runningSessions: [] });
    }
    if (path === '/api/teams/t1/model-sources') return json({ sources: [] });
    if (path === '/api/teams/t1/model-routing') return json({ connections: [] });
    if (path === '/api/teams/t1/providers') {
      return json({ presets: [], providers: state.providers, canTestConnection: true });
    }
    const tested = /^\/api\/teams\/t1\/providers\/([\w-]+)\/test$/.exec(path);
    if (tested?.[1] !== undefined && route.request().method() === 'POST') {
      const { model } = (route.request().postDataJSON() ?? {}) as { model?: string };
      state.tests.push(`${tested[1]}/${model ?? ''}`);
      const row = state.providers.find((entry) => entry.id === tested[1]);
      const failed = state.failedKey && row?.providerId === 'anthropic-ultra';
      return json({
        configurationFingerprint: row?.configurationFingerprint,
        status: failed ? 'failed' : 'ok',
        failure: failed ? 'auth' : null,
        reason: null,
        detail: null,
        httpStatus: failed ? 401 : 200,
        latencyMs: 120,
      });
    }
    return undefined;
  });
  await page.goto('/app/resources/providers');
}

async function openAddProvider(page: Page) {
  await page.getByTestId('routing-add-provider').click();
  const dialog = page.getByRole('dialog', { name: '添加服务商' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('the Providers page shows no standing card for providers found on this Mac', async ({
  page,
}) => {
  await open(page, world());
  await expect(page.getByTestId('routing-add-provider')).toBeVisible();
  await expect(page.getByText('在这台 Mac 上找到', { exact: false })).toHaveCount(0);
  await expect(page.getByTestId('local-provider-found')).toHaveCount(0);
});

test('Add provider lists the found providers first and one click imports and tests each', async ({
  page,
}) => {
  const state = world();
  await open(page, state);
  let dialog = await openAddProvider(page);
  const group = dialog.locator('fieldset').first();
  await expect(group).toHaveAttribute('data-testid', 'local-provider-found');
  await expect(group.locator('legend')).toHaveText('在这台 Mac 上找到');
  await expect(group.getByTestId('local-provider-import-opencode-go')).toContainText(
    'OpenCode Go',
  );
  await expect(group.getByTestId('local-provider-import-opencode-go')).toContainText(
    '来自 OpenCode',
  );
  await expect(group.getByTestId('local-provider-import-deepseek')).toContainText('导入');

  await group.getByTestId('local-provider-import-opencode-go').click();
  await expect.poll(() => state.imports).toEqual([['opencode-go']]);
  await expect(dialog).toBeHidden();
  await expect.poll(() => state.tests).toEqual([`p-opencode-go/${MODELS[0]?.id}`]);
  await expect(page.getByTestId('provider-attention')).toHaveCount(0);

  dialog = await openAddProvider(page);
  await expect(dialog.getByTestId('local-provider-import-opencode-go')).toHaveCount(0);
  await expect(dialog.getByTestId('local-provider-import-deepseek')).toBeVisible();
});

test('Add provider auto-detects an existing subscription such as Antigravity on this computer', async ({
  page,
}) => {
  const state = world({
    found: [
      {
        providerId: 'antigravity',
        label: 'Antigravity',
        state: 'ready',
        source: 'opencode',
      },
    ],
  });
  await open(page, state);
  const dialog = await openAddProvider(page);
  const group = dialog.locator('[data-testid="local-provider-found"]');
  await expect(group).toBeVisible();
  const row = group.getByTestId('local-provider-import-antigravity');
  await expect(row).toContainText('Antigravity');
  await row.click();
  await expect.poll(() => state.imports).toEqual([['antigravity']]);
  await expect(dialog).toBeHidden();
});

test('Add provider says where a runner subscription is signed in and adds another account from its row', async ({
  page,
}) => {
  const state = world({
    machines: [
      {
        id: 'm1',
        name: 'mac',
        kind: 'local',
        online: true,
        enabledRuntimes: ['pi', 'claude-code', 'antigravity'],
        capabilities: {
          accounts: {
            antigravity: {
              activeAccountId: 'agy-1',
              accounts: [
                {
                  id: 'agy-1',
                  label: 'dev@example.com',
                  identity: 'dev@example.com',
                  state: 'signed-in',
                  paused: false,
                },
              ],
            },
          },
        },
      },
    ],
  });
  await open(page, state);
  const dialog = await openAddProvider(page);
  await expect(dialog.getByTestId('detected-subscriptions')).toHaveCount(0);
  await enterDirectory(dialog, 'subscription');
  const row = dialog.locator('[data-preset-id="antigravity-subscription"]');
  await expect(row).toContainText('Antigravity 订阅');
  await expect(row.getByTestId('subscription-tile-status')).toHaveText('已在 1 台执行机上登录');
  await expect(dialog.locator('[data-preset-id="claude-subscription"]')).toHaveText('Claude 订阅');
  await evidenceShot(page, 'providers-detected-subscription.png');
  await row.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('dialog', { name: '添加 Antigravity 账号' })).toBeVisible();
  expect(state.activated).toEqual([]);
});

test('an existing provider shows Update key, replaces it, and reports the real failure', async ({
  page,
}) => {
  const state = world({
    providers: [record('anthropic-ultra', 'anthropic-ultra', 'anthropic-ultra-fp')],
  });
  await open(page, state);
  let dialog = await openAddProvider(page);
  const row = dialog.getByTestId('local-provider-import-anthropic-ultra');
  await expect(row).toContainText('来自 Pi');
  await expect(row).toContainText('更新密钥');
  await row.click();
  await expect(dialog).toBeHidden();
  expect(state.imports).toEqual([['anthropic-ultra']]);
  await expect(page.getByText('API key 无效或没有这个模型的权限')).toBeVisible();
  await page.locator('[data-instance-id="provider:p-anthropic-ultra"]').getByRole('button').first().click();
  await expect(page.getByTestId('provider-attention')).toHaveText('API key 无效');
  await expect(page.locator('[data-instance-id="provider:p-anthropic-ultra"]')).not.toContainText('API key 无效');
  dialog = await openAddProvider(page);
  await expect(dialog.getByTestId('local-provider-import-anthropic-ultra')).toHaveCount(0);
});

test('an id Cairn cannot map is not offered', async ({ page }) => {
  await open(page, world());
  const dialog = await openAddProvider(page);
  await expect(dialog.getByTestId('local-provider-import-deepseek')).toBeVisible();
  await expect(dialog.getByTestId('local-provider-import-acme')).toHaveCount(0);
  await expect(dialog.getByTestId('local-provider-import-anthropic-ultra')).toHaveCount(0);
});

test('the import row is disabled while the request is in flight', async ({ page }) => {
  const state = world();
  let release = () => {};
  state.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await open(page, state);
  const dialog = await openAddProvider(page);
  const button = dialog.getByTestId('local-provider-import-deepseek');
  await button.click();
  await expect(button).toBeDisabled();
  await expect(button).toContainText('导入中');
  await expect(dialog.getByTestId('local-provider-import-opencode-go')).toBeDisabled();
  release();
  await expect(dialog).toBeHidden();
  expect(state.imports).toEqual([['deepseek']]);
});

test('nothing found on this Mac leaves Add provider without the group', async ({ page }) => {
  await open(page, world({ found: [] }));
  const dialog = await openAddProvider(page);
  await expect(dialog.getByTestId('local-provider-found')).toHaveCount(0);
  await enterDirectory(dialog, 'api-key');
  await expect(dialog.locator('[data-preset-id="deepseek"]')).toBeVisible();
});

test('a browser build with no local file access shows nothing', async ({ page }) => {
  await mockLive(page, { threads: [], messages: [] }, (path, _route, json) => {
    if (path === '/api/teams/t1/model-sources') return json({ sources: [] });
    if (path === '/api/teams/t1/model-routing') return json({ connections: [] });
    if (path === '/api/teams/t1/providers')
      return json({ presets: [], providers: [], canTestConnection: false });
    return undefined;
  });
  await page.goto('/app/resources/providers');
  await expect(page.getByTestId('provider-list-lead')).toBeVisible();
  await expect(page.getByTestId('local-provider-found')).toHaveCount(0);
  const dialog = await openAddProvider(page);
  await expect(dialog.getByTestId('local-provider-found')).toHaveCount(0);
  await enterDirectory(dialog, 'api-key');
  await expect(dialog.locator('[data-preset-id="deepseek"]')).toBeVisible();
});
