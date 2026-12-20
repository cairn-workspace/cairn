import type { DesktopProviderImportInput, DesktopProviderImportResult } from '@cairn/shared';
import { expect, type Page, test } from '@playwright/test';
import { mockLive, PROJECT } from './chief-home-mock';
import { evidenceShot } from './evidence.js';

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

interface World {
  subscription?: boolean;
  claudeCodeFound?: boolean;
  projects: unknown[];
  bound: boolean;
  rules: { use: string; provider: string; modelId: string }[];
  patches: { use: string; body: unknown }[];
  machines?: unknown[];
  local?: { providerId: string; state: string; models?: { id: string; name: string }[] }[];
  existing?: string[];
  desktopImports?: string[][];
  created?: {
    providerId: string;
    label?: string;
    baseUrl?: string;
    api?: string;
    authHeader?: boolean;
    apiKey?: string;
    models?: { id: string; name: string }[];
  }[];
  probe?: { status: 'ok' | 'failed'; models?: { id: string; name: string }[]; failure?: string; detail?: string | null };
  deleted?: string[];
  verdicts?: Record<string, { status: 'ok' | 'failed'; failure: string | null }>;
  tests?: string[];
  mac?: { screenRecording: string; accessibility: string; stepDone?: boolean };
  logins?: { machineId: string; vendor: string; body: unknown }[];
}

type DetectedSlot = {
  activeAccountId: string | null;
  accounts: Record<string, unknown>[];
  detected?: { identity?: string };
};

function importOn(world: World, machineId: string, vendor: string): string | null {
  const machine = (world.machines as { id: string; capabilities?: { accounts?: Record<string, DetectedSlot> } }[] | undefined)?.find(
    (m) => m.id === machineId,
  );
  const slot = machine?.capabilities?.accounts?.[vendor];
  if (slot?.detected === undefined) return null;
  const id = `acct-${vendor}`;
  slot.accounts.push({ id, label: slot.detected.identity ?? vendor, identity: slot.detected.identity, state: 'signed-in', paused: false, hostLogin: true });
  slot.activeAccountId = id;
  delete slot.detected;
  return id;
}

const liveCreated = (world: World) =>
  (world.created ?? []).filter((c) => !world.deleted?.includes(`p-${c.providerId}`));

const MACHINE = { id: 'm1', name: 'mac', online: true, enabledRuntimes: ['pi', 'claude-code'] };

