import { expect, type Page, test } from '@playwright/test';
import type {
  RunnerBootstrapJob,
  TailnetDiscovery,
  TailnetPeer,
  TailscaleAccess,
} from '@cairn/shared';

const ROUTE = '/app/resources/machines';
const TEAM = 'team-1';
const CHECK_URL = 'https://login.tailscale.com/f/ssh?node=linux-box.test';

type Mode = 'installing' | 'check' | 'failed' | 'install-failed' | 'auth-refused' | 'online';

interface StubState {
  peers: TailnetPeer[];
  jobs: RunnerBootstrapJob[];
  machines: Array<Record<string, unknown>>;
  starts: number;
  retries: number;
  mode: Mode;
  discoveryFails: boolean;
  discoveryState: TailnetDiscovery['state'];
  accessState: TailscaleAccess['state'];
  delayMs: number;
}

function peer(overrides: Partial<TailnetPeer> = {}): TailnetPeer {
  return {
    id: 'linux-node',
    name: 'linux-box',
    os: 'linux',
    online: true,
    lastSeen: Date.now(),
    sshHostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest'],
    readiness: 'ready',
    reason: 'ready',
    enrolledMachineId: null,
    ...overrides,
  };
}

function machine(id: string, name: string): Record<string, unknown> {
  return {
    id,
    name,
    teamId: TEAM,
    online: true,
    lastSeenAt: Date.now(),
    latestCliVersion: '0.1.2',
    kind: 'remote',
    enabledRuntimes: [],
  };
}

