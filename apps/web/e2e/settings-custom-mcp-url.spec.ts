import type { McpConnectorRecord } from '@cairn/shared';
import { expect, type Page, test } from '@playwright/test';
import { mockLive } from './chief-home-mock';

const NOW = Date.now();

const connector = (fields: Partial<McpConnectorRecord> = {}): McpConnectorRecord => ({
  id: 'mcp-custom-1',
  teamId: 't1',
  slug: '127-0-0-1',
  label: '127.0.0.1',
  catalogId: null,
  transport: 'http',
  url: 'http://127.0.0.1:8080/mcp',
  headerNames: [],
  authKind: 'none',
  account: null,
  status: 'connected',
  statusReason: null,
  toolCount: 3,
  checkedAt: NOW,
  createdAt: NOW,
  updatedAt: NOW,
  ...fields,
});

async function openCustomDialog(
  page: Page,
  created: unknown[] = [],
  existing: McpConnectorRecord[] = [],
) {
  await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    const method = route.request().method();
    if (path === '/api/teams/t1/mcp-connectors' && method === 'GET') return json(existing);
    if (path === '/api/teams/t1/mcp-connectors' && method === 'POST') {
      const body = route.request().postDataJSON();
      created.push(body);
      return json(
        connector({
          slug: typeof body?.slug === 'string' ? body.slug : 'custom',
          label: typeof body?.label === 'string' ? body.label : 'Custom',
          url: typeof body?.url === 'string' ? body.url : 'http://127.0.0.1:8080/mcp',
        }),
      );
    }
    if (path === '/api/teams/t1/mcp-connectors/github') {
      return json({ available: false, installUrl: null, connectionReady: false });
    }
    if (path === '/api/teams/t1/mail/accounts') return json({ accounts: [] });
    return undefined;
  });

  await page.goto('/app/resources/mcp-servers');
  await page.getByTestId('connect-apps-view-plugins').click();
  await page.getByTestId('mcp-add-server').click();
  const dialog = page.getByRole('dialog', { name: '添加 MCP 服务器' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('allows local and Tailscale http:// MCP URLs and submits them cleanly', async ({ page }) => {
  const created: unknown[] = [];
  const dialog = await openCustomDialog(page, created);
  const input = dialog.getByTestId('mcp-url-input');
  const addButton = dialog.getByRole('button', { name: '添加', exact: true });

  await input.fill('http://127.0.0.1:8080/mcp');
  await expect(dialog.getByTestId('mcp-url-error')).toHaveCount(0);
  await expect(input).toHaveAttribute('aria-invalid', 'false');
  await expect(addButton).toBeEnabled();

  await input.fill('http://100.64.12.34:9000/mcp');
  await expect(dialog.getByTestId('mcp-url-error')).toHaveCount(0);
  await expect(addButton).toBeEnabled();

  await input.fill('http://studio-mac.tail4c2a.ts.net:8080/mcp');
  await expect(dialog.getByTestId('mcp-url-error')).toHaveCount(0);
  await expect(addButton).toBeEnabled();

  await addButton.click();
  await expect(dialog).toHaveCount(0);
  expect(created).toEqual([
    {
      kind: 'custom',
      slug: 'studio-mac',
      label: 'Studio Mac',
      url: 'http://studio-mac.tail4c2a.ts.net:8080/mcp',
    },
  ]);
});

test('shows a clear inline error instead of silently disabling Add on invalid URLs', async ({
  page,
}) => {
  const dialog = await openCustomDialog(page);
  const input = dialog.getByTestId('mcp-url-input');
  const addButton = dialog.getByRole('button', { name: '添加', exact: true });
  const inlineError = dialog.getByTestId('mcp-url-error');

  await input.fill('http://example.com/mcp');
  await expect(addButton).toBeDisabled();
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(inlineError).toBeVisible();
  await expect(inlineError).toHaveAttribute('role', 'alert');
  await expect(inlineError).toContainText('https://');

  await input.fill('not-a-url');
  await expect(addButton).toBeDisabled();
  await expect(inlineError).toBeVisible();

  await input.fill('https://user:pass@mcp.example.com/mcp');
  await expect(addButton).toBeDisabled();
  await expect(inlineError).toBeVisible();

  await input.fill('http://127.0.0.1:8080/mcp');
  await expect(inlineError).toHaveCount(0);
  await expect(input).toHaveAttribute('aria-invalid', 'false');
  await expect(addButton).toBeEnabled();
});

test('validates custom URL edits in ManageConnectorDialog with inline feedback', async ({
  page,
}) => {
  const patches: unknown[] = [];
  const existing = connector({
    id: 'mcp-local',
    slug: 'local-mcp',
    label: 'Local MCP',
    url: 'http://127.0.0.1:8080/mcp',
  });
  await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    const method = route.request().method();
    if (path === '/api/teams/t1/mcp-connectors' && method === 'GET') return json([existing]);
    if (path === '/api/teams/t1/mcp-connectors/mcp-local' && method === 'PATCH') {
      const body = route.request().postDataJSON();
      patches.push(body);
      return json({ ...existing, url: body.url });
    }
    if (path === '/api/teams/t1/mcp-connectors/github') {
      return json({ available: false, installUrl: null, connectionReady: false });
    }
    if (path === '/api/teams/t1/mail/accounts') return json({ accounts: [] });
    return undefined;
  });

  await page.goto('/app/resources/mcp-servers');
  await page.getByTestId('connect-apps-view-plugins').click();
  await page.getByRole('button', { name: '管理 Local MCP' }).click();
  const dialog = page.getByRole('dialog', { name: 'Local MCP' });
  await expect(dialog).toBeVisible();

  const urlInput = dialog.getByLabel('地址', { exact: true });
  const saveButton = dialog.getByRole('button', { name: '保存', exact: true });
  const inlineError = dialog.getByTestId('mcp-manage-url-error');

  await urlInput.fill('http://example.com/mcp');
  await expect(saveButton).toBeDisabled();
  await expect(inlineError).toBeVisible();
  await expect(urlInput).toHaveAttribute('aria-invalid', 'true');

  await urlInput.fill('http://100.64.12.34:9000/mcp');
  await expect(inlineError).toHaveCount(0);
  await expect(saveButton).toBeEnabled();
  await saveButton.click();
  await expect(page.getByTestId('mcp-recheck-result')).toHaveAttribute('data-phase', 'passed');
  expect(patches).toEqual([{ url: 'http://100.64.12.34:9000/mcp' }]);
});
