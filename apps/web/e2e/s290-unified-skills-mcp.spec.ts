import { expect, type Page, test } from '@playwright/test';
import type { McpConnectorRecord } from '@cairn/shared';
import { mockLive, PROJECT } from './chief-home-mock';

const SHOTS = process.env.S290_CAPTURE_DIR;
const SCHEME = process.env.S290_SCHEME === 'dark' ? 'dark' : 'light';
const WIDTH = Number(process.env.S290_WIDTH ?? 1440);

test.use({
  colorScheme: SCHEME,
  timezoneId: 'Asia/Shanghai',
  viewport: { width: WIDTH, height: WIDTH < 500 ? 844 : 900 },
});

const NOW = Date.now();

const CUSTOM_CONNECTORS: McpConnectorRecord[] = [
  {
    id: 'mcp-local-fs',
    teamId: 't1',
    slug: 'filesystem',
    label: 'Filesystem',
    catalogId: null,
    transport: 'stdio',
    url: null,
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace'],
    scope: 'global',
    projectId: null,
    enabled: true,
    machineIds: null,
    origin: 'local',
    sourceHarness: 'claude',
    sourceMachineId: 'm-macbook',
    machineAvailability: {
      'm-macbook': { available: true, reason: null, checkedAt: NOW - 60_000 },
    },
    headerNames: [],
    authKind: 'none',
    account: null,
    status: 'connected',
    statusReason: null,
    toolCount: 11,
    checkedAt: NOW - 60_000,
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 60_000,
  },
  {
    id: 'mcp-missing-bin',
    teamId: 't1',
    slug: 'postgres-local',
    label: 'Postgres Local',
    catalogId: null,
    transport: 'stdio',
    url: null,
    command: 'pg-mcp-server',
    args: ['--readonly'],
    scope: 'global',
    projectId: null,
    enabled: true,
    machineIds: null,
    origin: 'local',
    sourceHarness: 'codex',
    sourceMachineId: 'm-mini',
    machineAvailability: {
      'm-macbook': { available: false, reason: 'command_not_found', checkedAt: NOW - 30_000 },
    },
    headerNames: [],
    authKind: 'none',
    account: null,
    status: 'unchecked',
    statusReason: null,
    toolCount: null,
    checkedAt: null,
    createdAt: NOW - 43_200_000,
    updatedAt: NOW - 30_000,
  },
  {
    id: 'mcp-remote-wiki',
    teamId: 't1',
    slug: 'team-wiki',
    label: 'Team Wiki',
    catalogId: null,
    transport: 'http',
    url: 'https://mcp.wiki.example.com/sse',
    command: null,
    args: null,
    scope: 'project',
    projectId: 'p1',
    enabled: true,
    machineIds: null,
    origin: 'cairn',
    sourceHarness: null,
    sourceMachineId: null,
    machineAvailability: JSON.parse('null'),
    headerNames: ['Authorization'],
    authKind: 'none',
    account: null,
    status: 'connected',
    statusReason: null,
    toolCount: 4,
    checkedAt: NOW - 120_000,
    createdAt: NOW - 172_800_000,
    updatedAt: NOW - 120_000,
  },
];

const MACHINES = [
  {
    id: 'm-macbook',
    teamId: 't1',
    name: 'MacBook Pro',
    hostname: 'macbook-pro.local',
    os: 'darwin',
    arch: 'arm64',
    status: 'online',
    registrationState: 'registered',
    lastSeenAt: NOW - 5_000,
    createdAt: NOW - 86_400_000,
  },
  {
    id: 'm-mini',
    teamId: 't1',
    name: 'Build Mini',
    hostname: 'build-mini.local',
    os: 'linux',
    arch: 'x64',
    status: 'online',
    registrationState: 'registered',
    lastSeenAt: NOW - 8_000,
    createdAt: NOW - 86_400_000,
  },
];

const SKILLS = [
  {
    id: 'sk-local-claude',
    name: 'code-review-checklist',
    description: '从本机 Claude Code 自动发现并同步到全部执行机的代码评审规范',
    body: '# Code Review Checklist\n',
    sources: ['local'],
    enabled: true,
    origin: 'local',
    sourceHarness: 'claude',
    machineIds: null,
    updatedAt: NOW - 600_000,
  },
  {
    id: 'sk-disabled',
    name: 'legacy-deploy-flow',
    description: '旧版发布脚本技能（已全局停用，不写入各执行机）',
    body: '# Legacy Deploy\n',
    sources: ['cairn'],
    enabled: false,
    origin: 'cairn',
    sourceHarness: null,
    machineIds: null,
    updatedAt: NOW - 3_600_000,
  },
];