async function open(page: Page, world: World, path = '/app') {
  if (world.mac !== undefined) {
    await page.addInitScript((mac) => {
      const w = window as Window & { cairnDesktop?: Record<string, unknown>; macPerms?: Record<string, string>; macStepDone?: boolean; macGuided?: number };
      w.macPerms = { automation: 'granted', screenRecording: mac.screenRecording, accessibility: mac.accessibility };
      w.macStepDone = mac.stepDone === true;
      w.macGuided = 0;
      w.cairnDesktop = {
        ...(w.cairnDesktop ?? {}),
        ownComputer: {
          permissions: async () => ({ ...w.macPerms }),
          guide: async () => {
            w.macGuided = (w.macGuided ?? 0) + 1;
            return true;
          },
          machineId: async () => 'm1',
          stepDone: async () => w.macStepDone === true,
          markStepDone: async () => {
            w.macStepDone = true;
            return true;
          },
        },
      };
    }, world.mac);
  }
  if (world.local !== undefined) {
    const found = world.local;
    await page.exposeFunction('importProvidersOnDesktop', ({ teamId, providerIds }: DesktopProviderImportInput): DesktopProviderImportResult[] => {
      expect(teamId).toBe('t1');
      world.desktopImports = [...(world.desktopImports ?? []), providerIds];
      return providerIds.map((providerId) => {
        const row = found.find((candidate) => candidate.providerId === providerId && candidate.state === 'ready');
        if (row === undefined) return { providerId, status: 'missing' };
        world.created = [...(world.created ?? []), {
          providerId, label: providerId, models: row.models ?? [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
        }];
        world.bound = true;
        return { providerId, status: 'saved', id: `p-${providerId}`, action: 'created' };
      });
    });
    await page.addInitScript((rows) => {
      const desktop = window as Window & {
        importProvidersOnDesktop: (input: DesktopProviderImportInput) => Promise<DesktopProviderImportResult[]>;
      };
      Object.assign(window, {
        cairnDesktop: {
          localProviders: {
            scan: async () => rows,
            import: desktop.importProvidersOnDesktop,
          },
        },
      });
    }, found.map(({ providerId, state, label }) => ({ providerId, state, label: label ?? providerId })));
  }
  await mockLive(
    page,
    { threads: [], messages: [], projects: world.projects, todos: [] },
    (p, route, json) => {
      const tested = /^\/api\/teams\/t1\/providers\/([\w-]+)\/test$/.exec(p);
      if (tested?.[1] !== undefined && route.request().method() === 'POST') {
        const { model } = (route.request().postDataJSON() ?? {}) as { model?: string };
        const key = `${tested[1]}/${model}`;
        world.tests = [...(world.tests ?? []), key];
        const verdict = world.verdicts?.[key] ?? { status: 'ok', failure: null };
        return json({
          ...verdict,
          reason: verdict.status === 'ok' ? null : 'upstream refused',
          httpStatus: null,
          detail: null,
          latencyMs: null,
        });
      }
      if (p === '/api/teams/t1/providers/probe-models' && route.request().method() === 'POST') {
        const reply = world.probe ?? {
          status: 'failed',
          failure: 'network',
          detail: null,
        };
        return json(reply);
      }
      if (p === '/api/teams/t1/providers' && route.request().method() === 'POST') {
        const body = route.request().postDataJSON() as NonNullable<World['created']>[number];
        world.created = [...(world.created ?? []), body];
        world.bound = true;
        return json({ id: `p-${body.providerId}`, ...body }, 201);
      }
      const removed = /^\/api\/teams\/t1\/providers\/([\w-]+)$/.exec(p);
      if (removed?.[1] !== undefined && route.request().method() === 'DELETE') {
        world.deleted = [...(world.deleted ?? []), removed[1]];
        world.bound = liveCreated(world).length > 0;
        return route.fulfill({ status: 204 });
      }
      const login = /^\/api\/teams\/t1\/machines\/([\w-]+)\/accounts\/(\w+)\/login$/.exec(p);
      if (login?.[1] !== undefined && login[2] !== undefined && route.request().method() === 'POST') {
        world.logins = [...(world.logins ?? []), { machineId: login[1], vendor: login[2], body: route.request().postDataJSON() }];
        return json({ loginId: `L-${login[1]}-${login[2]}` });
      }
      const polled = /^\/api\/teams\/t1\/machines\/([\w-]+)\/accounts\/logins\/L-[\w-]+-(\w+)$/.exec(p);
      if (polled?.[1] !== undefined && polled[2] !== undefined) {
        const accountId = importOn(world, polled[1], polled[2]);
        return json({
          machineId: polled[1],
          vendor: polled[2],
          loginId: `L-${polled[1]}-${polled[2]}`,
          ...(accountId === null ? { state: 'failed', error: 'nothing to import' } : { state: 'completed', accountId }),
        });
      }
      if (
        p === '/api/teams/t1/machines/m1/accounts/antigravity/active' &&
        route.request().method() === 'PUT'
      ) {
        world.patches.push({ use: 'account-active-antigravity', body: route.request().postDataJSON() });
        return json({ ok: true, runningSessions: [] });
      }
      if (p === '/api/teams/t1/providers') {
        return json({
          presets: [],
          providers: [
            ...(world.bound
              ? [
                  {
                    id: 'p1',
                    providerId: 'p1',
                    label: 'Claude token',
                    models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
                  },
                ]
              : []),
            ...liveCreated(world).map((c) => ({
              id: `p-${c.providerId}`,
              providerId: c.providerId,
              label: c.label ?? c.providerId,
              models: c.models ?? [],
            })),
            ...(world.existing ?? []).map((id) => ({ id, providerId: id, label: id })),
          ],
        });
      }
      if (p === '/api/teams/t1/model-routing') {
        return json({
          connections: [
            ...(world.subscription
              ? [{ id: 's1', vendor: 'anthropic', kind: 'subscription', models: [], available: true }]
              : []),
          ],
          settings: {},
        });
      }
      if (p === '/api/teams/t1/machines') return json(world.machines ?? [MACHINE]);
      if (p === '/api/teams/t1/model-sources') {
        return json({
          sources: [
            ...(world.claudeCodeFound
              ? [{ runtime: 'claude-code', installed: true, hostname: 'mac', models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }] }]
              : []),
            ...(world.bound
              ? [
                  {
                    runtime: 'pi',
                    provider: 'p1',
                    providerLabel: 'Claude token',
                    models: [
                      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
                      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
                    ],
                  },
                ]
              : []),
            ...liveCreated(world).map((c) => ({
              runtime: 'pi',
              provider: c.providerId,
              providerLabel: c.label ?? c.providerId,
              models: c.models ?? [],
            })),
          ],
        });
      }
      if (p === '/api/teams/t1/routing-settings') {
        return json({
          rules: world.rules,
          policies: [],
          coordinatorDefault: world.bound
            ? { reason: 'provider', provider: 'p1', modelId: 'claude-opus-5-5' }
            : world.subscription && world.claudeCodeFound
              ? { reason: 'claude-code', provider: 'claude-code', modelId: 'claude-sonnet-5-5' }
              : { reason: 'none', provider: null, modelId: null },
        });
      }
      const patch = /^\/api\/teams\/t1\/routing-rules\/(\w+)$/.exec(p);
      if (patch?.[1] !== undefined && route.request().method() === 'PATCH') {
        const body = route.request().postDataJSON() as { provider: string; modelId: string };
        world.patches.push({ use: patch[1], body });
        world.rules.push({ use: patch[1], ...body });
        return json({ id: `r-${patch[1]}`, use: patch[1], ...body });
      }
      if (p === '/api/teams/t1/chief' && !world.bound && !(world.subscription && world.claudeCodeFound)) {
        return json({ chief: { id: 'c', userId: 'u1', teamId: 't1', agent: null }, agentActor: null, context: null, watches: [], wakes: [] });
      }
      return undefined;
    },
  );
  await page.goto(path);
}

const fresh = (): World => ({ projects: [], bound: true, rules: [], patches: [] });

test('C9: a team with no projects lands on the setup page, and confirming saves the Coordinator rule only and opens the conversation', async ({ page }) => {
  const world = fresh();
  await open(page, world);
  const setup = page.getByTestId('first-run-setup');
  await expect(setup).toBeVisible();
  await expect(page.getByTestId('first-run-step-1')).toHaveAttribute('data-state', 'done');
  await expect(page.getByTestId('first-run-step-2')).toHaveAttribute('data-state', 'now');
  await expect(page.getByTestId('first-run-pick-coordinator')).toHaveText(/Claude Opus 5\.5/);
  await expect(page.getByTestId('first-run-pick-session')).toHaveCount(0);
  await evidenceShot(page, 'first-run-step-now.png');
  await expect(setup).toContainText('任务默认用 Coordinator 的模型');
  await expect(setup).not.toContainText('因为');
  await page.getByTestId('first-run-confirm').click();
  await expect.poll(() => world.patches.map((p) => p.use)).toEqual(['coordinator']);
  expect(world.patches[0]?.body).toEqual({ provider: 'p1', modelId: 'claude-opus-5-5' });
  await expect(setup).toHaveCount(0);
  await expect(page.getByTestId('home-c')).toBeVisible();
});