function job(state: StubState): RunnerBootstrapJob {
  const base: RunnerBootstrapJob = {
    id: 'job-1',
    peerId: 'linux-node',
    peerName: 'linux-box',
    os: 'linux',
    status: 'installing',
    step: 'installing',
    errorKind: null,
    message: null,
    consentUrl: null,
    installPath: null,
    version: null,
    service: null,
    machineId: null,
    enrollmentId: null,
    loginUser: 'owner',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  if (state.mode === 'installing') {
    return {
      ...base,
      status: 'enrolling',
      step: 'enrolling',
      installPath: '~/.cairn/versions/0.1.2',
      version: '0.1.2',
      machineId: 'machine-new',
    };
  }
  if (state.mode === 'check') {
    return {
      ...base,
      status: 'enrolling',
      step: 'enrolling',
      errorKind: 'check-mode',
      consentUrl: CHECK_URL,
      installPath: '~/.cairn/versions/0.1.2',
      version: '0.1.2',
      machineId: 'machine-new',
    };
  }
  if (state.mode === 'install-failed') {
    return {
      ...base,
      status: 'failed',
      step: 'installing',
      errorKind: 'host-key-unknown',
      message: 'The SSH host key is not trusted. Verify it on the server before retrying.',
    };
  }
  if (state.mode === 'auth-refused') {
    return {
      ...base,
      status: 'failed',
      step: 'installing',
      errorKind: 'auth-refused',
      message: 'Tailscale did not allow this login user.',
    };
  }
  if (state.mode === 'failed') {
    return {
      ...base,
      status: 'failed',
      step: 'enrolling',
      errorKind: 'remote-command',
      message: '注册执行机时失败，已安装的部分会保留。重试会从这一步继续。',
      installPath: '~/.cairn/versions/0.1.2',
      version: '0.1.2',
      machineId: 'machine-new',
    };
  }
  return {
    ...base,
    status: 'online',
    step: 'starting',
    installPath: '~/.cairn/versions/0.1.2',
    version: '0.1.2',
    service: 'systemd',
    machineId: 'machine-new',
  };
}

function finish(state: StubState): void {
  state.mode = 'online';
  state.jobs = [job(state)];
  if (!state.machines.some((row) => row.id === 'machine-new')) {
    state.machines.push(machine('machine-new', 'linux-box'));
  }
}

async function stubStack(page: Page, options: Partial<StubState> = {}): Promise<StubState> {
  const state: StubState = {
    peers: [
      peer(),
      peer({
        id: 'linux-no-ssh',
        name: 'linux-studio',
        os: 'linux',
        sshHostKeys: [],
        readiness: 'needs-ssh',
        reason: 'linux-no-ssh',
      }),
      peer({
        id: 'studio-mac',
        name: 'studio-mac',
        os: 'darwin',
        sshHostKeys: [],
        readiness: 'needs-ssh',
        reason: 'macos-no-ssh',
      }),
      peer({
        id: 'offline-mac',
        name: 'offline-mac',
        os: 'darwin',
        online: false,
        lastSeen: Date.now() - 172_800_000,
        readiness: 'offline',
        reason: 'offline',
      }),
      peer({
        id: 'work-pc',
        name: 'work-pc',
        os: 'windows',
        readiness: 'unsupported',
        reason: 'windows',
      }),
    ],
    jobs: [],
    machines: [machine('machine-local', 'server')],
    starts: 0,
    retries: 0,
    mode: 'installing',
    discoveryFails: false,
    discoveryState: 'ready',
    accessState: 'ready',
    delayMs: 0,
    ...options,
  };
  await page.route('{http,https}://*/api/**', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } });
  });
  await page.route('{http,https}://*/api/instance', (route) =>
    route.fulfill({
      json: { instance: { id: TEAM, name: 'Studio', createdAt: 0, plan: 'free', avatarStyle: null }, singleUser: true },
    }),
  );
  await page.route('{http,https}://*/api/user/me', (route) =>
    route.fulfill({ json: { id: 'user-1', displayName: '我', avatarUrl: null, locale: 'zh' } }),
  );
  await page.route(`{http,https}://*/api/teams/${TEAM}/machines`, (route) =>
    route.fulfill({ json: state.machines }),
  );
  await page.route('{http,https}://*/api/remote/tailscale', (route) =>
    route.fulfill({
      json: {
        state: state.accessState,
        url: state.accessState === 'ready' ? 'https://server.tail.test' : null,
        consentUrl: null,
      },
    }),
  );
  await page.route('{http,https}://*/api/remote/tailnet/peers', async (route) => {
    if (state.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    if (state.discoveryFails) return route.fulfill({ status: 500, json: { error: 'unavailable' } });
    const body: TailnetDiscovery = {
      state: state.discoveryState,
      peers: state.peers,
      jobs: state.jobs,
    };
    return route.fulfill({ json: body });
  });
  await page.route('{http,https}://*/api/remote/tailnet/jobs', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    if (state.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    const body = route.request().postDataJSON() as { peerId?: string; loginUser?: string };
    if (body.peerId !== 'linux-node') return route.fulfill({ status: 400, json: { error: 'peer' } });
    const active = state.jobs.find(
      (item) => item.peerId === 'linux-node' && ['installing', 'enrolling', 'starting'].includes(item.status),
    );
    if (active !== undefined) return route.fulfill({ status: 200, json: active });
    state.starts += 1;
    const created = job(state);
    if (body.loginUser !== undefined) created.loginUser = body.loginUser;
    state.jobs = [created];
    if (state.mode === 'online') finish(state);
    return route.fulfill({ status: 201, json: state.jobs[0] });
  });
  await page.route('{http,https}://*/api/remote/tailnet/jobs/job-1/retry', async (route) => {
    state.retries += 1;
    const body = (route.request().postDataJSON() ?? {}) as { loginUser?: string };
    finish(state);
    if (body.loginUser !== undefined) state.jobs[0] = { ...state.jobs[0]!, loginUser: body.loginUser };
    return route.fulfill({ json: state.jobs[0] });
  });
  await page.route('{http,https}://*/api/remote/tailnet/jobs/job-1/cancel', (route) =>
    route.fulfill({ json: { ...job(state), status: 'cancelled', errorKind: 'cancelled' } }),
  );
  return state;
}