async function setupRoutes(page: Page, createdPayloads: unknown[] = []) {
  await mockLive(
    page,
    { threads: [], messages: [], projects: [{ ...PROJECT, id: 'p1', archivedAt: null }] },
    (path, route, json) => {
    const method = route.request().method();
    if (path === '/api/teams/t1/mcp-connectors' && method === 'GET') {
      return json(CUSTOM_CONNECTORS);
    }
    if (path === '/api/teams/t1/mcp-connectors' && method === 'POST') {
      const payload = route.request().postDataJSON();
      createdPayloads.push(payload);
      return json({
        ...CUSTOM_CONNECTORS[0],
        id: 'mcp-created',
        slug: payload.slug ?? 'created-mcp',
        label: payload.label ?? 'Created MCP',
        transport: payload.kind === 'stdio' ? 'stdio' : 'http',
        command: payload.command ?? null,
        args: payload.args ?? null,
        scope: payload.scope ?? 'global',
        machineIds: payload.machineIds ?? null,
        status: 'connected',
      });
    }
    if (path === '/api/teams/t1/mcp-connectors/github') {
      return json({ available: false, installUrl: null, connectionReady: false });
    }
    if (path === '/api/teams/t1/mail/accounts') {
      return json({ accounts: [] });
    }
    if (path === '/api/teams/t1/machines') {
      return json(MACHINES);
    }
    if (path === '/api/skills' && method === 'GET') {
      return json(SKILLS);
    }
    if (path === '/api/teams/t1/archived-skills') {
      return json([]);
    }
    if (path === '/api/teams/t1/skills/check-updates' && method === 'POST') {
      return json(SKILLS);
    }
    return undefined;
  });
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await page.screenshot({ path: `${SHOTS}/${SCHEME}-${WIDTH}-${name}.png` });
}

test('custom MCP list shows stdio, 2-tier scope, local discovery, unavailable preflight, and advanced machine filter', async ({
  page,
}) => {
  const createdPayloads: unknown[] = [];
  await setupRoutes(page, createdPayloads);
  await page.goto('/app/resources/mcp-servers');
  await page.getByTestId('connect-apps-view-plugins').click();
  await expect(page.getByTestId('connect-apps-custom-mcp-view')).toBeVisible();
  await expect(page.getByText('Filesystem', { exact: true })).toBeVisible();
  await expect(page.getByText('本机发现 · claude')).toBeVisible();
  await expect(page.getByText('本机未安装/不可用')).toBeVisible();
  await expect(page.getByText('暂停同步')).toHaveCount(0);
  await shot(page, 'mcp-list');

  await page.getByTestId('mcp-add-server').click();
  const dialog = page.getByRole('dialog', { name: '添加 MCP 服务器' });
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('mcp-transport-stdio').click();
  await dialog.getByTestId('mcp-scope-project').click();
  await dialog.getByTestId('mcp-command-input').fill('npx');
  await dialog.getByTestId('mcp-args-input').fill('-y @modelcontextprotocol/server-filesystem /workspace');
  await dialog.getByTestId('mcp-advanced-toggle').click();
  await expect(dialog.getByTestId('mcp-machine-filter')).toBeVisible();
  await expect(dialog.getByText('仅在指定执行机生效')).toBeVisible();
  await dialog.getByTestId('mcp-machine-filter-m-macbook').check();
  await expect(dialog.getByText('操作系统')).toHaveCount(0);
  await shot(page, 'mcp-dialog-stdio');

  await dialog.getByRole('button', { name: '添加', exact: true }).click();
  await expect.poll(() => createdPayloads.length).toBe(1);
  expect(createdPayloads[0]).toMatchObject({
    kind: 'stdio',
    command: 'npx',
    scope: 'project',
    projectId: 'p1',
    machineIds: ['m-macbook'],
  });
});

test('skills page shows local discovered badge and disabled state', async ({ page }) => {
  await setupRoutes(page);
  await page.goto('/app/resources/skills');
  await expect(page.getByText('code-review-checklist')).toBeVisible();
  await expect(page.getByText('本机发现 · claude')).toBeVisible();
  await expect(page.getByText('legacy-deploy-flow')).toBeVisible();
  await expect(page.getByText('已停用')).toBeVisible();
  await shot(page, 'skills-page');
});
