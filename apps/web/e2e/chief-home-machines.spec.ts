import { expect, type Page, test } from '@playwright/test';
import { AGENT, mockLive, THREAD } from './chief-home-mock.js';
import { evidencePanelShot } from './evidence.js';

const MIDDAY_IN_BEIJING = Date.UTC(2026, 10, 12, 4);
const COMPUTERS = '/app?scenario=home-c-computers&pane=machines';

const panel = (page: Page) => page.getByRole('complementary', { name: '执行机' });
const screen = (page: Page) => panel(page).getByTestId('computer-screen');
const rows = (page: Page) => panel(page).getByTestId('runner-row');
// The selected runner's empty frame: what the runner is, then what will show there.
const empty = (page: Page) =>
  screen(page).getByTestId('computer-screen-empty').locator('h2, p');

test('the 电脑 tab shows one screen frame for the selected runner, then the runner switcher with the Coordinator runner first', async ({
  page,
}) => {
  await page.clock.setFixedTime(MIDDAY_IN_BEIJING);
  await page.goto(COMPUTERS);
  await expect(panel(page).getByTestId('drawer-tab-computer')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(screen(page)).toHaveCount(1);
  await expect(rows(page)).toHaveText([
    'studioMac',
    'studio-linux',
    'Office iMac',
    'build-box',
    'omarchy离线 · 2 小时前',
    'tw-dev',
  ]);
  await expect(rows(page).first()).toHaveAttribute('aria-current', 'true');
  await expect(panel(page).getByRole('switch')).toHaveCount(0);
  await expect(panel(page).getByTestId('machines-add')).toHaveCount(0);

  const frame = await panel(page).getByTestId('computer-screen-frame').boundingBox();
  expect(frame).not.toBeNull();
  expect(Math.abs(frame!.width / frame!.height - 16 / 10)).toBeLessThan(0.02);

  const marks = panel(page).getByTestId('runner-mark');
  await expect(marks.nth(0)).toHaveAttribute('data-online', 'true');
  await expect(marks.nth(4)).toHaveAttribute('data-online', 'false');
});

test('the frame shows each remote screen state: live with 接管, asleep with 唤醒, connecting and offline; a runner without a stream says what it is and what will show there', async ({
  page,
}) => {
  await page.clock.setFixedTime(MIDDAY_IN_BEIJING);
  await page.goto(`${COMPUTERS}&machine=cc-live`);
  await expect(screen(page)).toHaveAttribute('data-state', 'live');
  await expect(panel(page).getByTestId('computer-screen-caption')).toHaveText('studio-linux');
  await expect(panel(page).getByRole('img', { name: 'studio-linux 的屏幕' })).toBeVisible();
  await expect(panel(page).getByTestId('machine-take-over')).toHaveText('接管');
  await expect(rows(page).nth(1)).toHaveAttribute('aria-current', 'true');

  await rows(page).filter({ hasText: 'Office iMac' }).click();
  await expect(page).toHaveURL(/[?&]machine=cc-asleep/);
  await expect(screen(page)).toHaveAttribute('data-state', 'asleep');
  await panel(page).getByTestId('computer-screen-wake').click();
  await expect(screen(page)).toHaveAttribute('data-state', 'connecting');
  await expect(screen(page)).toContainText('正在连接');

  await rows(page).filter({ hasText: 'omarchy' }).click();
  await expect(screen(page)).toHaveAttribute('data-state', 'offline');
  await expect(screen(page)).toContainText('离线 · 2 小时前');

  await rows(page).filter({ hasText: 'tw-dev' }).click();
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await expect(panel(page).getByTestId('computer-screen-caption')).toHaveText('tw-dev');
  await expect(empty(page)).toHaveText(['执行机在线', '这台执行机的桌面接通后，会显示在这里']);
  await expect(panel(page)).not.toContainText('不可用');
});

test('this computer’s runner defaults to browser with a desktop switch, and the … menu carries rename, settings, the manual terminal and Add Runner', async ({
  page,
}) => {
  await page.goto(COMPUTERS);
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
  await expect(panel(page).getByTestId('computer-view-browser')).toHaveAttribute('aria-selected', 'true');
  await expect(panel(page).getByTestId('computer-screen-caption')).toHaveText('studioMac');
  await expect(empty(page)).toHaveText([
    '本机，Coordinator 在这台执行机上运行',
    'Coordinator 在本机打开浏览器后，会显示在这里',
  ]);

  await panel(page).getByTestId('computer-view-desktop').click();
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await expect(empty(page)).toHaveText([
    '本机，Coordinator 在这台执行机上运行',
    '这台执行机的桌面接通后，会显示在这里',
  ]);

  await panel(page).getByTestId('machine-menu').click();
  await expect(page.getByTestId('machine-rename')).toBeVisible();
  await page.getByTestId('machine-terminal').click();
  await expect(panel(page).getByTestId('oar-shell-terminal-host')).toBeVisible();

  await panel(page).getByTestId('machine-menu').click();
  await page.getByTestId('machines-add').click();
  await expect(page).toHaveURL(/\/app\/settings\/machines/);
});

test('keyboard focus on a runner row and on an Advanced row draws the focus outline (A2)', async ({
  page,
}) => {
  const outline = (el: Element) => getComputedStyle(el).outlineStyle;
  await page.goto(COMPUTERS);
  await rows(page).first().focus();
  await page.keyboard.press('Tab');
  await expect(rows(page).nth(1)).toBeFocused();
  expect(await rows(page).nth(1).evaluate(outline)).not.toBe('none');
  await evidencePanelShot(page, 'runner-row-focus.png', page.getByTestId('runner-switcher'));
  await page.keyboard.press('Shift+Tab');
  await expect(rows(page).first()).toBeFocused();
  expect(await rows(page).first().evaluate(outline)).not.toBe('none');

  await page.goto('/app?scenario=home-c-computers&pane=memory');
  const memoryRow = page.getByTestId('advanced-row-memory');
  await memoryRow.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(memoryRow).toBeFocused();
  expect(await memoryRow.evaluate(outline)).not.toBe('none');
  await evidencePanelShot(page, 'advanced-row-focus.png', page.getByTestId('advanced-list'));
});

test('a remote runner waiting on a login offers 接管, and 接管 takes the screen', async ({
  page,
}) => {
  const control: string[] = [];
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [
        {
          id: 'm-r',
          kind: 'remote',
          name: 'studio-linux',
          online: true,
          // 接管 needs the runner's Coordinator browser tool ready.
          capabilities: {
            machineTools: [{ name: 'browser_navigate', inputSchema: {}, ready: true }],
          },
        },
      ],
    },
    (path, route, json) => {
      if (path === '/api/computers' && route.request().method() === 'GET')
        return json({
          computers: [
            {
              id: 'comp-m',
              kind: 'machine',
              scopeKey: 'machine:m-r',
              state: 'running',
              controlHolder: 'bot',
              handoffReason: 'login',
              machine: { id: 'm-r', name: 'studio-linux', online: true },
              activity: null,
            },
          ],
        });
      if (path === '/api/teams/t1/computers/comp-m/control') {
        control.push(route.request().method());
        return json({ leaseId: 'lease-1', expiresAt: Date.now() + 600_000, controlFence: 1 });
      }
      return undefined;
    },
  );
  await page.goto('/app?pane=machines');
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await expect(panel(page).getByTestId('machine-screen-note')).toHaveText('需要你登录');
  const takeOver = panel(page).getByTestId('machine-take-over');
  await expect(takeOver).toHaveText('接管');
  await evidencePanelShot(page, 'takeover-offered.png', panel(page));
  await takeOver.click();
  await expect.poll(() => control).toContain('POST');
  await expect(takeOver).toHaveText('交还');
  await expect(panel(page).getByTestId('computer-controls')).toContainText(
    '你在操作，Coordinator 先等着',
  );
  await evidencePanelShot(page, 'takeover-held.png', panel(page));
});

