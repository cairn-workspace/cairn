import { expect, type Page, test } from '@playwright/test';
import { mockLive, PROJECT, THREAD } from './chief-home-mock';

const QUOTA = '/app?scenario=quota-wait';

function makePiQuotaTodo(index: number, probeAt: number, withQuota = true) {
  return {
    id: `todo-pi-${index}`,
    teamId: 't1',
    projectId: PROJECT.id,
    title: `额度暂停任务 ${index}`,
    spec: '',
    phase: 'building',
    phaseAt: Date.now() - index * 60_000,
    archivedAt: null,
    seqNum: 200 + index,
    orderIndex: index,
    assignment: null,
    agent: null,
    latestBuildId: `sess-pi-${index}`,
    oarSessionId: `sess-pi-${index}`,
    lastRunAt: Date.now() - 30_000,
    hasChanges: false,
    hasPlan: true,
    buildHistory: [],
    sourceTodo: null,
    sourceBuildId: null,
    sourceKind: null,
    sourceRef: null,
    v: 1,
    quotaWait: withQuota
      ? {
          kind: 'quota',
          providerId: 'pi',
          label: 'pi',
          modelId: null,
          retryAfterMs: 3_600_000,
          probeAt,
          userResumeAt: probeAt,
        }
      : null,
    waitingOn: withQuota ? { on: 'quota', retryAt: probeAt } : undefined,
    execution: {
      runtime: 'pi',
      provider: 'opencode',
      modelId: 'hy4-flash-free',
      machineId: 'm-ready',
    },
  };
}

async function setupLiveQuotaMock(
  page: Page,
  state: {
    todos: ReturnType<typeof makePiQuotaTodo>[];
    todosDelayMs?: number;
    switchedCalls?: Array<{ todoId: string; model: unknown }>;
  },
) {
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [
        {
          id: 'm-ready',
          teamId: 't1',
          kind: 'remote',
          name: 'Mac mini',
          displayName: 'Mac mini',
          online: true,
          capabilities: {
            mcpServers: [],
            skills: [],
            runtimes: [
              { runtime: 'pi', installState: 'available', authState: 'logged_in', models: [] },
              {
                runtime: 'codebuddy',
                installState: 'available',
                authState: 'logged_in',
                models: [{ id: 'hy4flash-free', name: 'HY4 Flash Free' }],
              },
            ],
            accounts: {
              codebuddy: {
                activeAccountId: 'acct-cb-1',
                accounts: [{ id: 'acct-cb-1', label: 'CodeBuddy Free', state: 'ok', paused: false }],
              },
            },
          },
        },
      ],
    },
    (path, route, json) => {
      if (path === '/api/teams/t1/model-routing') {
        return json({
          connections: [{ id: 'conn-cb', kind: 'provider', label: 'CodeBuddy', available: true }],
          rules: [],
        });
      }
      if (path === '/api/teams/t1/providers') {
        return json({
          presets: [],
          providers: [
            {
              id: 'p-opencode',
              providerId: 'opencode',
              label: 'OpenCode',
              api: 'openai-completions',
              models: [],
            },
            {
              id: 'p-r3',
              providerId: 'r3-gw',
              label: 'R3 网关',
              api: 'anthropic-messages',
              models: [],
            },
          ],
        });
      }
      if (path === '/api/teams/t1/model-sources') {
        return json({
          sources: [
            {
              runtime: 'pi',
              provider: 'opencode',
              providerLabel: 'OpenCode',
              installed: true,
              runnable: true,
              models: [{ id: 'hy4-flash-free', name: 'HY4 Flash Free', thinkingLevels: [] }],
            },
            {
              runtime: 'codebuddy',
              provider: 'codebuddy',
              providerLabel: 'CodeBuddy',
              installed: true,
              runnable: true,
              models: [{ id: 'hy4flash-free', name: 'HY4 Flash Free', thinkingLevels: [] }],
            },
            {
              runtime: 'pi',
              provider: 'r3-gw',
              providerLabel: 'R3 网关',
              installed: true,
              runnable: true,
              models: [{ id: 'claude-sonnet-5', name: 'Claude Sonnet 5', thinkingLevels: [] }],
            },
          ],
        });
      }
      if (path === '/api/teams/t1/top-models') {
        return json({
          models: [
            { provider: 'opencode', modelId: 'hy4-flash-free', thinkingLevel: null },
            { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
          ],
          updatedAt: 1,
        });
      }
      if (path === '/api/todos') {
        const archived = new URL(route.request().url()).searchParams.get('archived') === '1';
        if (archived) return json([]);
        const delay = state.todosDelayMs ?? 0;
        if (delay > 0) {
          return new Promise<void>((resolve) => {
            setTimeout(() => {
              void json(state.todos).then(resolve);
            }, delay);
          });
        }
        return json(state.todos);
      }
      if (path === '/api/tasks') {
        return json({
          entries: state.todos.map((item) => ({
            ...item,
            createdBy: 'u1',
            ownerId: 'u1',
            kind: 'todo',
            section: 'working',
          })),
        });
      }
      const modelMatch = /^\/api\/todos\/([^/]+)\/model$/.exec(path);
      if (modelMatch && route.request().method() === 'PUT') {
        const todoId = decodeURIComponent(modelMatch[1] ?? '');
        const body = route.request().postDataJSON() as {
          model: { provider: string; modelId: string };
        };
        state.switchedCalls?.push({ todoId, model: body.model });
        state.todos = state.todos.map((item) =>
          item.id === todoId
            ? {
                ...item,
                quotaWait: null,
                waitingOn: undefined,
                execution: {
                  runtime: 'codebuddy',
                  provider: body.model.provider,
                  modelId: body.model.modelId,
                  machineId: 'm-ready',
                },
              }
            : item,
        );
        return json({
          choice: body.model,
          next: { provider: body.model.provider, modelId: body.model.modelId },
          projectDefault: { provider: 'r3-gw', modelId: 'claude-sonnet-5' },
          fromNextTurn: false,
          out: null,
        });
      }
      if (path === '/api/teams/t1/machines/server/accounts') return json({ accounts: {} });
      if (path === '/api/teams/t1/prs') return json([]);
      if (path === '/api/teams/t1/im/pairing-requests') return json({ requests: [] });
      return undefined;
    },
  );
}

