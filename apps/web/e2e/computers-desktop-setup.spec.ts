import { expect, type Page, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock.js';

// The 电脑 tab fixes a runner's desktop where it is (ian 12-11): every runner gets desktop control, a Mac missing a
// grant opens the matching System Settings pane on that Mac, and a Linux runner with no desktop gets one from one click.
// The runner reports its state in `capabilities.desktop` (BACKEND-LEAD s112/s113); these mocks play the server.

type Desktop = Record<string, unknown>;

const runner = (id: string, name: string, osPlatform: string, desktop: Desktop) => ({
  id,
  kind: 'remote',
  name,
  online: true,
  capabilities: { mcpServers: [], skills: [], osPlatform, desktop },
});

// The Coordinator's agent browser on one runner. `inUse` is the agent using it right now; a browser that closed (it
// idles out after an hour) is `stopped`.
const agentBrowser = (machineId: string, name: string, inUse: boolean, state = 'running') => ({
  id: 'comp-b',
  kind: 'browser',
  scopeKey: 'chief:u1',
  state,
  controlHolder: 'none',
  handoffReason: null,
  machine: { id: machineId, name, online: true },
  activity: inUse ? { inUse: true, title: null, todoId: null, threadId: null, at: 0 } : null,
});

const panel = (page: Page) => page.getByRole('complementary', { name: '执行机' });
const screen = (page: Page) => panel(page).getByTestId('computer-screen');
const setup = (page: Page) => screen(page).getByTestId('computer-desktop-setup');

// The server tells the page that a runner changed, as it does when a runner reports new capabilities.
async function pushRunnerChange(page: Page, machineId: string) {
  await page.evaluate((id) => {
    for (const es of window.__es) es.emit({ type: 'machine_presence', machineId: id, online: true });
  }, machineId);
}

// A Mac's grants (12-12): the card names the app to allow, gives each grant its own row and state, and never shows a
// grant it cannot read as missing. Its one primary action follows the runner's `nextStep`.
const CUA = {
  appName: 'CuaDriver',
  bundleId: 'com.trycua.driver',
  path: '/Applications/CuaDriver.app',
  version: '0.73.7',
};
const macSetup = (permissions: Desktop, nextStep: string, extra: Desktop = {}) => ({
  ready: false,
  reason: 'needs-permission',
  permissions,
  grantTarget: CUA,
  nextStep,
  ...extra,
});
const grant = (page: Page, id: 'accessibility' | 'screenRecording') =>
  setup(page).getByTestId(`mac-permission-${id}`);

test('a Mac names the app to allow, opens each missing grant’s own pane, and each row turns 已允许 by itself', async ({
  page,
}) => {
  const state = {
    threads: [THREAD],
    messages: [],
    machines: [
      runner('m-mini', 'Ians-Mac-mini', 'darwin', macSetup({ accessibility: 'denied', screenRecording: 'denied' }, 'grant-accessibility')),
    ],
  };
  const opened: unknown[] = [];
  await mockLive(page, state, (path, route, json) => {
    if (path === '/api/machines/m-mini/desktop/permission-settings') {
      opened.push(route.request().postDataJSON());
      return json({ ok: true }, 202);
    }
    return undefined;
  });
  await page.goto('/app?pane=machines');
  await expect(screen(page)).toHaveAttribute('data-state', 'needs-permission');
  await expect(setup(page).locator('h2')).toHaveText('在 系统设置 › 隐私与安全性 里允许 Cairn 桌面助手');
  await expect(setup(page)).not.toContainText(/Cua\s*Driver/i);
  await expect(grant(page, 'accessibility')).toContainText('辅助功能');
  await expect(grant(page, 'accessibility')).toContainText('未允许');
  await expect(grant(page, 'screenRecording')).toContainText('屏幕录制');
  await expect(grant(page, 'screenRecording')).toContainText('未允许');
  await expect(setup(page)).not.toContainText('无法读取');
  // The runner's next step is the one primary action; the other missing grant still opens its own pane.
  const openAccessibility = setup(page).getByTestId('mac-permission-open-accessibility');
  const openScreen = setup(page).getByTestId('mac-permission-open-screenRecording');
  await expect(openAccessibility).toHaveAttribute('data-variant', 'primary');
  await expect(openScreen).toHaveAttribute('data-variant', 'secondary');
  await expect(setup(page).locator('[data-variant="primary"]')).toHaveCount(1);

  await openScreen.click();
  await expect.poll(() => opened).toEqual([{ permission: 'screenRecording' }]);
  await expect(page.getByText('已在 Ians-Mac-mini 上打开系统设置')).toBeVisible();
  await openAccessibility.click();
  await expect.poll(() => opened).toEqual([{ permission: 'screenRecording' }, { permission: 'accessibility' }]);

  // Accessibility arrives: its row turns 已允许 with no button, and screen recording becomes the next step.
  state.machines = [
    runner('m-mini', 'Ians-Mac-mini', 'darwin', macSetup({ accessibility: 'granted', screenRecording: 'denied' }, 'grant-screen-recording')),
  ];
  await pushRunnerChange(page, 'm-mini');
  await expect(grant(page, 'accessibility')).toContainText('已允许');
  await expect(grant(page, 'accessibility').getByRole('button', { name: '打开系统设置' })).toHaveCount(0);
  await expect(grant(page, 'screenRecording')).toContainText('未允许');
  await expect(openScreen).toHaveAttribute('data-variant', 'primary');

  // Both granted: the runner reports its desktop ready and the card is gone.
  state.machines = [
    runner('m-mini', 'Ians-Mac-mini', 'darwin', {
      ready: true,
      permissions: { accessibility: 'granted', screenRecording: 'granted' },
      grantTarget: CUA,
      nextStep: null,
    }),
  ];
  await pushRunnerChange(page, 'm-mini');
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await expect(setup(page)).toHaveCount(0);
});

test('a Mac whose grants cannot be read says 无法读取, never 未允许, and offers the runner’s next step', async ({
  page,
}) => {
  const unknown = { accessibility: 'unknown', screenRecording: 'unknown' };
  const command = 'curl -fsSL https://cairn.example/cua-driver-install.sh | sh';
  const state = {
    threads: [THREAD],
    messages: [],
    machines: [runner('m-mini', 'Ians-Mac-mini', 'darwin', macSetup(unknown, 'start-driver'))],
  };
  const installs: string[] = [];
  const opened: unknown[] = [];
  await mockLive(page, state, (path, route, json) => {
    if (path === '/api/machines/m-mini/desktop/permission-settings') opened.push(route.request().postDataJSON());
    if (path === '/api/machines/m-mini/desktop/install') {
      installs.push(route.request().method());
      state.machines = [runner('m-mini', 'Ians-Mac-mini', 'darwin', { ready: false, reason: 'installing' })];
      return json({ ok: true }, 202);
    }
    return undefined;
  });
  await page.goto('/app?pane=machines');
  await expect(screen(page)).toHaveAttribute('data-state', 'needs-permission');
  await expect(setup(page).locator('h2')).toHaveText('正在连接 Cairn 桌面助手');
  await expect(setup(page)).not.toContainText(/Cua\s*Driver/i);
  await expect(grant(page, 'accessibility')).toContainText('无法读取');
  await expect(grant(page, 'screenRecording')).toContainText('无法读取');
  await expect(setup(page)).not.toContainText('未允许');
  await expect(setup(page).getByRole('button', { name: '打开系统设置' })).toHaveCount(0);
  await expect(setup(page).getByTestId('desktop-next-step')).toHaveText('正在 Ians-Mac-mini 上启动 Cairn 桌面助手');

  // upgrade, where the runner cannot install on its own: the command and where to run it.
  state.machines = [
    runner('m-mini', 'Ians-Mac-mini', 'darwin', macSetup(unknown, 'upgrade', {
      grantTarget: { ...CUA, version: '0.38.0' },
      install: { auto: false, command },
    })),
  ];
  await pushRunnerChange(page, 'm-mini');
  await expect(setup(page).getByTestId('desktop-next-step')).toHaveText('Cairn 桌面助手 0.38.0 需要升级，在 Ians-Mac-mini 的终端里运行这条命令');
  await expect(setup(page).getByTestId('desktop-install-command').locator('code')).toHaveText(`$ ${command}`);
  await expect(setup(page).getByTestId('desktop-upgrade')).toHaveCount(0);
  await expect(grant(page, 'accessibility')).toContainText('无法读取');

  state.machines = [
    runner('m-mini', 'Ians-Mac-mini', 'darwin', macSetup(unknown, 'upgrade', {
      grantTarget: { ...CUA, version: '0.38.0' },
      install: { auto: true, command },
    })),
  ];
  await pushRunnerChange(page, 'm-mini');
  await expect(setup(page).getByTestId('desktop-next-step')).toHaveText('Cairn 桌面助手 0.38.0 需要升级');
  const upgrade = setup(page).getByTestId('desktop-upgrade');
  await expect(upgrade).toHaveText('升级 Cairn 桌面助手');
  await expect(upgrade).toHaveAttribute('data-variant', 'primary');
  await expect(setup(page).getByTestId('desktop-install-command')).toHaveCount(0);
  await upgrade.click();
  await expect.poll(() => installs).toEqual(['POST']);
  await expect(screen(page)).toHaveAttribute('data-state', 'installing');
  expect(opened).toEqual([]);
});

// s142: the driver must run before it can read the grants, and one press opens it on that Mac in the background
// (`POST /desktop/start-driver`, 202). The press stays pending until the runner reports a new next step, or for the
// few seconds the runner takes to report; a refusal (409) says why on the same row.
test('start-driver: 重新检查 starts the desktop helper on that Mac, waits for the runner’s report, and says why when it cannot', async ({
  page,
}) => {
  const unknown = { accessibility: 'unknown', screenRecording: 'unknown' };
  const state = {
    threads: [THREAD],
    messages: [],
    machines: [runner('m-mini', 'Ians-Mac-mini', 'darwin', macSetup(unknown, 'start-driver'))],
  };
  const starts: string[] = [];
  let answer: { status: number; body: unknown } = { status: 202, body: { ok: true } };
  await mockLive(page, state, (path, route, json) => {
    if (path === '/api/machines/m-mini/desktop/start-driver') {
      starts.push(route.request().method());
      return json(answer.body, answer.status);
    }
    return undefined;
  });
  await page.clock.install();
  await page.goto('/app?pane=machines');
  const next = setup(page).getByTestId('desktop-next-step');
  const start = setup(page).getByTestId('desktop-start-driver');
  await expect(next).toHaveText('正在 Ians-Mac-mini 上启动 Cairn 桌面助手');
  await expect(start).toHaveText('重新检查');
  await expect(start).toHaveAttribute('data-variant', 'primary');
  await expect(setup(page).locator('[data-variant="primary"]')).toHaveCount(1);

  // 202: the press stays pending past the answer, until the runner reports what comes next.
  await start.click();
  await expect.poll(() => starts).toEqual(['POST']);
  await expect(start).toBeDisabled();
  await page.clock.runFor(3000);
  await expect(start).toBeDisabled();
  state.machines = [
    runner('m-mini', 'Ians-Mac-mini', 'darwin', macSetup({ accessibility: 'denied', screenRecording: 'granted' }, 'grant-accessibility')),
  ];
  await pushRunnerChange(page, 'm-mini');
  await expect(start).toHaveCount(0);
  await expect(setup(page).getByTestId('mac-permission-open-accessibility')).toHaveAttribute('data-variant', 'primary');

  // The driver quits later: the press is offered again, not left pending from before.
  state.machines = [runner('m-mini', 'Ians-Mac-mini', 'darwin', macSetup(unknown, 'start-driver'))];
  await pushRunnerChange(page, 'm-mini');
  await expect(start).toBeEnabled();

  // A runner that never reports frees the press once the report is overdue.
  await start.click();
  await expect.poll(() => starts).toHaveLength(2);
  await expect(start).toBeDisabled();
  await page.clock.runFor(9000);
  await expect(start).toBeEnabled();
  await expect(next).toHaveText('正在 Ians-Mac-mini 上启动 Cairn 桌面助手');

  // 409: the reason replaces the row's line, in Chinese, with no toast; the press is free to try again.
  for (const [error, line] of [
    ['machine is offline', 'Ians-Mac-mini 离线'],
    ['CuaDriver is not installed on this machine', 'Ians-Mac-mini 尚未安装 Cairn 桌面助手'],
    ['start-driver is only supported on macOS', '只有 Mac 支持此桌面服务'],
    ['driver exploded', '未能在 Ians-Mac-mini 上启动 Cairn 桌面助手'],
  ] as const) {
    answer = { status: 409, body: { error } };
    await start.click();
    await expect(next).toHaveText(line);
    await expect(start).toBeEnabled();
  }
  await expect(page.getByText('启动桌面服务失败')).toHaveCount(0);
  await expect(setup(page)).not.toContainText('driver exploded');

  // The runner reports again: the stale reason goes and the row names the step.
  state.machines = [runner('m-mini', 'Ians-Mac-mini', 'darwin', macSetup(unknown, 'upgrade', { grantTarget: { ...CUA, version: '0.38.0' }, install: { auto: true } }))];
  await pushRunnerChange(page, 'm-mini');
  await expect(next).toHaveText('Cairn 桌面助手 0.38.0 需要升级');
  state.machines = [runner('m-mini', 'Ians-Mac-mini', 'darwin', macSetup(unknown, 'start-driver'))];
  await pushRunnerChange(page, 'm-mini');
  await expect(next).toHaveText('正在 Ians-Mac-mini 上启动 Cairn 桌面助手');
});

test('a Linux runner without a desktop installs one from one click, shows the install running, then its desktop', async ({
  page,
}) => {
  const state = {
    threads: [THREAD],
    messages: [],
    machines: [
      runner('m-box', 'build-box', 'linux', {
        ready: false,
        reason: 'not-installed',
        install: { auto: true },
      }),
    ],
  };
  const installs: string[] = [];
  await mockLive(page, state, (path, route, json) => {
    if (path === '/api/machines/m-box/desktop/install') {
      installs.push(route.request().method());
      state.machines = [
        runner('m-box', 'build-box', 'linux', { ready: false, reason: 'installing' }),
      ];
      return json({ ok: true }, 202);
    }
    return undefined;
  });
  await page.goto('/app?pane=machines');
  await expect(screen(page)).toHaveAttribute('data-state', 'not-installed');
  await expect(setup(page).locator('h2')).toHaveText('桌面尚未安装');
  await expect(setup(page).getByRole('button')).toHaveCount(1);
  const install = setup(page).getByTestId('desktop-install');
  await expect(install).toHaveText('安装桌面');
  await expect(install).toHaveAttribute('data-variant', 'primary');
  await expect(setup(page).getByTestId('desktop-install-command')).toHaveCount(0);

  await install.click();
  await expect.poll(() => installs).toEqual(['POST']);
  await expect(screen(page)).toHaveAttribute('data-state', 'installing');
  await expect(screen(page)).toContainText('正在安装桌面');

  state.machines = [runner('m-box', 'build-box', 'linux', { ready: true })];
  await pushRunnerChange(page, 'm-box');
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
});

test('a failed install says so in one plain line, keeps what the runner said behind 详情, and retries from the same frame', async ({
  page,
}) => {
  const reason = 'Only Debian and Ubuntu are supported; this runner runs Fedora 41.';
  const state = {
    threads: [THREAD],
    messages: [],
    machines: [
      runner('m-fed', 'fedora-box', 'linux', {
        ready: false,
        reason: 'install-failed',
        detail: reason,
        install: { auto: true },
      }),
    ],
  };
  const installs: string[] = [];
  await mockLive(page, state, (path, route, json) => {
    if (path === '/api/machines/m-fed/desktop/install') {
      installs.push(route.request().method());
      state.machines = [
        runner('m-fed', 'fedora-box', 'linux', { ready: false, reason: 'installing' }),
      ];
      return json({ ok: true }, 202);
    }
    return undefined;
  });
  await page.goto('/app?pane=machines');
  await expect(screen(page)).toHaveAttribute('data-state', 'install-failed');
  await expect(setup(page).locator('h2, p')).toHaveText(['桌面未能安装']);
  await expect(setup(page)).not.toContainText(reason);
  await setup(page).getByRole('button', { name: '详情' }).click();
  await expect(setup(page).getByTestId('desktop-install-detail')).toContainText(reason);
  const retry = setup(page).getByTestId('desktop-install');
  await expect(retry).toHaveText('重试');
  await retry.click();
  await expect.poll(() => installs).toEqual(['POST']);
  await expect(screen(page)).toHaveAttribute('data-state', 'installing');
});

test('without passwordless sudo the frame gives the exact command to run on that runner, and picks the desktop up once it exists', async ({
  page,
  context,
}) => {
  const command = 'curl -fsSL https://cairn.example/desktop-install.sh | sudo sh';
  const state = {
    threads: [THREAD],
    messages: [],
    machines: [
      runner('m-tw', 'tw-dev', 'linux', {
        ready: false,
        reason: 'not-installed',
        install: { auto: false, command },
      }),
    ],
  };
  const installs: string[] = [];
  await mockLive(page, state, (path, route) => {
    if (path.endsWith('/desktop/install')) installs.push(route.request().method());
    return undefined;
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/app?pane=machines');
  await expect(screen(page)).toHaveAttribute('data-state', 'not-installed');
  await expect(setup(page).locator('h2')).toHaveText('桌面尚未安装');
  await expect(setup(page).locator('p')).toHaveText('在 tw-dev 的终端里运行这条命令');
  await expect(setup(page).getByTestId('desktop-install')).toHaveCount(0);
  await expect(setup(page).getByTestId('desktop-install-command').locator('code')).toHaveText(
    `$ ${command}`,
  );
  await setup(page).getByTestId('desktop-install-copy').click();
  await expect(setup(page).getByTestId('desktop-install-copy')).toHaveText('已复制');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(command);
  expect(installs).toEqual([]);

  state.machines = [runner('m-tw', 'tw-dev', 'linux', { ready: true })];
  await pushRunnerChange(page, 'm-tw');
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
});

test('a runner that cannot show a desktop says why in one line, with nothing to press', async ({
  page,
}) => {
  await mockLive(page, {
    threads: [THREAD],
    messages: [],
    machines: [
      runner('m-old', 'old-mac', 'darwin', { ready: false, reason: 'unsupported-platform' }),
      runner('m-hl', 'headless', 'linux', { ready: false, reason: 'no-display' }),
    ],
  });
  await page.goto('/app?pane=machines&machine=m-old');
  await expect(screen(page)).toHaveAttribute('data-state', 'unsupported-platform');
  await expect(setup(page).locator('h2, p')).toHaveText(['这台执行机的系统不支持显示桌面']);
  await expect(setup(page).getByRole('button')).toHaveCount(0);

  await panel(page).getByTestId('runner-row').filter({ hasText: 'headless' }).click();
  await expect(screen(page)).toHaveAttribute('data-state', 'no-display');
  await expect(setup(page).locator('h2, p')).toHaveText(['这台执行机没有图形界面']);
  await expect(setup(page).getByRole('button')).toHaveCount(0);
});

test('in the ready state the runner this page is on defaults to browser while remote runners default to desktop', async ({
  page,
}) => {
  await mockLive(page, {
    threads: [THREAD],
    messages: [],
    machines: [
      runner('m-mac', 'xmonsMac', 'darwin', { ready: true }),
      runner('m-mini', 'Ians-Mac-mini', 'darwin', { ready: true }),
    ],
    hereMachineId: 'm-mac',
  });
  await page.goto('/app?pane=machines');
  const rows = panel(page).getByTestId('runner-row');
  await expect(rows.filter({ hasText: 'xmonsMac' })).toHaveAttribute('aria-current', 'true');
  await expect(panel(page).getByTestId('computer-view-browser')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
  const description = screen(page).getByTestId('computer-screen-empty').locator('p');
  await expect(description).toHaveText('Coordinator 在本机打开浏览器后，会显示在这里');

  await panel(page).getByTestId('computer-view-desktop').click();
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await expect(description).toHaveText('这台执行机的桌面接通后，会显示在这里');

  await rows.filter({ hasText: 'Ians-Mac-mini' }).click();
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await expect(panel(page).getByTestId('computer-view')).toHaveCount(0);
  await expect(description).toHaveText('这台执行机的桌面接通后，会显示在这里');
});

test('a remote runner with the Coordinator’s browser open defaults to desktop and switches to browser, while pane=browser opens browser directly', async ({
  page,
}) => {
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [
        runner('m-tw', 'tw-dev', 'linux', { ready: true }),
        runner('m-mini', 'Ians-Mac-mini', 'darwin', { ready: true }),
      ],
      hereMachineId: 'm-tw',
    },
    (path, route, json) =>
      path === '/api/computers' && route.request().method() === 'GET'
        ? json({ computers: [agentBrowser('m-mini', 'Ians-Mac-mini', true)] })
        : undefined,
  );
  await page.goto('/app?pane=machines');
  const rows = panel(page).getByTestId('runner-row');
  await expect(rows.filter({ hasText: 'tw-dev' })).toHaveAttribute('aria-current', 'true');
  await expect(panel(page).getByTestId('computer-view-browser')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');

  await rows.filter({ hasText: 'Ians-Mac-mini' }).click();
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await expect(panel(page).getByTestId('computer-view-desktop')).toHaveAttribute('aria-selected', 'true');
  await expect(panel(page).getByTestId('browser-pane-frame')).toHaveCount(0);

  await panel(page).getByTestId('computer-view-browser').click();
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
  await expect(panel(page).getByTestId('computer-view-browser')).toHaveAttribute('aria-selected', 'true');
  await expect(panel(page).getByTestId('browser-pane-frame')).toBeVisible();

  await panel(page).getByTestId('computer-view-desktop').click();
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await expect(panel(page).getByTestId('browser-pane-frame')).toHaveCount(0);

  await page.goto('/app?pane=browser');
  const browserPanel = page.getByRole('complementary', { name: 'Coordinator 的浏览器' });
  await expect(
    browserPanel.getByTestId('runner-row').filter({ hasText: 'Ians-Mac-mini' }),
  ).toHaveAttribute('aria-current', 'true');
  await expect(browserPanel.getByTestId('computer-screen')).toHaveAttribute('data-state', 'browser');
});

test('this runner missing a grant while its browser is open shows the grant on 桌面 first, never behind the browser', async ({
  page,
}) => {
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [
        runner('m-mac', 'xmonsMac', 'darwin', {
          ready: false,
          reason: 'needs-permission',
          permissions: { accessibility: 'denied', screenRecording: 'granted' },
          grantTarget: CUA,
          nextStep: 'grant-accessibility',
        }),
      ],
      hereMachineId: 'm-mac',
    },
    (path, route, json) =>
      path === '/api/computers' && route.request().method() === 'GET'
        ? json({ computers: [agentBrowser('m-mac', 'xmonsMac', true)] })
        : undefined,
  );
  await page.goto('/app?pane=machines');
  await expect(panel(page).getByTestId('computer-view-desktop')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'needs-permission');
  await expect(grant(page, 'accessibility')).toContainText('未允许');

  await panel(page).getByTestId('computer-view-browser').click();
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
  await panel(page).getByTestId('computer-view-desktop').click();
  await expect(screen(page)).toHaveAttribute('data-state', 'needs-permission');
});

test('a runner whose browser sits idle opens on 桌面', async ({ page }) => {
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [runner('m-mini', 'Ians-Mac-mini', 'darwin', { ready: true })],
    },
    (path, route, json) =>
      path === '/api/computers' && route.request().method() === 'GET'
        ? json({ computers: [agentBrowser('m-mini', 'Ians-Mac-mini', false)] })
        : undefined,
  );
  await page.goto('/app?pane=machines');
  await expect(panel(page).getByTestId('computer-view-desktop')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
});