// The owner's runners (12-11): the Coordinator runs on tw-dev, its browser is open on the Mac mini, and he looks from
// his MacBook, whose runner the server matches to his page's address.
const OWNER_RUNNERS = [
  { id: 'm-tw', kind: 'local', name: 'tw-dev', online: true },
  { id: 'm-mini', kind: 'remote', name: 'Ians-Mac-mini', online: true },
  { id: 'm-mac', kind: 'remote', name: 'xmonsMac', online: true },
];
const MINI_BROWSER = {
  id: 'comp-b',
  kind: 'browser',
  scopeKey: 'browser:m-mini',
  state: 'running',
  controlHolder: 'bot',
  handoffReason: null,
  machine: { id: 'm-mini', name: 'Ians-Mac-mini', online: true },
  activity: null,
};

async function ownerRunners(page: Page, hereMachineId: string | null) {
  await mockLive(
    page,
    { threads: [THREAD], messages: [], machines: OWNER_RUNNERS, hereMachineId },
    (path, route, json) => {
      if (path === '/api/computers' && route.request().method() === 'GET')
        return json({ computers: [MINI_BROWSER] });
      // The server names the Coordinator's runner on its agent actor.
      if (path === '/api/teams/t1/chief')
        return json({
          chief: { id: 'chief-u1-t1', userId: 'u1', teamId: 't1', agent: { agentId: 'agent-1' } },
          agentActor: { ...AGENT, machineId: 'm-tw' },
          context: null,
          watches: [],
          wakes: [],
        });
      return undefined;
    },
  );
}