test('the change control opens the model picker, and confirming saves the model picked there', async ({ page }) => {
  const world = fresh();
  await open(page, world);
  const coordinator = page.getByTestId('first-run-pick-coordinator');
  await coordinator.getByRole('button', { name: /^换一个/ }).click();
  await page.getByRole('option', { name: 'Claude Sonnet 5.5' }).click();
  await expect(coordinator).toContainText('Claude Sonnet 5.5');
  expect(world.patches).toEqual([]);
  await page.getByTestId('first-run-confirm').click();
  await expect.poll(() => world.patches.map((p) => p.use)).toEqual(['coordinator']);
  expect(world.patches[0]?.body).toEqual({ provider: 'p1', modelId: 'claude-sonnet-5-5' });
});

test('without a provider, step 1 shows three separated directories, and Subscription opens Claude Pro / Max sign-in', async ({ page }) => {
  await open(page, { ...fresh(), bound: false });
  await expect(page.getByTestId('first-run-step-1')).toHaveAttribute('data-state', 'now');
  await expect(page.getByTestId('first-run-setup')).not.toContainText('本机 Claude Code');
  await expect(page.getByTestId('first-run-setup').getByRole('switch')).toHaveCount(0);
  await expect(page.getByTestId('local-provider-import')).toHaveCount(0);
  const picker = page.getByTestId('first-run-add-provider');
  await expect(picker.getByTestId('first-run-provider-directories')).toBeVisible();
  await expect(picker.getByTestId('first-run-dir-subscription')).toBeVisible();
  await expect(picker.getByTestId('first-run-dir-api-key')).toBeVisible();
  await expect(picker.getByTestId('first-run-dir-ollama')).toBeVisible();
  await expect(picker.locator('[data-preset-id]')).toHaveCount(0);
  await evidenceShot(page, 'root-1440-dark.png');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page).toHaveURL(/\/app(\?|$)/);
  await picker.getByTestId('first-run-dir-subscription').click();
  await expect(picker.getByRole('textbox', { name: '搜索服务商…' })).toBeVisible();
  await expect(picker.locator('[data-preset-id="anthropic"]')).toHaveCount(0);
  await picker.locator('[data-preset-id="claude-subscription"]').click();
  await expect(page.getByRole('dialog', { name: '添加 Claude 账号' })).toBeVisible();
});

test('the Add account picker auto-detects an existing subscription such as Antigravity on this computer', async ({
  page,
}) => {
  const world: World = {
    ...fresh(),
    bound: false,
    local: [{ providerId: 'antigravity', state: 'ready', label: 'Antigravity' }],
  };
  await open(page, world);
  const picker = page.getByTestId('first-run-add-provider');
  const group = picker.getByTestId('local-provider-found');
  await expect(group).toBeVisible();
  await expect(group.locator('legend')).toHaveText('在这台 Mac 上找到');
  const row = group.getByTestId('local-provider-import-antigravity');
  await expect(row).toContainText('Antigravity');
  await row.click();
  await expect.poll(() => world.created?.map((c) => c.providerId)).toEqual(['antigravity']);
});

test('the first-run picker says where a runner subscription is signed in, with no second current switch', async ({
  page,
}) => {
  const world: World = {
    ...fresh(),
    bound: false,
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
  };
  await open(page, world);
  const picker = page.getByTestId('first-run-add-provider');
  await expect(picker.getByTestId('detected-subscriptions')).toHaveCount(0);
  await expect(picker.getByTestId('first-run-dir-subscription-status')).toHaveText('已登录');
  await picker.getByTestId('first-run-dir-subscription').click();
  const row = picker.locator('[data-preset-id="antigravity-subscription"]');
  await expect(row.getByTestId('subscription-tile-status')).toHaveText('已在 1 台执行机上登录');
  await expect(picker.getByText('设为当前')).toHaveCount(0);
  await evidenceShot(page, 'first-run-detected-subscription.png');
  await row.click();
  await expect(page.getByRole('dialog', { name: '添加 Antigravity 账号' })).toBeVisible();
  expect(world.patches).toEqual([]);
});

const detectedWorld = (): World => ({
  ...fresh(),
  bound: false,
  machines: [
    {
      id: 'm1',
      name: 'DESKTOP-7K2Q',
      kind: 'local',
      online: true,
      enabledRuntimes: ['pi', 'claude-code', 'codex'],
      capabilities: {
        osPlatform: 'windows',
        accounts: {
          doubao: { activeAccountId: null, accounts: [], detected: { identity: '豆包用户 12345' } },
          codex: { activeAccountId: null, accounts: [], detected: { identity: 'dev@example.com' } },
        },
      },
    },
    {
      id: 'm2',
      name: 'mac-mini',
      kind: 'remote',
      online: false,
      enabledRuntimes: ['pi', 'claude-code'],
      capabilities: {
        osPlatform: 'darwin',
        accounts: { claude: { activeAccountId: null, accounts: [], detected: { identity: 'ian@example.com' } } },
      },
    },
  ],
});