// A browser that closed has nothing to stream: its runner shows only 桌面 until the Coordinator opens the browser again.
test('a runner whose browser closed shows only its desktop, and 浏览器 comes back when the browser opens again', async ({
  page,
}) => {
  let browserState = 'stopped';
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [runner('m-mini', 'Ians-Mac-mini', 'darwin', { ready: true })],
    },
    (path, route, json) =>
      path === '/api/computers' && route.request().method() === 'GET'
        ? json({ computers: [agentBrowser('m-mini', 'Ians-Mac-mini', true, browserState)] })
        : undefined,
  );
  await page.goto('/app?pane=machines');
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await expect(panel(page).getByTestId('computer-view')).toHaveCount(0);
  await expect(panel(page).getByTestId('browser-pane-frame')).toHaveCount(0);

  browserState = 'running';
  await page.evaluate(() => {
    for (const es of window.__es) es.emit({ type: 'computer.state' });
  });
  await expect(panel(page).getByTestId('computer-view-desktop')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await panel(page).getByTestId('computer-view-browser').click();
  await expect(panel(page).getByTestId('computer-view-browser')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
});

// The runner's name row carries its controls (12-11): no band opens above the frame and the runner list never moves.
test('the runner list holds its place and no empty band opens above the frame, whichever runner is selected and whatever state it is in', async ({
  page,
}) => {
  const machineComputer = (machineId: string, name: string, state: string, handoffReason: string | null) => ({
    id: `comp-${machineId}`,
    kind: 'machine',
    scopeKey: `machine:${machineId}`,
    state,
    controlHolder: handoffReason === null ? 'none' : 'bot',
    handoffReason,
    machine: { id: machineId, name, online: true },
    activity: null,
  });
  const computers = {
    list: [
      machineComputer('m-login', 'studio-linux', 'running', 'login'),
      machineComputer('m-box', 'build-box', 'starting', null),
      agentBrowser('m-web', 'web-box', true),
    ],
  };
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [
        runner('m-ready', 'studioMac', 'darwin', { ready: true }),
        runner('m-perm', 'Ians-Mac-mini', 'darwin', {
          ready: false,
          reason: 'needs-permission',
          permissions: { accessibility: false, screenRecording: false },
        }),
        { ...runner('m-off', 'omarchy', 'linux', { ready: true }), online: false, lastSeenAt: Date.now() - 3_600_000 },
        runner('m-login', 'studio-linux', 'linux', { ready: true }),
        runner('m-box', 'build-box', 'linux', { ready: true }),
        runner('m-web', 'web-box', 'linux', { ready: true }),
      ],
      hereMachineId: 'm-ready',
    },
    (path, route, json) =>
      path === '/api/computers' && route.request().method() === 'GET'
        ? json({ computers: computers.list })
        : undefined,
  );
  await page.goto('/app?pane=machines');
  const list = panel(page).getByTestId('runner-switcher');
  const rows = panel(page).getByTestId('runner-row');
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
  const top = async () => (await list.boundingBox())?.y;
  const band = () =>
    screen(page).evaluate((figure) => {
      const caption = figure.querySelector('figcaption')?.getBoundingClientRect();
      const frame = figure
        .querySelector('[data-testid="computer-screen-frame"], [data-testid="browser-pane-frame"]')
        ?.getBoundingClientRect();
      return caption === undefined || frame === undefined ? null : Math.round(frame.top - caption.bottom);
    });
  const first = await top();
  expect(first).toBeDefined();
  expect(await band(), 'an empty band sits above the first frame').toBe(4);

  for (const [name, state] of [
    ['Ians-Mac-mini', 'needs-permission'],
    ['omarchy', 'offline'],
    ['studio-linux', 'not-streamed'],
    ['web-box', 'not-streamed'],
    ['build-box', 'connecting'],
    ['studioMac', 'browser'],
  ] as const) {
    await rows.filter({ hasText: name }).click();
    await expect(screen(page)).toHaveAttribute('data-state', state);
    expect(await top(), `the list moved when ${name} showed ${state}`).toBe(first);
    expect(await band(), `an empty band sits above the frame when ${name} showed ${state}`).toBe(4);
  }

  await rows.filter({ hasText: 'web-box' }).click();
  await panel(page).getByTestId('computer-view-browser').click();
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
  expect(await top(), 'the list moved when web-box switched to browser').toBe(first);
  expect(await band(), 'an empty band sits above the frame when web-box switched to browser').toBe(4);

  // build-box finishes connecting while it is selected.
  await rows.filter({ hasText: 'build-box' }).click();
  await expect(screen(page)).toHaveAttribute('data-state', 'connecting');
  computers.list = computers.list.map((computer) =>
    computer.id === 'comp-m-box' ? { ...computer, state: 'running' } : computer,
  );
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed', { timeout: 10_000 });
  expect(await top(), 'the list moved when build-box came online').toBe(first);
  expect(await band(), 'an empty band sits above the frame when build-box came online').toBe(4);
});