test('this computer’s runner opens first on browser, remote runners default to desktop, and the browser shows on the runner it runs on', async ({
  page,
}) => {
  await ownerRunners(page, 'm-mac');
  await page.goto('/app?pane=machines');
  await expect(rows(page).filter({ hasText: 'xmonsMac' })).toHaveAttribute('aria-current', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
  await expect(panel(page).getByTestId('computer-view-browser')).toHaveAttribute('aria-selected', 'true');
  await expect(panel(page).getByTestId('computer-screen-caption')).toHaveText('xmonsMac');
  await expect(empty(page)).toHaveText(['本机', 'Coordinator 在本机打开浏览器后，会显示在这里']);
  await expect(screen(page)).not.toContainText('Ians-Mac-mini');

  await panel(page).getByTestId('computer-view-desktop').click();
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await expect(empty(page)).toHaveText(['本机', '这台执行机的桌面接通后，会显示在这里']);

  await rows(page).filter({ hasText: 'Ians-Mac-mini' }).click();
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await expect(panel(page).getByTestId('computer-view-desktop')).toHaveAttribute('aria-selected', 'true');
  await expect(panel(page).getByTestId('computer-screen-caption')).toHaveText('Ians-Mac-mini');
  await expect(empty(page)).toHaveText(['执行机在线', '这台执行机的桌面接通后，会显示在这里']);
  await expect(panel(page).getByTestId('browser-pane-frame')).toHaveCount(0);

  await panel(page).getByTestId('computer-view-browser').click();
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
  await expect(panel(page).getByTestId('browser-pane-frame')).toBeVisible();
  await panel(page).getByTestId('computer-view-desktop').click();
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await expect(panel(page).getByTestId('browser-pane-frame')).toHaveCount(0);

  await rows(page).filter({ hasText: 'tw-dev' }).click();
  await expect(panel(page).getByTestId('computer-screen-caption')).toHaveText('tw-dev');
  await expect(empty(page)).toHaveText([
    'Coordinator 在这台执行机上运行',
    '这台执行机的桌面接通后，会显示在这里',
  ]);
  await expect(panel(page)).not.toContainText('不可用');
});

test('a page on no runner of its own (a phone) opens on the Coordinator’s runner and draws its detail', async ({
  page,
}) => {
  await ownerRunners(page, null);
  await page.goto('/app?pane=machines');
  await expect(rows(page).filter({ hasText: 'tw-dev' })).toHaveAttribute('aria-current', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'not-streamed');
  await expect(empty(page)).toHaveText([
    'Coordinator 在这台执行机上运行',
    '这台执行机的桌面接通后，会显示在这里',
  ]);
});

test('a page open on the computer where the browser runs shows that browser, as on any runner', async ({ page }) => {
  await ownerRunners(page, 'm-mini');
  await page.goto('/app?pane=machines');
  await expect(rows(page).filter({ hasText: 'Ians-Mac-mini' })).toHaveAttribute(
    'aria-current',
    'true',
  );
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
  await expect(panel(page).getByTestId('browser-pane-frame')).toBeVisible();
});

test('the runner list holds still while the page learns which computer it is on', async ({ page }) => {
  await mockLive(
    page,
    { threads: [THREAD], messages: [], machines: OWNER_RUNNERS },
    (path, _route, json) =>
      path === '/api/teams/t1/machines/here'
        ? new Promise<void>((done) => setTimeout(done, 1_500)).then(() =>
            json({ machineId: 'm-mac' }),
          )
        : undefined,
  );
  await page.goto('/app?pane=machines');
  const switcher = panel(page).getByTestId('runner-switcher');
  await expect(switcher).toBeVisible();
  const first = await switcher.boundingBox();
  await expect(rows(page).filter({ hasText: 'xmonsMac' })).toHaveAttribute('aria-current', 'true');
  await expect(screen(page)).toHaveAttribute('data-state', 'browser');
  expect((await switcher.boundingBox())?.y).toBe(first?.y);
});

test('Runner settings in the … menu opens the selected runner in settings', async ({ page }) => {
  await page.goto('/app?scenario=home-c-machines&pane=machines&machine=home-c-office');
  await panel(page).getByTestId('machine-menu').click();
  await page.getByTestId('machine-settings').click();
  await expect(page).toHaveURL(/\/app\/settings\/machines\?machine=home-c-office/);
});

test('the reference list says how long an offline runner has been away', async ({ page }) => {
  await page.clock.setFixedTime(MIDDAY_IN_BEIJING);
  await page.goto('/app?scenario=sessions-ref&pane=machines');
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).nth(0)).toHaveText('工作室的 MacBook Air');
  await expect(rows(page).nth(1)).toHaveText(/^办公室 Mac mini离线 · \d+ (分钟|小时)前$/);
  await expect(panel(page).getByRole('button', { name: /云|cloud/i })).toHaveCount(0);
});