test('a fresh install lists the subscriptions it found, all ticked, and adds none until 导入', async ({ page }) => {
  const world = detectedWorld();
  await open(page, world);
  const picker = page.getByTestId('first-run-add-provider');
  await expect(picker.getByTestId('first-run-dir-subscription-status')).toHaveText('已检测到');
  await picker.getByTestId('first-run-dir-subscription').click();
  const found = picker.getByTestId('detected-subscriptions');
  await expect(found.getByTestId('detected-subscription')).toHaveCount(3);
  const doubao = found.locator('[data-testid="detected-subscription"][data-vendor="doubao"]');
  const codex = found.locator('[data-testid="detected-subscription"][data-vendor="codex"]');
  const claude = found.locator('[data-testid="detected-subscription"][data-vendor="claude"]');
  await expect(doubao).toContainText('豆包用户 12345');
  await expect(doubao.getByRole('checkbox')).toBeChecked();
  await expect(codex.getByRole('checkbox')).toBeChecked();
  await expect(claude.getByRole('checkbox')).toBeDisabled();
  await expect(claude.getByTestId('account-host')).toHaveText('mac-mini');
  await expect(claude).toContainText('离线，暂时不能导入');
  await expect(picker.locator('[data-preset-id="doubao-subscription"]').getByTestId('subscription-tile-status')).toHaveText(
    '已检测到登录',
  );
  await evidenceShot(page, 'first-run-detected-import.png');
  expect(world.logins ?? []).toEqual([]);

  await found.getByTestId('detected-subscriptions-import').click();
  await expect(found).toHaveCount(0);
  expect(world.logins).toEqual([
    { machineId: 'm1', vendor: 'codex', body: { mode: 'import' } },
    { machineId: 'm1', vendor: 'doubao', body: { mode: 'import' } },
  ]);
  await expect(picker.locator('[data-preset-id="doubao-subscription"]').getByTestId('subscription-tile-status')).toHaveText(
    '已在 1 台执行机上登录',
  );
});

for (const width of [1440, 800]) {
  test(`at ${width}px the found subscriptions read in aligned columns: vendor, account, then the machine with its OS icon`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, detectedWorld());
    const picker = page.getByTestId('first-run-add-provider');
    await picker.getByTestId('first-run-dir-subscription').click();
    const rows = picker.getByTestId('detected-subscriptions').getByTestId('detected-subscription');
    await expect(rows).toHaveCount(3);
    const columns = await rows.evaluateAll((els) =>
      els.map((row) => {
        const box = (id: string) => {
          const el = row.querySelector(`[data-testid="${id}"]`);
          if (el === null) return null;
          const r = el.getBoundingClientRect();
          return { left: Math.round(r.left), right: Math.round(r.right), weight: getComputedStyle(el).fontWeight };
        };
        const icon = row.querySelector('[data-testid="account-host"] [data-slot="machine-os-icon"]');
        return {
          vendor: box('detected-subscription-vendor'),
          identity: box('detected-subscription-identity'),
          host: box('account-host'),
          os: icon?.getAttribute('title') ?? null,
          hostText: row.querySelector('[data-testid="account-host"]')?.textContent ?? null,
        };
      }),
    );
    expect(columns.map((row) => [row.os, row.hostText])).toEqual([
      ['Windows', 'DESKTOP-7K2Q'],
      ['Windows', 'DESKTOP-7K2Q'],
      ['macOS', 'mac-mini'],
    ]);
    for (const key of ['vendor', 'identity', 'host'] as const) {
      expect(new Set(columns.map((row) => row[key]?.left)).size, `${key} column starts at one edge`).toBe(1);
    }
    for (const row of columns) {
      expect(row.vendor && row.identity && row.host).toBeTruthy();
      expect(row.vendor?.right ?? 0).toBeLessThan(row.identity?.left ?? 0);
      expect(row.identity?.right ?? 0).toBeLessThan(row.host?.left ?? 0);
      expect(row.vendor?.weight).not.toBe(row.identity?.weight);
    }
  });
}

test('跳过 adds nothing: the found subscriptions stay off the provider list', async ({ page }) => {
  const world = detectedWorld();
  await open(page, world);
  const picker = page.getByTestId('first-run-add-provider');
  await picker.getByTestId('first-run-dir-subscription').click();
  const found = picker.getByTestId('detected-subscriptions');
  await found.getByTestId('detected-subscriptions-skip').click();
  await expect(found).toHaveCount(0);
  expect(world.logins ?? []).toEqual([]);
  await page.goto('/app/settings/routing');
  await expect(page.getByTestId('routing-add-provider')).toBeVisible();
  await expect(page.locator('[data-instance-id^="account:"]')).toHaveCount(0);
});

test('the provider directories start below the language switch', async ({ page }) => {
  await open(page, { ...fresh(), bound: false });
  const directories = page.getByTestId('first-run-provider-directories');
  const language = page.locator('[data-testid="first-run-locale-en"]:visible');
  const directoriesBox = await directories.boundingBox();
  const languageBox = await language.boundingBox();
  expect(directoriesBox).not.toBeNull();
  expect(languageBox).not.toBeNull();
  expect((languageBox?.y ?? 0) + (languageBox?.height ?? 0)).toBeLessThanOrEqual(
    directoriesBox?.y ?? 0,
  );
});