async function openDialog(page: Page): Promise<ReturnType<Page['getByRole']>> {
  await page.goto(ROUTE);
  await page.waitForURL(/\/app\/settings\/machines/);
  await page.getByRole('button', { name: '添加执行机' }).click();
  const dialog = page.getByRole('dialog', { name: /执行机/ });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('no Tailscale keeps the existing manual dialog and never fetches peers', async ({ page }) => {
  await stubStack(page);
  await page.route('{http,https}://*/api/remote/tailscale', (route) =>
    route.fulfill({ json: { state: 'not-installed', url: null, consentUrl: null } }),
  );
  let peerFetches = 0;
  await page.route('{http,https}://*/api/remote/tailnet/peers', (route) => {
    peerFetches += 1;
    return route.fulfill({ json: { state: 'ready', peers: [], jobs: [] } });
  });
  const dialog = await openDialog(page);
  await expect(dialog.getByText('这台电脑尚未安装 Tailscale。', { exact: false })).toBeVisible();
  await expect(dialog.getByRole('link', { name: '下载 Tailscale →' })).toBeVisible();
  await expect(dialog.getByTestId('tailnet-peer-list')).toHaveCount(0);
  expect(peerFetches).toBe(0);
});

test('a connected tailnet lists machines even when Tailscale Serve is off', async ({ page }) => {
  await stubStack(page, { accessState: 'not-connected' });
  const dialog = await openDialog(page);
  await expect(dialog.getByTestId('tailnet-peer-list')).toBeVisible();
  await expect(dialog.getByTestId('tailnet-start')).toBeEnabled();
});

test('a disconnected tailnet keeps the manual connection state', async ({ page }) => {
  await stubStack(page, {
    accessState: 'not-connected',
    discoveryState: 'not-connected',
    peers: [],
  });
  const dialog = await openDialog(page);
  await expect(dialog.getByTestId('tailnet-peer-list')).toHaveCount(0);
  await expect(dialog.getByText('尚未登录或未连接', { exact: false })).toBeVisible();
});

test('found computers: one selectable ready row, actionable blocked rows, one start action', async ({
  page,
}) => {
  const state = await stubStack(page);
  const dialog = await openDialog(page);
  await expect(dialog.getByTestId('tailnet-peer-list')).toBeVisible();
  await expect(dialog.getByTestId('tailnet-peer-linux-node')).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByTestId('tailnet-peer-studio-mac')).toBeDisabled();
  await expect(dialog.getByTestId('tailnet-peer-offline-mac')).toBeDisabled();
  await expect(dialog.getByTestId('tailnet-peer-work-pc')).toBeDisabled();
  await expect(dialog.getByText('需要在这台电脑开启 Tailscale SSH', { exact: false })).toBeVisible();
  await expect(dialog.getByText('macOS 版 Tailscale 不能开启 Tailscale SSH', { exact: false })).toBeVisible();
  const start = dialog.getByTestId('tailnet-start');
  await expect(start).toBeEnabled();
  await start.click();
  await expect(dialog.getByTestId('tailnet-progress')).toBeVisible();
  await expect(dialog.getByText('注册为执行机', { exact: true })).toBeVisible();
  expect(state.starts).toBe(1);
});

test('installing survives close and reopen while the server job continues', async ({ page }) => {
  const state = await stubStack(page);
  let dialog = await openDialog(page);
  await dialog.getByTestId('tailnet-start').click();
  await expect(dialog.getByTestId('tailnet-progress')).toBeVisible();
  await dialog.getByRole('button', { name: '关闭，后台继续' }).click();
  finish(state);
  dialog = await openDialog(page);
  await expect(dialog.getByTestId('tailnet-online')).toBeVisible();
  await expect(dialog.getByText('linux-box 已上线', { exact: true })).toBeVisible();
  await expect(page.getByTestId('machine-list')).toContainText('linux-box');
});

test('a waiting Tailscale confirmation survives close and reopen', async ({ page }) => {
  await stubStack(page, { mode: 'check' });
  let dialog = await openDialog(page);
  await dialog.getByTestId('tailnet-start').click();
  await expect(dialog.getByTestId('tailnet-check')).toBeVisible();
  await dialog.getByRole('button', { name: '关闭，后台继续' }).click();
  dialog = await openDialog(page);
  await expect(dialog.getByTestId('tailnet-check')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '已确认，继续' })).toBeVisible();
});

test('online polling refreshes the runner list after the machine comes online', async ({ page }) => {
  const state = await stubStack(page);
  const dialog = await openDialog(page);
  await dialog.getByTestId('tailnet-start').click();
  await expect(dialog.getByTestId('tailnet-progress')).toBeVisible();
  finish(state);
  await expect(dialog.getByTestId('tailnet-online')).toBeVisible();
  await expect(page.getByTestId('machine-list')).toContainText('linux-box');
});

test('waiting for Tailscale confirmation stays in the wizard and resumes in place', async ({
  page,
}) => {
  const state = await stubStack(page, { mode: 'check' });
  const dialog = await openDialog(page);
  await dialog.getByTestId('tailnet-start').click();
  await expect(dialog.getByTestId('tailnet-check')).toBeVisible();
  await expect(dialog.getByRole('link', { name: '打开确认页' })).toHaveAttribute('href', CHECK_URL);
  await dialog.getByRole('button', { name: '已确认，继续' }).click();
  await expect(dialog.getByTestId('tailnet-online')).toBeVisible();
  expect(state.retries).toBe(1);
});

