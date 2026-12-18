import { expect, request, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { LOBEHUB_MONO } from '../src/icons/lobehub-mono.js';
import { bootLiveServer, type LiveServer } from './live-server';


test.describe.configure({ mode: 'serial' });
let server: LiveServer;
let api: APIRequestContext;
let teamId: string;
let machineToken: string;

test.setTimeout(120_000);

test.beforeAll(async () => {
  server = await bootLiveServer(null);
  api = await request.newContext({ baseURL: server.base });

  const teams = (await (await api.get('/api/teams')).json()) as { id: string }[];
  teamId = teams[0]!.id;

  const started = await api.post('/api/machine/enroll/start', {
    data: { name: 'e2e-runner' },
  });
  expect(started.status()).toBe(200);
  const { enrollId } = (await started.json()) as { enrollId: string };
  const confirmed = await api.post('/api/machine/enroll/confirm', { data: { enrollId } });
  expect(confirmed.status()).toBe(200);
  const { machine } = (await confirmed.json()) as { machine: { token: string } };
  machineToken = machine.token;

  const presence = await api.post('/api/machine/presence', {
    headers: { authorization: `Bearer ${machineToken}` },
    data: {
      capabilities: {
        mcpServers: [],
        skills: [],
        devin: { installed: false },
        accounts: {
          claude: {
            activeAccountId: 'e2e-claude',
            accounts: [
              {
                id: 'e2e-claude',
                label: 'e2e claude',
                state: 'signed-in',
                paused: false,
              },
            ],
          },
        },
      },
      claudeCode: {
        installed: true,
        hostname: 'e2e-runner',
        models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
      },
    },
  });
  expect(presence.status()).toBe(200);

  const created = await api.post(`/api/teams/${teamId}/providers`, {
    headers: { origin: server.base },
    data: {
      providerId: 'devin',
      label: 'e2e devin',
      baseUrl: 'https://api.cognition.ai/v1',
      api: 'openai-completions',
      apiKey: 'e2e-devin-static-token',
      models: [{ id: 'swe-2-high', name: 'SWE-2' }],
    },
  });
  expect(created.status()).toBe(201);

  const put = await api.put(`/api/teams/${teamId}/top-models`, {
    headers: { origin: server.base },
    data: {
      models: [
        { provider: 'devin', modelId: 'swe-2-high', thinkingLevel: null },
        { provider: 'claude-code', modelId: 'claude-sonnet-5-5', thinkingLevel: null },
      ],
    },
  });
  expect(put.status()).toBe(200);
});

test.afterAll(async () => {
  await api?.dispose();
  await server?.dispose();
});

async function frequentRow(page: Page, modelName: string): Promise<Locator> {
  await page.goto(`${server.base}/app/settings/routing?tab=routing`);
  const row = page
    .getByRole('dialog', { name: '设置' })
    .getByTestId('frequent-model-row')
    .filter({ hasText: modelName });
  await expect(row).toBeVisible();
  return row;
}

async function expectThinkingLevels(row: Locator, modelName: string, expected: string[]) {
  const trigger = row.getByRole('combobox', { name: `${modelName} 的思考强度` });
  await trigger.click();
  await expect(row.page().getByRole('option')).toHaveText(expected);
  await row.page().keyboard.press('Escape');
}

test('a stored SWE-2 row resolves against the live model sources', async ({ page }) => {
  const row = await frequentRow(page, 'SWE-2');
  await expect(row).not.toHaveAttribute('data-unavailable', '');
  await expect(row).not.toContainText('不可用');
  await expect(row).toContainText('Devin');

  const icon = row.getByTestId('frequent-model-mark').locator('svg');
  await expect(icon.locator('path').first()).toHaveAttribute('d', LOBEHUB_MONO.devin.paths[0]!);

  await expectThinkingLevels(row, 'SWE-2', ['默认（高）', '中', '高', '最大']);
});

test('a stored Claude Sonnet 5.5 row resolves against the live model sources', async ({ page }) => {
  const row = await frequentRow(page, 'Claude Sonnet 5.5');
  await expect(row).not.toHaveAttribute('data-unavailable', '');
  await expect(row).not.toContainText('不可用');
  await expect(row).toContainText(/Claude Sonnet 5\.5\s*Claude/);
  await expect(row).not.toContainText('Claude Code');

  const icon = row.getByTestId('frequent-model-mark').locator('svg');
  await expect(icon).toHaveAttribute('viewBox', LOBEHUB_MONO.claude.viewBox);
  await expect(icon.locator('path').first()).toHaveAttribute('d', LOBEHUB_MONO.claude.paths[0]);
  await expect(icon.locator('path').first()).toHaveAttribute('fill', '#D97757');

  await expectThinkingLevels(row, 'Claude Sonnet 5.5', [
    '默认（中）',
    '低',
    '中',
    '高',
    '极高',
    '最大',
  ]);
});

test('without a signed-in Claude account on the runner the stored Claude Code row is not offered as usable', async ({
  page,
}) => {
  const updated = await api.post('/api/machine/presence', {
    headers: { authorization: `Bearer ${machineToken}` },
    data: {
      capabilities: {
        mcpServers: [],
        skills: [],
        devin: { installed: false },
        accounts: {
          claude: {
            activeAccountId: null,
            accounts: [],
          },
        },
      },
      claudeCode: {
        installed: true,
        hostname: 'e2e-runner',
        models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
      },
    },
  });
  expect(updated.ok()).toBe(true);
  await page.goto(`${server.base}/app/settings/routing?tab=routing`);
  const rows = page.getByRole('dialog', { name: '设置' }).getByTestId('frequent-model-row');
  await expect(rows.filter({ hasText: 'SWE-2' })).toBeVisible();
  const claudeRow = rows.filter({ hasText: /claude-sonnet-5-5|Claude Sonnet 5\.5/ });
  await expect(claudeRow.and(page.locator(':not([data-unavailable])'))).toHaveCount(0);
});