test('the quota notice above the composer names the relay lane and the event type', async ({ page }) => {
  await page.goto(QUOTA);
  const banner = page.locator('[data-quota-banner]');

  await expect(banner).toBeVisible();
  await expect(page.locator('[data-home-banner] [data-quota-banner]')).toHaveCount(0);
  await expect(page.locator('[data-quota-banner] + [data-testid="chief-composer-block"]')).toHaveCount(1);
  await expect(banner).toContainText('Relay 186');
  await expect(banner).toContainText('额度用完');
  await expect(banner).toHaveAttribute('data-variant', 'card');
  await expect(banner).toContainText(/Relay 186 额度用完 · \d+ 个任务 · (\d{1,2}月\d{1,2}日 )?\d{2}:\d{2} 恢复/);
  await expect(banner).toContainText('额度恢复前，这些任务停在原处');
});

test('no-suspend baseline: the 01 scenario home has zero quota banners (legacy zero regression)', async ({ page }) => {
  await page.goto('/app?scenario=01');
  await expect(page.getByTestId('home-c')).toBeVisible();
  await expect(page.locator('[data-quota-banner]')).toHaveCount(0);
});

test('s276: QuotaNotice dismiss button hides the banner across reloads and reappears on a new quota event', async ({
  page,
}) => {
  await page.goto(QUOTA);
  const banner = page.locator('[data-quota-banner]');
  await expect(banner).toBeVisible();

  const dismissBtn = page.getByTestId('quota-notice-dismiss');
  await expect(dismissBtn).toBeVisible();
  await dismissBtn.click();
  await expect(banner).toHaveCount(0);

  await page.reload();
  await expect(page.getByTestId('home-c')).toBeVisible();
  await expect(banner).toHaveCount(0);

  await page.evaluate(() => {
    window.localStorage.setItem('cairn.dismissedQuotaNotice', 'stale-fingerprint');
  });
  await page.reload();
  await expect(banner).toBeVisible();
});

test('QuotaNotice switch-model button lets the owner pick another model in fixture scenario', async ({
  page,
}) => {
  await page.goto(QUOTA);
  const banner = page.locator('[data-quota-banner]');
  await expect(banner).toBeVisible();

  const switchBtn = page.getByTestId('quota-notice-switch-model');
  await expect(switchBtn).toBeVisible();
  await switchBtn.click();

  const picker = page.getByTestId('quota-notice-switch-model-picker');
  await expect(picker).toBeVisible();
  await picker.getByTestId('model-option').first().click();

  await expect(picker).toHaveCount(0);
  await expect(banner).toHaveCount(0);
});