test('online confirmation answers whether the new runner can take tasks', async ({ page }) => {
  const state = await stubStack(page, { mode: 'online' });
  const dialog = await openDialog(page);
  await dialog.getByTestId('tailnet-start').click();
  await expect(dialog.getByTestId('tailnet-online')).toBeVisible();
  await expect(dialog.getByText('可以接收 Coordinator 的任务了。', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Linux', { exact: true })).toBeVisible();
  await expect(dialog.getByText('后台常驻，跟随登录启动', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '完成' }).click();
  await expect(page.getByRole('dialog', { name: /执行机/ })).toBeHidden();
  await expect(page.getByTestId('machine-list')).toContainText('linux-box');
  expect(state.starts).toBe(1);
});

test('a refused login at the install step offers the login user and retries with it', async ({
  page,
}) => {
  const state = await stubStack(page, { mode: 'auth-refused' });
  const dialog = await openDialog(page);
  await dialog.getByTestId('tailnet-start').click();
  const failed = dialog.getByTestId('tailnet-failed');
  await expect(failed).toBeVisible();
  await expect(failed.getByText('这台电脑不允许 Cairn 登录', { exact: true })).toBeVisible();
  await dialog.getByLabel('登录用户').fill('xmon');
  await dialog.getByRole('button', { name: '重试' }).click();
  await expect(dialog.getByTestId('tailnet-online')).toBeVisible();
  expect(state.retries).toBe(1);
  expect(state.jobs[0]?.loginUser).toBe('xmon');
});

test('install failure names the cause in the install step and keeps retry', async ({ page }) => {
  const state = await stubStack(page, { mode: 'install-failed' });
  const dialog = await openDialog(page);
  await dialog.getByTestId('tailnet-start').click();
  const failed = dialog.getByTestId('tailnet-failed');
  await expect(failed).toBeVisible();
  await expect(failed.getByText('SSH 主机密钥未知', { exact: true })).toBeVisible();
  await expect(failed.getByRole('button')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '重试' })).toBeVisible();
  expect(state.starts).toBe(1);
});

test('install failure keeps the successful step and retries from enrollment', async ({ page }) => {
  const state = await stubStack(page, { mode: 'failed' });
  const dialog = await openDialog(page);
  await dialog.getByTestId('tailnet-start').click();
  await expect(dialog.getByTestId('tailnet-failed')).toBeVisible();
  await expect(dialog.getByText('安装 Cairn 命令行', { exact: true })).toBeVisible();
  await expect(dialog.getByText('注册执行机时失败', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '重试' }).click();
  await expect(dialog.getByTestId('tailnet-online')).toBeVisible();
  expect(state.retries).toBe(1);
});

test('no peers and discovery failure keep manual setup reachable', async ({ page }) => {
  await stubStack(page, { peers: [] });
  let dialog = await openDialog(page);
  await expect(dialog.getByText('没有找到可添加的电脑', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '手动设置' }).click();
  await expect(dialog.getByRole('tab', { name: '安装桌面端' })).toBeVisible();

  await page.reload();
  await stubStack(page, { discoveryFails: true });
  dialog = await openDialog(page);
  await expect(dialog.getByRole('tab', { name: '安装桌面端' })).toBeVisible();
  await expect(dialog.getByTestId('tailnet-peer-list')).toHaveCount(0);

  await page.reload();
  await stubStack(page, { discoveryState: 'unavailable' });
  dialog = await openDialog(page);
  await expect(dialog.getByRole('tab', { name: '安装桌面端' })).toBeVisible();
  await expect(dialog.getByTestId('tailnet-peer-list')).toHaveCount(0);
});

test('rapid repeated start creates one job and the final selection stays stable', async ({ page }) => {
  const state = await stubStack(page, { delayMs: 400 });
  const dialog = await openDialog(page);
  const start = dialog.getByTestId('tailnet-start');
  await expect(start).toBeEnabled();
  await start.click({ delay: 20 });
  await start.click({ delay: 20, force: true });
  await expect(dialog.getByTestId('tailnet-progress')).toBeVisible();
  expect(state.starts).toBe(1);
  await expect(dialog.getByTestId('tailnet-peer-linux-node')).toHaveCount(0);
});

test('390px light and dark layouts have no horizontal scroll', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await stubStack(page, {
    peers: [
      peer({ name: 'linux-box-with-a-very-long-hyphenated-name-that-must-truncate.test' }),
      peer({ id: 'studio-mac', name: '工作室的Mac迷你机', os: 'darwin', sshHostKeys: [], readiness: 'needs-ssh', reason: 'macos-no-ssh' }),
    ],
  });
  for (const theme of ['light', 'dark']) {
    await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), theme);
    const dialog = await openDialog(page);
    await expect(dialog.getByTestId('tailnet-peer-list')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const clippedRows = await dialog
      .getByTestId('tailnet-peer-list')
      .getByRole('button')
      .evaluateAll((rows) => rows.filter((row) => row.scrollHeight > row.clientHeight + 1).length);
    expect(clippedRows).toBe(0);
    await page.keyboard.press('Escape');
  }
});