test('the API key directory opens a vendor form in place, and Cancel goes back to the API key list', async ({ page }) => {
  await open(page, { ...fresh(), bound: false });
  const picker = page.getByTestId('first-run-add-provider');
  await picker.getByTestId('first-run-dir-api-key').click();
  await expect(picker.locator('[data-preset-id="claude-subscription"]')).toHaveCount(0);
  await evidenceShot(page, 'apikey-dir-1440-dark.png');
  await picker.locator('[data-preset-id="anthropic"]').click();
  await expect(picker.getByLabel('API 密钥')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await picker.getByRole('button', { name: '取消' }).click();
  await expect(picker.locator('[data-preset-id="anthropic"]')).toBeVisible();
  await picker.getByTestId('first-run-dir-back').click();
  await expect(picker.getByTestId('first-run-provider-directories')).toBeVisible();
});

test('the Ollama directory opens a pre-filled local endpoint form, auto-probes models, and submits without an API key', async ({ page }) => {
  const world: World = {
    ...fresh(),
    bound: false,
    probe: {
      status: 'ok',
      models: [
        { id: 'llama3.2', name: 'Llama 3.2' },
        { id: 'qwen2.5-coder:7b', name: 'Qwen 2.5 Coder 7B' },
      ],
    },
  };
  await open(page, world);
  const picker = page.getByTestId('first-run-add-provider');
  await picker.getByTestId('first-run-dir-ollama').click();
  await expect(picker.locator('#dlg-provider-label')).toHaveValue('Ollama');
  await expect(picker.locator('#dlg-provider-id')).toHaveValue('ollama');
  await expect(picker.locator('#dlg-provider-baseurl')).toHaveValue('http://localhost:11434/v1');
  await expect(picker.locator('#dlg-provider-authheader')).not.toBeChecked();
  await expect(picker.getByTestId('custom-probe-status')).toContainText('已读取 2 个模型');
  await expect(picker.locator('[data-model-chip="llama3.2"]')).toBeVisible();
  await evidenceShot(page, 'ollama-dir-1440-dark.png');
  await picker.getByRole('button', { name: '添加', exact: true }).click();
  await expect.poll(() => world.created?.length ?? 0).toBe(1);
  expect(world.created?.[0]).toMatchObject({
    providerId: 'ollama',
    label: 'Ollama',
    baseUrl: 'http://localhost:11434/v1',
    api: 'openai-completions',
    authHeader: false,
  });
  expect(world.created?.[0]?.apiKey).toBeUndefined();
});

test('ChatGPT subscription signs in in place inside the Subscription directory, and Cancel returns to it', async ({ page }) => {
  await open(page, { ...fresh(), bound: false });
  await page.route('{http,https}://*/api/teams/t1/providers/oauth/openai-codex/device', (route) =>
    route.fulfill({
      json: {
        state: 'first-run-state',
        userCode: 'FRST-0001',
        verificationUri: 'https://auth.example.test/device',
        intervalSeconds: 60,
      },
    }),
  );
  const picker = page.getByTestId('first-run-add-provider');
  await picker.getByTestId('first-run-dir-subscription').click();
  await picker.locator('[data-preset-id="openai-codex"]').click();
  await expect(picker).toHaveAccessibleName('登录 ChatGPT');
  await expect(picker.getByTestId('sign-in-code')).toHaveText('FRST-0001');
  await expect(picker.getByTestId('device-sign-in-open')).toBeEnabled();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await picker.getByRole('button', { name: '取消', exact: true }).click();
  await expect(picker.locator('[data-preset-id="openai-codex"]')).toBeVisible();
});

test('reloading the setup page never flashes the Coordinator home', async ({ page }) => {
  await open(page, { ...fresh(), bound: false });
  await expect(page.getByTestId('first-run-add-provider')).toBeVisible();
  await page.route('{http,https}://*/api/teams/t1/routing-settings', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.fallback();
  });
  await page.addInitScript(() => {
    const seen = { home: false };
    Object.assign(window, { __seen: seen });
    new MutationObserver(() => {
      if (document.querySelector('[data-route="board"], [data-testid="home-c"]')) seen.home = true;
    }).observe(document, { childList: true, subtree: true });
  });
  await page.reload();
  await expect(page.getByTestId('first-run-add-provider')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __seen: { home: boolean } }).__seen.home)).toBe(false);
});

test('the welcome side draws the ink spiral as far as the open step', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, { ...fresh(), bound: false });
  const spiral = page.getByTestId('first-run-setup').locator('[data-slot="ink-spiral"]');
  await expect(spiral).toBeVisible();
  await expect(spiral).toHaveAttribute('data-drawn', '0.33');
  await page.setViewportSize({ width: 1280, height: 800 });
  const rail = await page.getByTestId('first-run-setup').locator('ol').first().boundingBox();
  const drawn = await spiral.boundingBox();
  expect((rail?.y ?? 0) + (rail?.height ?? 0)).toBeLessThanOrEqual(drawn?.y ?? 0);
  await page.setViewportSize({ width: 1440, height: 680 });
  await expect(spiral).toBeHidden();
});

test('the language switch on the setup page changes the page language', async ({ page }) => {
  await open(page, fresh());
  await page.getByRole('radio', { name: 'English' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Welcome to Cairn');
  await expect(page.getByTestId('first-run-confirm')).toHaveText('Confirm and start chatting');
});

test('the new-project dialog says which step is missing until setup is done', async ({ page }) => {
  await open(page, { ...fresh(), bound: false }, '/app/project/new');
  await expect(page.getByTestId('project-new-blocked')).toContainText('还差第 1 步：接入模型');
  await page.getByRole('button', { name: '去完成设置' }).click();
  await expect(page.getByTestId('first-run-setup')).toBeVisible();
});

test('setup can be skipped for now and stays skipped across reloads; a team with projects never sees the page', async ({ page }) => {
  await open(page, { ...fresh(), bound: false });
  await expect(page.getByTestId('first-run-setup')).toBeVisible();
  await expect(page.getByTestId('first-run-skip')).toBeVisible();
  await expect(page.getByTestId('first-run-skip')).toHaveText('暂时跳过');
  await page.getByTestId('first-run-skip').click();
  await expect(page.getByTestId('first-run-setup')).toHaveCount(0);
  await expect(page.getByTestId('home-c')).toBeVisible();
  await expect(page.getByTestId('setup-prompt')).toBeVisible();
  await page.reload();
  await expect(page.getByTestId('first-run-setup')).toHaveCount(0);
  await expect(page.getByTestId('home-c')).toBeVisible();

  const other = await page.context().newPage();
  await open(other, { ...fresh(), projects: [PROJECT] });
  await expect(other.getByTestId('home-c')).toBeVisible();
  await expect(other.getByTestId('first-run-setup')).toHaveCount(0);
});

test('skipping setup unblocks /app/project/new at both step 1 and step 2', async ({ page, browser }) => {
  await open(page, { ...fresh(), bound: false });
  await page.getByTestId('first-run-skip').click();
  await expect(page.getByTestId('home-c')).toBeVisible();

  await page.goto('/app/project/new');
  await expect(page.locator('#prj-new-name')).toBeVisible();
  await expect(page.getByTestId('project-new-blocked')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '创建项目' })).toBeVisible();

  const step2Context = await browser.newContext();
  const step2Page = await step2Context.newPage();
  try {
    await open(step2Page, fresh());
    await step2Page.getByTestId('first-run-skip').click();
    await expect(step2Page.getByTestId('home-c')).toBeVisible();
    await step2Page.goto('/app/project/new');
    await expect(step2Page.locator('#prj-new-name')).toBeVisible();
    await expect(step2Page.getByTestId('project-new-blocked')).toHaveCount(0);
  } finally {
    await step2Context.close();
  }
});