test('live 4-task pi quota banner switches all paused tasks to an available replacement model and clears', async ({
  page,
}) => {
  const probeAt = Date.now() + 2 * 3_600_000;
  const switchedCalls: Array<{ todoId: string; model: unknown }> = [];
  const state = {
    todos: [1, 2, 3, 4].map((index) => makePiQuotaTodo(index, probeAt)),
    switchedCalls,
  };
  await setupLiveQuotaMock(page, state);
  await page.goto('/app');

  const banner = page.locator('[data-quota-banner]');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('pi 额度用完 · 4 个任务');

  await page.getByTestId('quota-notice-switch-model').click();
  const picker = page.getByTestId('quota-notice-switch-model-picker');
  await expect(picker).toBeVisible();
  await expect(picker.getByTestId('quota-notice-switch-footnote')).toContainText(
    '将为这 4 个暂停任务切换模型并继续',
  );

  const openCodeProvider = picker.locator(
    '[data-testid="model-provider"][data-provider-key="provider:p-opencode"]',
  );
  await expect(openCodeProvider).toHaveAttribute('data-out', 'true');
  await openCodeProvider.click();
  await expect(picker.getByTestId('model-out-note')).toContainText('额度用完');
  await picker.getByTestId('model-option').first().click({ force: true });
  await expect(picker).toBeVisible();

  await picker.locator('[data-testid="model-provider"][data-provider-key="account:codebuddy"]').click();
  await picker.getByTestId('model-option').first().click();

  await expect(picker).toHaveCount(0);
  await expect(banner).toHaveCount(0);
  expect(switchedCalls.map((call) => call.todoId).sort()).toEqual([
    'todo-pi-1',
    'todo-pi-2',
    'todo-pi-3',
    'todo-pi-4',
  ]);
});

test('dismissed quota banner stays hidden across reload race, probeAt bumps, count jitter, and probe gaps, but shows a new lane', async ({
  page,
}) => {
  const initialProbeAt = Date.now() + 2 * 3_600_000;
  const state = {
    todos: [1, 2, 3, 4].map((index) => makePiQuotaTodo(index, initialProbeAt)),
    todosDelayMs: 0,
  };
  await setupLiveQuotaMock(page, state);
  await page.goto('/app');

  const banner = page.locator('[data-quota-banner]');
  await expect(banner).toBeVisible();
  await page.getByTestId('quota-notice-dismiss').click();
  await expect(banner).toHaveCount(0);

  state.todosDelayMs = 150;
  state.todos = [1, 2, 3].map((index) => makePiQuotaTodo(index, initialProbeAt + 600_000));
  await page.reload();
  await expect(page.getByTestId('home-c')).toBeVisible();
  await page.waitForTimeout(300);
  await expect(banner).toHaveCount(0);

  state.todos = [1, 2, 3, 4].map((index) => makePiQuotaTodo(index, initialProbeAt + 1_200_000));
  await page.reload();
  await expect(page.getByTestId('home-c')).toBeVisible();
  await page.waitForTimeout(300);
  await expect(banner).toHaveCount(0);

  state.todos = [makePiQuotaTodo(1, initialProbeAt + 1_200_000, false)];
  await page.reload();
  await expect(page.getByTestId('home-c')).toBeVisible();
  await page.waitForTimeout(300);
  state.todos = [makePiQuotaTodo(1, initialProbeAt + 1_800_000, true)];
  await page.reload();
  await expect(page.getByTestId('home-c')).toBeVisible();
  await page.waitForTimeout(300);
  await expect(banner).toHaveCount(0);

  state.todos = [
    ...state.todos,
    {
      ...makePiQuotaTodo(99, initialProbeAt + 1_800_000, true),
      id: 'todo-claude-99',
      latestBuildId: 'sess-claude-99',
      oarSessionId: 'sess-claude-99',
      quotaWait: {
        kind: 'quota',
        providerId: 'claude-code',
        label: 'Claude',
        modelId: 'claude-sonnet',
        retryAfterMs: 3_600_000,
        probeAt: initialProbeAt + 1_800_000,
        userResumeAt: initialProbeAt + 1_800_000,
      },
      execution: {
        runtime: 'claude',
        provider: 'claude-code',
        modelId: 'claude-sonnet',
        machineId: 'm-ready',
      },
    },
  ];
  await page.reload();
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('Claude 额度用完');
  await expect(banner).not.toContainText('pi 额度用完');
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('narrow quota notice fits without horizontal overflow and Escape closes picker without dismissing banner', async ({
    page,
  }) => {
    const probeAt = Date.now() + 2 * 3_600_000;
    await setupLiveQuotaMock(page, {
      todos: [1, 2, 3, 4].map((index) => makePiQuotaTodo(index, probeAt)),
    });
    await page.goto('/app');

    const banner = page.locator('[data-quota-banner]');
    await expect(banner).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);

    await page.getByTestId('quota-notice-switch-model').click();
    const picker = page.getByTestId('quota-notice-switch-model-picker');
    await expect(picker).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(picker).toHaveCount(0);
    await expect(banner).toBeVisible();
  });
});