// C1: one fact, one wording. A runner whose screen is still connecting says 正在连接 everywhere it says it.
test('a connecting runner says 正在连接 in its status and in its frame, never 正在启动', async ({ page }) => {
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [runner('m-box', 'build-box', 'linux', { ready: true })],
    },
    (path, route, json) =>
      path === '/api/computers' && route.request().method() === 'GET'
        ? json({
            computers: [
              {
                id: 'comp-m-box',
                kind: 'machine',
                scopeKey: 'machine:m-box',
                state: 'starting',
                controlHolder: 'none',
                handoffReason: null,
                machine: { id: 'm-box', name: 'build-box', online: true },
                activity: null,
              },
            ],
          })
        : undefined,
  );
  await page.goto('/app?pane=machines');
  await expect(screen(page)).toHaveAttribute('data-state', 'connecting');
  await expect(panel(page).getByTestId('machine-line')).toHaveText('正在连接');
  await expect(panel(page).getByTestId('computer-screen-frame')).toContainText('正在连接');
  await expect(panel(page)).not.toContainText('正在启动');
});

// At 390 the name row keeps the switch and the … menu whole; the status line gives way first and never shows cut.
test('at 390 the name row keeps the switch and the menu whole and lets the status go first', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [runner('m-mini', 'Ians-Mac-mini-in-the-studio', 'darwin', { ready: true })],
    },
    (path, route, json) =>
      path === '/api/computers' && route.request().method() === 'GET'
        ? json({ computers: [agentBrowser('m-mini', 'Ians-Mac-mini-in-the-studio', true)] })
        : undefined,
  );
  await page.goto('/app?pane=machines');
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await panel(page).getByTestId('computer-view-browser').click();
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
  const row = await panel(page).getByTestId('computer-name-row').boundingBox();
  const slot = await panel(page).getByTestId('computer-status').boundingBox();
  const status = await panel(page).getByTestId('browser-pane-status').boundingBox();
  for (const testId of ['computer-view', 'machine-menu']) {
    const box = await panel(page).getByTestId(testId).boundingBox();
    expect(box !== null && row !== null && box.x >= row.x && box.x + box.width <= row.x + row.width + 0.5, testId).toBe(true);
  }
  // The status is either whole inside its slot or wrapped out of it, never cut.
  expect(slot).not.toBeNull();
  expect(status).not.toBeNull();
  const whole = status!.y < slot!.y + slot!.height && status!.width <= slot!.width + 0.5;
  const out = status!.y >= slot!.y + slot!.height;
  expect(whole || out).toBe(true);
});