test('the Coordinator names a runner that came back the way the 电脑 tab names it, never by its network hostname', async ({
  page,
}) => {
  await mockLive(page, {
    threads: [THREAD],
    machines: [
      {
        id: 'm-mini',
        kind: 'remote',
        name: 'Studio-Mac-mini.local',
        online: true,
        capabilities: {
          osPlatform: 'darwin',
          hostname: 'Studio-Mac-mini-9.local',
          computerName: '工作室的 Mac mini',
        },
      },
    ],
    messages: [
      {
        id: 'runner-back-m-mini',
        role: 'system',
        createdAt: 11,
        content: JSON.stringify({
          kind: 'runner_offline',
          machineId: 'm-mini',
          machineName: 'Studio-Mac-mini.local',
          lastSeenAt: 10,
          todos: [{ id: 'todo-1', seqNum: 9, title: '修复看板拖拽后计数不刷新', state: 'waiting' }],
          backAt: 12,
          recoveredAt: 12,
        }),
      },
    ],
  });
  await page.goto('/app?pane=machines');
  await expect(rows(page)).toHaveText(['工作室的 Mac mini']);
  await expect(page.getByTestId('chief-runner-offline')).toHaveText(
    '工作室的 Mac mini 已恢复。还有 1 个在排队。',
  );
});

test('a runner coming online lights its mark up instead of switching it', async ({ page }) => {
  const state = {
    threads: [THREAD],
    messages: [],
    machines: [{ id: 'm-1', kind: 'remote', name: 'omarchy', online: false }],
  };
  await mockLive(page, state);
  await page.goto('/app?pane=machines');
  const mark = panel(page).getByTestId('runner-mark');
  await expect(mark).toHaveAttribute('data-online', 'false');
  await page.waitForFunction(() => window.__es.some((es) => es.url.includes('/api/teams/t1/stream')));
  state.machines = [{ id: 'm-1', kind: 'remote', name: 'omarchy', online: true }];
  await page.evaluate(() =>
    (
      window.__es.find((es) => es.url.includes('/api/teams/t1/stream')) as unknown as {
        onerror: () => void;
      }
    ).onerror(),
  );
  await expect(mark).toHaveAttribute('data-online', 'true');
  const colors = await mark.evaluate(
    (el) =>
      new Promise<string[]>((resolve) => {
        const seen: string[] = [];
        const read = () => {
          seen.push(getComputedStyle(el).color);
          if (seen.length < 50) requestAnimationFrame(read);
          else resolve(seen);
        };
        read();
      }),
  );
  expect(new Set(colors).size).toBeGreaterThan(2);
});