test('a saved Claude subscription with Claude Code found is the Coordinator pick', async ({ page }) => {
  const world: World = { ...fresh(), bound: false, subscription: true, claudeCodeFound: true };
  await open(page, world);
  await expect(page.getByTestId('first-run-step-1')).toHaveAttribute('data-state', 'done');
  await expect(page.getByTestId('first-run-pick-coordinator')).toContainText('Claude Sonnet 5.5');
  await page.getByTestId('first-run-confirm').click();
  await expect.poll(() => world.patches.map((p) => p.use)).toEqual(['coordinator']);
  expect(world.patches[0]?.body).toEqual({ provider: 'claude-code', modelId: 'claude-sonnet-5-5' });
});

test('a saved subscription without Claude Code on this computer says what is missing', async ({ page }) => {
  await open(page, { ...fresh(), bound: false, subscription: true });
  await expect(page.getByTestId('first-run-step-1')).toHaveAttribute('data-state', 'now');
  await expect(page.getByTestId('first-run-setup')).toContainText('现在先添加一个服务商，Coordinator 即可开始工作');
});

const TWO = [
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  { id: 'gone-model', name: 'Gone model' },
];

test('Import all keeps step 1 open and checks every imported provider before step 2', async ({ page }) => {
  const world: World = {
    ...fresh(),
    bound: false,
    local: [
      { providerId: 'relay', state: 'ready' },
      { providerId: 'gateway', state: 'ready' },
      { providerId: 'anthropic', state: 'needs-login' },
    ],
    verdicts: { 'p-gateway/claude-opus-5-5': { status: 'failed', failure: 'auth' } },
  };
  await open(page, world);
  const card = page.getByTestId('local-provider-import');
  await expect(card).toContainText('在这台 Mac 上找到 2 个服务商');
  await card.getByRole('button', { name: '全部导入' }).click();
  await expect.poll(() => world.desktopImports).toEqual([['relay', 'gateway']]);
  expect(world.created?.map((c) => [c.providerId, c.apiKey])).toEqual([
    ['relay', undefined],
    ['gateway', undefined],
  ]);
  const list = page.getByTestId('first-run-provider-check');
  await expect(list).toContainText('导入了 2 个服务商');
  await expect(page.getByTestId('first-run-step-1')).toHaveAttribute('data-state', 'now');
  await expect(list.getByTestId('provider-check-relay')).toContainText('能用');
  const gateway = list.getByTestId('provider-check-gateway');
  await expect(gateway).toContainText('不能用');
  await expect(gateway).toContainText('密钥被拒绝');
  await gateway.getByRole('button', { name: '移除' }).click();
  await expect.poll(() => world.deleted).toEqual(['p-gateway']);
  await expect(gateway).toHaveCount(0);
  await list.getByRole('button', { name: '下一步：确认模型' }).click();
  await expect(page.getByTestId('first-run-step-2')).toHaveAttribute('data-state', 'now');
});

test('a provider with some broken models reads partly usable, and step 2 lists neither its broken model nor a rejected provider', async ({ page }) => {
  const world: World = {
    ...fresh(),
    bound: false,
    local: [
      { providerId: 'relay', state: 'ready', models: TWO },
      { providerId: 'gateway', state: 'ready', models: TWO },
    ],
    verdicts: {
      'p-relay/gone-model': { status: 'failed', failure: 'not-found' },
      'p-gateway/claude-opus-5-5': { status: 'failed', failure: 'auth' },
    },
  };
  await open(page, world);
  await page.getByTestId('local-provider-import').getByRole('button', { name: '全部导入' }).click();
  const relay = page.getByTestId('provider-check-relay');
  await expect(relay).toContainText('部分能用');
  await expect(relay).toContainText('gone-model');
  await expect(relay).toContainText('服务商没有这个模型');
  await page.getByRole('button', { name: '下一步：确认模型' }).click();
  await page.getByTestId('first-run-pick-coordinator').getByRole('button', { name: /^换一个/ }).click();
  await expect(page.getByRole('option', { name: 'Claude Opus 5.5' }).first()).toBeVisible();
  await expect(page.getByRole('option', { name: 'Gone model' })).toHaveCount(0);
});

test('Undo this import on the check list removes what it added and shows the provider list again', async ({ page }) => {
  const world: World = {
    ...fresh(),
    bound: false,
    local: [
      { providerId: 'relay', state: 'ready' },
      { providerId: 'gateway', state: 'ready' },
    ],
  };
  await open(page, world);
  await page.getByTestId('local-provider-import').getByRole('button', { name: '全部导入' }).click();
  await page.getByTestId('first-run-provider-check').getByRole('button', { name: '撤销这次导入' }).click();
  await expect.poll(() => world.deleted).toEqual(['p-relay', 'p-gateway']);
  await expect(page.getByTestId('first-run-provider-check')).toHaveCount(0);
  await expect(page.getByTestId('local-provider-import')).toContainText('在这台 Mac 上找到 2 个服务商');
});