test('local runner defaults to browser without auto-connecting desktop, remote runner defaults to desktop, manual picks persist per runner, and browser deep link opens browser', async ({
  page,
}) => {
  const screenOpens: string[] = [];
  const desktop = (machineId: string, name: string) => ({
    id: `comp-desk-${machineId}`,
    kind: 'desktop',
    scopeKey: `desktop:${machineId}`,
    state: 'running',
    controlHolder: 'none',
    handoffReason: null,
    machine: { id: machineId, name, online: true },
    activity: null,
  });
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [
        runner('m-here', 'xmonsMac', 'darwin', { ready: true }),
        runner('m-remote', 'Ians-Mac-mini', 'darwin', { ready: true }),
      ],
      hereMachineId: 'm-here',
    },
    (path, route, json) => {
      if (path === '/api/computers' && route.request().method() === 'GET') {
        return json({
          computers: [
            desktop('m-here', 'xmonsMac'),
            desktop('m-remote', 'Ians-Mac-mini'),
            {
              ...agentBrowser('m-remote', 'Ians-Mac-mini', true),
              controlHolder: 'bot',
            },
          ],
        });
      }
      if (path.endsWith('/screen') && route.request().method() === 'POST') {
        screenOpens.push(path);
        return json({
          path: '/ws/mock-screen',
          wsProtocols: ['binary'],
          kind: 'view',
          expiresAt: Date.now() + 60_000,
          generation: 1,
        });
      }
      return undefined;
    },
  );

  await page.goto('/app?pane=machines');
  const rows = panel(page).getByTestId('runner-row');
  await expect(rows.filter({ hasText: 'xmonsMac' })).toHaveAttribute('aria-current', 'true');
  await expect(panel(page).getByTestId('computer-view-browser')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
  expect(screenOpens.some((p) => p.includes('comp-desk-m-here'))).toBe(false);

  await panel(page).getByTestId('computer-view-desktop').click();
  await expect(panel(page).getByTestId('computer-view-desktop')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).not.toHaveAttribute('data-state', 'browser');

  await rows.filter({ hasText: 'Ians-Mac-mini' }).click();
  await expect(panel(page).getByTestId('computer-view-desktop')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).not.toHaveAttribute('data-state', 'browser');

  await panel(page).getByTestId('computer-view-browser').click();
  await expect(panel(page).getByTestId('computer-view-browser')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
  await expect(panel(page).getByTestId('browser-pane-frame')).toBeVisible();

  await rows.filter({ hasText: 'xmonsMac' }).click();
  await expect(panel(page).getByTestId('computer-view-desktop')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).not.toHaveAttribute('data-state', 'browser');

  await panel(page).getByTestId('computer-view-browser').click();
  await expect(panel(page).getByTestId('computer-view-browser')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');

  await rows.filter({ hasText: 'Ians-Mac-mini' }).click();
  await expect(panel(page).getByTestId('computer-view-browser')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');

  await panel(page).getByTestId('computer-view-desktop').click();
  await expect(panel(page).getByTestId('computer-view-desktop')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).not.toHaveAttribute('data-state', 'browser');

  await page.goto('/app?pane=browser');
  const browserPanel = page.getByRole('complementary', { name: 'Coordinator 的浏览器' });
  await expect(
    browserPanel.getByTestId('runner-row').filter({ hasText: 'Ians-Mac-mini' }),
  ).toHaveAttribute('aria-current', 'true');
  await expect(browserPanel.getByTestId('computer-view-browser')).toHaveAttribute('aria-selected', 'true');
  await expect(browserPanel.getByTestId('computer-screen')).toHaveAttribute('data-state', 'browser');
  await expect(browserPanel.getByTestId('browser-pane-frame')).toBeVisible();

  await browserPanel.getByTestId('computer-view-desktop').click();
  await expect(browserPanel.getByTestId('computer-view-desktop')).toHaveAttribute('aria-selected', 'true');
  await expect(browserPanel.getByTestId('computer-screen')).not.toHaveAttribute('data-state', 'browser');

  await browserPanel.getByTestId('runner-row').filter({ hasText: 'xmonsMac' }).click();
  await expect(page).toHaveURL(/pane=machines/);
  await expect(panel(page).getByTestId('computer-view-browser')).toHaveAttribute('aria-selected', 'true');

  await panel(page).getByTestId('computer-view-desktop').click();
  await expect(panel(page).getByTestId('computer-view-desktop')).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('drawer-tab-tasks').click();
  await page.getByTestId('drawer-tab-computer').click();
  await expect(panel(page).getByTestId('computer-view-desktop')).toHaveAttribute('aria-selected', 'true');
});

test('local runner with an idle agent browser defaults to browser and switches to desktop and back', async ({
  page,
}) => {
  const screenOpens: string[] = [];
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [runner('m-here', 'xmonsMac', 'darwin', { ready: true })],
      hereMachineId: 'm-here',
    },
    (path, route, json) => {
      if (path === '/api/computers' && route.request().method() === 'GET') {
        return json({
          computers: [
            {
              id: 'comp-desk-m-here',
              kind: 'desktop',
              scopeKey: 'desktop:m-here',
              state: 'running',
              controlHolder: 'none',
              handoffReason: null,
              machine: { id: 'm-here', name: 'xmonsMac', online: true },
              activity: null,
            },
            agentBrowser('m-here', 'xmonsMac', false),
          ],
        });
      }
      if (path.endsWith('/screen') && route.request().method() === 'POST') {
        screenOpens.push(path);
        return json({
          path: '/ws/mock-screen',
          wsProtocols: ['binary'],
          kind: 'view',
          expiresAt: Date.now() + 60_000,
          generation: 1,
        });
      }
      return undefined;
    },
  );

  await page.goto('/app?pane=machines');
  await expect(panel(page).getByTestId('computer-view-browser')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
  await expect(panel(page).getByTestId('browser-pane-frame')).toBeVisible();
  expect(screenOpens.some((p) => p.includes('comp-desk-m-here'))).toBe(false);

  await panel(page).getByTestId('computer-view-desktop').click();
  await expect(panel(page).getByTestId('computer-view-desktop')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).not.toHaveAttribute('data-state', 'browser');
  await expect.poll(() => screenOpens.some((p) => p.includes('comp-desk-m-here'))).toBe(true);

  await panel(page).getByTestId('computer-view-browser').click();
  await expect(panel(page).getByTestId('computer-view-browser')).toHaveAttribute('aria-selected', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
});

test('switching runners clears stale canvas frames and surfaces macOS screen-sharing-off guidance', async ({
  page,
}) => {
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [
        runner('m-mini', 'Ians-Mac-mini.local', 'darwin', { ready: true }),
        runner('m-mac', 'xmonsMac-3574.local', 'darwin', {
          ready: false,
          reason: 'screen-sharing-off',
          detail: 'macOS Screen Sharing (127.0.0.1:5900) unavailable: connect ECONNREFUSED',
        }),
      ],
      hereMachineId: 'm-other',
    },
    (path, route, json) => {
      if (path === '/api/computers' && route.request().method() === 'GET') {
        return json({
          computers: [
            {
              id: 'comp-desk-mini',
              kind: 'desktop',
              scopeKey: 'desktop:m-mini',
              state: 'running',
              controlHolder: 'none',
              handoffReason: null,
              machine: { id: 'm-mini', name: 'Ians-Mac-mini.local', online: true },
              activity: null,
            },
          ],
        });
      }
      if (path.endsWith('/screen') && route.request().method() === 'POST') {
        return json({
          path: '/ws/mock-screen-mini',
          wsProtocols: ['binary'],
          kind: 'view',
          expiresAt: Date.now() + 60_000,
          generation: 1,
        });
      }
      return undefined;
    },
  );

  await page.goto('/app?pane=machines&machine=m-mini');
  await expect(panel(page).getByTestId('desktop-live')).toBeVisible();
  await page.evaluate(() => {
    const host = document.querySelector('[data-testid="desktop-live-screen"]');
    if (host) {
      const staleCanvas = document.createElement('canvas');
      staleCanvas.width = 640;
      staleCanvas.height = 400;
      staleCanvas.dataset.staleProbe = 'mini-frame';
      host.appendChild(staleCanvas);
    }
  });
  await expect(page.locator('[data-stale-probe="mini-frame"]')).toHaveCount(1);

  await panel(page).getByTestId('runner-row').filter({ hasText: 'xmonsMac-3574.local' }).click();
  await expect(screen(page)).toHaveAttribute('data-state', 'screen-sharing-off');
  await expect(panel(page).getByTestId('desktop-live')).toHaveCount(0);
  await expect(page.locator('[data-stale-probe="mini-frame"]')).toBeHidden();
  await expect(page.locator('[data-testid="desktop-live-last-frame"]')).toHaveCount(0);
  await expect(setup(page).locator('h2')).toHaveText('需要开启屏幕共享');
  await setup(page).getByRole('button', { name: '详情' }).click();
  await expect(setup(page).getByTestId('desktop-install-detail')).toContainText('ECONNREFUSED');
});