test('on the phone the 电脑 tab names every runner and its state, opening on the Coordinator’s runner', async ({
  page,
}) => {
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [
        { id: 'm-local', name: 'Ian’s Mac mini', kind: 'local', online: false, lastSeenAt: 1000 },
        { id: 'm-remote', name: 'tw-dev', kind: 'remote', online: true },
        { id: 'm-other-offline', name: 'mbp', kind: 'remote', online: false },
      ],
    },
    (path, _route, json) => {
      if (path === '/api/instance') {
        return json({ instance: { id: 't1', name: '团队', defaultMachineId: 'm-remote' }, singleUser: true });
      }
      return undefined;
    },
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/app');
  await page.getByRole('navigation', { name: '对话和面板分区' }).getByRole('link', { name: '电脑' }).click();
  await expect(rows(page)).toHaveCount(3);
  await expect(rows(page).filter({ hasText: 'tw-dev' })).toHaveAttribute('aria-current', 'true');
  await expect(rows(page).filter({ hasText: 'Ian’s Mac mini' })).toContainText('离线');
  await expect(rows(page).filter({ hasText: 'mbp' })).toContainText('离线');
  await expect(rows(page).filter({ hasText: 'tw-dev' })).not.toContainText('离线');
});

test('runner switcher rows render distinct OS logo icons with subtle online/offline status styling', async ({
  page,
}) => {
  await mockLive(page, {
    threads: [THREAD],
    messages: [],
    machines: [
      {
        id: 'm-mac',
        name: 'Ians-Mac-mini.local',
        kind: 'local',
        online: true,
        capabilities: { mcpServers: [], skills: [], osPlatform: 'darwin' },
      },
      {
        id: 'm-linux',
        name: 'tw-dev',
        kind: 'remote',
        online: true,
        capabilities: { mcpServers: [], skills: [], osPlatform: 'linux', osDistribution: 'ubuntu' },
      },
      {
        id: 'm-win',
        name: 'win-box',
        kind: 'remote',
        online: true,
        capabilities: { mcpServers: [], skills: [], osPlatform: 'windows' },
      },
      {
        id: 'm-offline',
        name: 'xmonsMac-3574.local',
        kind: 'remote',
        online: false,
        lastSeenAt: 1000,
        capabilities: { mcpServers: [], skills: [], osPlatform: 'darwin' },
      },
    ],
  });
  await page.goto('/app?pane=machines');
  const marks = panel(page).getByTestId('runner-mark');
  await expect(marks).toHaveCount(4);

  await expect(marks.nth(0)).toHaveAttribute('data-online', 'true');
  await expect(marks.nth(0)).toHaveAttribute('data-os-platform', 'darwin');
  await expect(marks.nth(1)).toHaveAttribute('data-online', 'true');
  await expect(marks.nth(1)).toHaveAttribute('data-os-platform', 'linux');
  await expect(marks.nth(2)).toHaveAttribute('data-online', 'true');
  await expect(marks.nth(2)).toHaveAttribute('data-os-platform', 'windows');
  await expect(marks.nth(3)).toHaveAttribute('data-online', 'false');
  await expect(marks.nth(3)).toHaveAttribute('data-os-platform', 'darwin');

  const pathSignatures = await marks.evaluateAll((els) =>
    els.map((el) =>
      Array.from(el.querySelectorAll('svg path'))
        .map((p) => p.getAttribute('d') ?? '')
        .join('|'),
    ),
  );
  for (const sig of pathSignatures) {
    expect(sig.length).toBeGreaterThan(10);
  }
  expect(pathSignatures[0]).not.toBe(pathSignatures[1]);
  expect(pathSignatures[0]).not.toBe(pathSignatures[2]);
  expect(pathSignatures[1]).not.toBe(pathSignatures[2]);
  expect(pathSignatures[0]).toBe(pathSignatures[3]);

  const colors = await marks.evaluateAll((els) => els.map((el) => getComputedStyle(el).color));
  expect(colors[0]).not.toBe(colors[3]);

  await expect(rows(page).locator('[data-testid="runner-online-dot"]')).toHaveCount(0);
  await expect(rows(page).nth(0).locator('[data-slot="machine-presence-dot"]')).toHaveAttribute(
    'data-online',
    'true',
  );
  await expect(rows(page).nth(3).locator('[data-slot="machine-presence-dot"]')).toHaveAttribute(
    'data-online',
    'false',
  );
});