test('confirming tries the picked model first and saves nothing when it does not answer', async ({ page }) => {
  const world: World = {
    ...fresh(),
    verdicts: { 'p1/claude-opus-5-5': { status: 'failed', failure: 'upstream' } },
  };
  await open(page, world);
  await page.getByTestId('first-run-confirm').click();
  await expect(page.getByTestId('first-run-pick-coordinator')).toContainText('服务商暂时未响应或额度已用完');
  await expect.poll(() => world.tests).toContain('p1/claude-opus-5-5');
  expect(world.patches).toEqual([]);
});

test('Choose lists what was found; sign-in and already-added providers cannot be picked', async ({ page }) => {
  const world: World = {
    ...fresh(),
    bound: false,
    existing: ['gateway'],
    local: [
      { providerId: 'relay', state: 'ready' },
      { providerId: 'other', state: 'ready' },
      { providerId: 'gateway', state: 'ready' },
      { providerId: 'anthropic', state: 'needs-login' },
    ],
  };
  await open(page, world);
  const card = page.getByTestId('local-provider-import');
  await card.getByRole('button', { name: '选择' }).click();
  await expect(card.getByRole('checkbox', { name: 'anthropic' })).toBeDisabled();
  await expect(card).toContainText('要在 Cairn 里登录');
  await expect(card.getByRole('checkbox', { name: 'gateway' })).toBeDisabled();
  await expect(card).toContainText('已添加');
  await card.getByRole('checkbox', { name: 'other' }).click();
  await card.getByRole('button', { name: '导入 1 个' }).click();
  await expect.poll(() => world.created?.map((c) => c.providerId)).toEqual(['relay']);
});

test('the change menu groups models by provider name without a generic heading', async ({ page }) => {
  await open(page, fresh());
  await page.getByTestId('first-run-pick-coordinator').getByRole('button', { name: /^换一个/ }).click();
  const menu = page.locator('.routing-rule-model-menu:visible');
  await expect(menu.getByRole('option', { name: 'Claude Opus 5.5' })).toBeVisible();
  await expect(menu).not.toContainText('服务商');
  await expect(menu.getByText('Claude token', { exact: true })).toHaveCount(1);
});

test('desktop first run lets a new machine connect directly to an existing Cairn host', async ({
  page,
}) => {
  await open(page, { ...fresh(), bound: false });
  await expect(page.getByTestId('first-run-connect-host')).toHaveCount(0);

  const calls: Array<{ method: string; arg?: unknown }> = [];
  await page.exposeFunction('recordHostCall', (method: string, arg: unknown) => {
    calls.push({ method, arg });
    if (method === 'addRemote') {
      const input = arg as { name?: string; url: string };
      return {
        activeId: 'local',
        connections: [
          { id: 'local', kind: 'local', name: 'This computer', url: null },
          { id: 'remote-studio', kind: 'remote', name: input.name ?? input.url, url: input.url },
        ],
        residentSupported: false,
        residentInstalled: false,
        attachedToResident: false,
      };
    }
    return {
      activeId: 'local',
      connections: [{ id: 'local', kind: 'local', name: 'This computer', url: null }],
      residentSupported: false,
      residentInstalled: false,
      attachedToResident: false,
    };
  });
  await page.addInitScript(() => {
    const win = window as Window & {
      recordHostCall: (method: string, arg?: unknown) => Promise<unknown>;
    };
    Object.assign(window, {
      cairnDesktop: {
        host: {
          status: () => win.recordHostCall('status'),
          addRemote: (input: unknown) => win.recordHostCall('addRemote', input),
          removeRemote: (id: string) => win.recordHostCall('removeRemote', id),
          switch: (id: string) => win.recordHostCall('switch', id),
          setResident: (enabled: boolean) => win.recordHostCall('setResident', enabled),
        },
      },
    });
  });

  await open(page, { ...fresh(), bound: false });
  const entry = page.getByTestId('first-run-connect-host');
  await expect(entry).toBeVisible();
  await entry.click();

  // The same 更换主机 dialog as everywhere else: from this computer with nothing saved, it asks for the new address.
  const dialog = page.getByRole('dialog', { name: '更换主机' });
  await expect(dialog).toBeVisible();
  // Plain http reaches another computer only as an insecure page, where copy buttons stop working.
  await dialog.getByTestId('host-change-address').fill('http://100.64.0.12:8787');
  await dialog.getByTestId('host-change-confirm').click();
  await expect(dialog.getByRole('alert')).toHaveText('请使用主机的 https:// 地址。');
  expect(calls.filter((c) => c.method === 'addRemote')).toHaveLength(0);

  await dialog.getByTestId('host-change-address').fill('');
  await dialog.getByTestId('host-change-confirm').click();
  await expect(dialog.getByRole('alert')).toHaveText('请输入以 https:// 开头的完整主机地址。');
  expect(calls.filter((c) => c.method === 'addRemote')).toHaveLength(0);

  await dialog.getByTestId('host-change-address').fill('https://studio-mac.tail4c2a.ts.net/app');
  await dialog.getByTestId('host-change-confirm').click();
  await expect
    .poll(() => calls.filter((c) => c.method !== 'status'))
    .toEqual([
      {
        method: 'addRemote',
        arg: { url: 'https://studio-mac.tail4c2a.ts.net' },
      },
      { method: 'switch', arg: 'remote-studio' },
    ]);
});

const MAC_DENIED = { screenRecording: 'denied', accessibility: 'denied' };