test('opening the pane asks for no screen of a desktop its runner does not report ready', async ({ page }) => {
  const screenOpens: string[] = [];
  const desktop = (machineId: string, name: string) => ({
    id: `comp-desk-${machineId}`,
    kind: 'desktop',
    scopeKey: `desktop:${machineId}`,
    state: 'running',
    controlHolder: 'none',
    handoffReason: null,
    machine: { id: machineId, name, online: true },
    activity: null,
  });
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [
        runner('m-setup', 'setup-mac', 'darwin', macSetup({ accessibility: 'granted', screenRecording: 'denied' }, 'grant-screen-recording')),
        runner('m-ready', 'ready-linux', 'linux', { ready: true }),
      ],
    },
    (path, route, json) => {
      if (path === '/api/computers' && route.request().method() === 'GET') {
        return json({ computers: [desktop('m-setup', 'setup-mac'), desktop('m-ready', 'ready-linux')] });
      }
      if (path.endsWith('/screen') && route.request().method() === 'POST') {
        screenOpens.push(path);
        return path.includes('comp-desk-m-setup')
          ? json({ error: 'the desktop is unavailable (needs-permission)' }, 409)
          : json({
              path: '/ws/mock-screen',
              wsProtocols: ['binary'],
              kind: 'view',
              expiresAt: Date.now() + 60_000,
              generation: 1,
            });
      }
      return undefined;
    },
  );
  await page.goto('/app?pane=machines');
  const rows = panel(page).getByTestId('runner-row');
  await rows.filter({ hasText: 'setup-mac' }).click();
  await expect(setup(page)).toBeVisible();
  await expect.poll(() => screenOpens.some((p) => p.includes('comp-desk-m-ready'))).toBe(true);
  expect(screenOpens.filter((p) => p.includes('comp-desk-m-setup'))).toEqual([]);
});