test('a Mac missing both permissions gets a third setup step that flips to allowed by itself and closes on Continue', async ({ page }) => {
  const world: World = { ...fresh(), mac: MAC_DENIED };
  await open(page, world);
  await expect(page.getByTestId('first-run-step-3')).toHaveAttribute('data-state', 'open');
  await page.getByTestId('first-run-confirm').click();
  await expect(page.getByTestId('first-run-step-3')).toHaveAttribute('data-state', 'now');
  await expect(page.getByTestId('first-run-setup')).toContainText('屏幕录制让 Coordinator 看到屏幕');
  await expect(page.getByTestId('mac-permission-screenRecording')).toHaveAttribute('data-status', 'missing');
  await expect(page.getByTestId('mac-permission-accessibility')).toHaveAttribute('data-status', 'missing');
  await expect(page.getByTestId('first-run-mac-continue')).toHaveCount(0);
  await page.getByTestId('mac-permission-open-accessibility').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { macGuided: number }).macGuided)).toBe(1);
  await page.evaluate(() => {
    (window as unknown as { macPerms: Record<string, string> }).macPerms.accessibility = 'granted';
  });
  await expect(page.getByTestId('mac-permission-accessibility')).toHaveAttribute('data-status', 'granted');
  await expect(page.getByTestId('mac-permission-screenRecording')).toHaveAttribute('data-status', 'missing');
  await page.evaluate(() => {
    (window as unknown as { macPerms: Record<string, string> }).macPerms.screenRecording = 'granted';
  });
  await expect(page.getByTestId('first-run-mac-continue')).toBeVisible();
  await page.getByTestId('first-run-mac-continue').click();
  await expect(page.getByTestId('first-run-setup')).toHaveCount(0);
  await expect(page.getByTestId('home-c')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { macStepDone: boolean }).macStepDone)).toBe(true);
});

test('the permission step can be left for later, and never blocks the first project', async ({ page }) => {
  const world: World = { ...fresh(), rules: [{ use: 'coordinator', provider: 'p1', modelId: 'claude-opus-5-5' }], mac: MAC_DENIED };
  await open(page, world);
  await expect(page.getByTestId('first-run-step-3')).toHaveAttribute('data-state', 'now');
  await page.getByTestId('first-run-mac-skip').click();
  await expect(page.getByTestId('first-run-setup')).toHaveCount(0);
  await expect(page.getByTestId('home-c')).toBeVisible();
});

test('a second Mac joining a set-up team sees the permission step alone; a Mac already recorded does not', async ({ page }) => {
  await open(page, { ...fresh(), projects: [PROJECT], mac: MAC_DENIED });
  await expect(page.getByTestId('first-run-setup')).toBeVisible();
  await expect(page.getByTestId('first-run-step-1')).toContainText('授权这台 Mac');
  await expect(page.getByTestId('first-run-step-2')).toHaveCount(0);
  await page.getByTestId('first-run-mac-skip').click();
  await expect(page.getByTestId('home-c')).toBeVisible();

  const other = await page.context().newPage();
  await open(other, { ...fresh(), projects: [PROJECT], mac: { ...MAC_DENIED, stepDone: true } });
  await expect(other.getByTestId('home-c')).toBeVisible();
  await expect(other.getByTestId('first-run-setup')).toHaveCount(0);
});

test('the 3-directory onboarding fits cleanly in light, dark, and 800px without horizontal overflow', async ({ browser }) => {
  const noOverflow = async (page: Page) => {
    const dims = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
    }));
    expect(dims.scroll).toBeLessThanOrEqual(dims.client);
  };
  const world: World = {
    ...fresh(),
    bound: false,
    probe: {
      status: 'ok',
      models: [
        { id: 'llama3.2', name: 'Llama 3.2' },
        { id: 'qwen2.5-coder:7b', name: 'Qwen 2.5 Coder 7B' },
      ],
    },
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
  };

  for (const scheme of ['light', 'dark'] as const) {
    const desktop = await browser.newContext({
      viewport: { width: 1440, height: 860 },
      colorScheme: scheme,
      locale: 'zh-CN',
    });
    const dp = await desktop.newPage();
    try {
      await open(dp, world);
      if (scheme === 'light') {
        await dp.evaluate(() => document.documentElement.classList.add('light'));
      }
      await expect(dp.getByTestId('first-run-provider-directories')).toBeVisible();
      await noOverflow(dp);
      if (scheme === 'light') await evidenceShot(dp, 'root-1440-light.png');
      else await evidenceShot(dp, 'root-1440-dark-signedin.png');

      await dp.getByTestId('first-run-dir-subscription').click();
      await expect(dp.getByTestId('first-run-dir-panel-subscription')).toBeVisible();
      await noOverflow(dp);
      if (scheme === 'light') await evidenceShot(dp, 'sub-dir-1440-light.png');

      await dp.getByTestId('first-run-dir-back').click();
      await dp.getByTestId('first-run-dir-api-key').click();
      await expect(dp.getByTestId('first-run-dir-panel-api-key')).toBeVisible();
      await noOverflow(dp);
      if (scheme === 'light') await evidenceShot(dp, 'apikey-dir-1440-light.png');

      await dp.getByTestId('first-run-dir-back').click();
      await dp.getByTestId('first-run-dir-ollama').click();
      await expect(dp.getByTestId('custom-probe-status')).toContainText('已读取 2 个模型');
      await noOverflow(dp);
      if (scheme === 'light') await evidenceShot(dp, 'ollama-dir-1440-light.png');
    } finally {
      await desktop.close();
    }

    const narrow = await browser.newContext({
      viewport: { width: 800, height: 844 },
      colorScheme: scheme,
      locale: 'zh-CN',
    });
    const mp = await narrow.newPage();
    try {
      await open(mp, world);
      if (scheme === 'light') {
        await mp.evaluate(() => document.documentElement.classList.add('light'));
      }
      await expect(mp.getByTestId('first-run-provider-directories')).toBeVisible();
      await noOverflow(mp);
      await evidenceShot(mp, `root-800-${scheme}.png`);

      await mp.getByTestId('first-run-dir-ollama').click();
      await expect(mp.getByTestId('custom-probe-status')).toContainText('已读取 2 个模型');
      await noOverflow(mp);
      await evidenceShot(mp, `ollama-800-${scheme}.png`);
    } finally {
      await narrow.close();
    }
  }
});
