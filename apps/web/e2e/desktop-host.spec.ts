import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, type Page, test } from '@playwright/test';

// The owner's saved host (12-11): a one-time pairing link stored as the host URL.
const PAIRING_LINK =
  'https://gcloud-devbox.tailac09a9.ts.net:8443/app#pair=8YyQ9lD8H-qvtgTYbJbi923G9McYE6_E&env=1e6b52f7-0c1d';
const ORIGIN = 'https://gcloud-devbox.tailac09a9.ts.net:8443';
const TAURI_PAGE = pathToFileURL(
  resolve(import.meta.dirname, '..', '..', 'tauri', 'dist', 'index.html'),
).href;

// Saved over plain http before remote hosts went https-only.
const MINI = 'http://100.64.0.9:8787';

interface ShellOptions {
  activeId?: string;
  bootError?: { message: string; hostUrl: string } | null;
  transition?: HostTransition | null;
  // The shell answers host_switch and this page stays (a change already under way took the press).
  switchAnswers?: boolean;
}

// What the shell reports while it changes or opens the host (apps/tauri/src-tauri/src/host_switch.rs), in its words
// (locale.rs).
interface HostTransition {
  switching: boolean;
  title: string;
  hostName: string;
  hostOrigin: string | null;
  steps: { key: string; label: string; waiting: string }[];
  current: number;
  startedAtMs: number;
  stepStartedAtMs: number;
  seconds?: string;
}

// The desktop shell's own bridge (apps/tauri/src-tauri/src/bridge.js) over a stand-in for Tauri's IPC, so the pages
// here meet the same window.cairnDesktop the Mac app gives them; every command that would restart the app lands in
// window.hostCalls, and window.shellSays(transition) sends the shell's progress event.
const BRIDGE = resolve(import.meta.dirname, '..', '..', 'tauri', 'src-tauri', 'src', 'bridge.js');

declare global {
  interface Window {
    hostCalls: string[];
    shellTransition: unknown;
    shellSays: (next: unknown) => void;
    __TAURI__: unknown;
  }
}

async function fakeShell(
  page: Page,
  { activeId = 'remote-ian', bootError = null, transition = null, switchAnswers = false }: ShellOptions = {},
) {
  await page.addInitScript(
    ({ link, mini, active, error, progress, answersSwitch, pairToken }) => {
      const calls: string[] = [];
      window.hostCalls = calls;
      window.shellTransition = progress;
      const listeners: Record<string, ((event: { payload: unknown }) => void)[]> = {};
      window.shellSays = (next) => {
        window.shellTransition = next;
        for (const listener of listeners['cairn:host-transition'] ?? []) listener({ payload: next });
      };
      const status = {
        activeId: active,
        connections: [
          { id: 'local', kind: 'local', name: 'This computer', url: null },
          { id: 'remote-mini', kind: 'remote', name: 'Mac mini', url: mini },
          { id: 'remote-ian', kind: 'remote', name: 'Cairn 最新界面', url: link },
        ],
        residentSupported: false,
        residentInstalled: false,
        attachedToResident: false,
      };
      // The shell's answers (apps/tauri/src-tauri/src/lib.rs, host.rs, locale.rs); a command not listed answers null.
      const answers: Record<string, (args: Record<string, unknown>) => unknown> = {
        host_status: () => status,
        host_add_remote: (args) => {
          calls.push(`add ${String(args.url)}`);
          return status;
        },
        host_pair_remote: (args) => {
          calls.push(`pair ${String(args.origin)} ${String(args.code)} ${String(args.name)} ${String(args.environmentId)}`);
          return pairToken;
        },
        host_remove_remote: () => status,
        host_switch: (args) => {
          calls.push(`switch ${String(args.id)}`);
          return answersSwitch ? status : new Promise(() => {});
        },
        host_set_resident: () => status,
        host_transition: () => window.shellTransition,
        retry_boot: () => {
          calls.push('retry');
          return new Promise(() => {});
        },
        get_boot_error: () => error,
        get_boot_copy: () => ({
          lang: 'zh-CN',
          starting: '正在启动 Cairn…',
          title: '无法连接 Cairn 主机',
          retry: '重试',
          changeHost: '更换主机',
          change: '更换',
          cancel: '取消',
          local: '本机',
          newAddress: '新地址',
          addressLabel: '主机地址',
          seconds: '{n} 秒',
        }),
      };
      window.__TAURI__ = {
        core: { invoke: async (cmd: string, args: Record<string, unknown> = {}) => (answers[cmd] ?? (() => null))(args) },
        event: {
          listen: async (name: string, listener: (event: { payload: unknown }) => void) => {
            (listeners[name] ??= []).push(listener);
            return () => {};
          },
        },
      };
    },
    {
      link: PAIRING_LINK,
      mini: MINI,
      active: activeId,
      error: bootError,
      progress: transition,
      answersSwitch: switchAnswers,
      pairToken: NEW_HOST_TOKEN,
    },
  );
  await page.addInitScript({ path: BRIDGE });
}

const shellSays = (page: Page, transition: HostTransition) =>
  page.evaluate((next) => window.shellSays(next), transition);

// The shell's steps from this computer to the owner's remote host, as locale.rs words them: the host is reached before
// anything stops, then the choice is saved, this computer's service stops, and the host's page opens.
const toRemote = (startedAtMs: number, current: number, stepStartedAtMs: number): HostTransition => ({
  switching: true,
  title: `正在更换到 ${ORIGIN}`,
  hostName: ORIGIN,
  hostOrigin: ORIGIN,
  steps: [
    { key: 'probe', label: `连接 ${ORIGIN}`, waiting: `仍在等待 ${ORIGIN} 应答` },
    { key: 'save', label: '保存所选主机', waiting: '仍在保存所选主机' },
    { key: 'stop', label: '停止本机服务', waiting: '仍在等待本机服务停止' },
    { key: 'open', label: `打开 ${ORIGIN}`, waiting: `仍在等待 ${ORIGIN} 的页面` },
  ],
  current,
  startedAtMs,
  stepStartedAtMs,
});

const secondsIn = async (text: Promise<string | null>) => Number(/(\d+) 秒/.exec((await text) ?? '')?.[1] ?? NaN);

const hostCalls = (page: Page) =>
  page.evaluate(() => window.hostCalls);

test('settings show a saved host by its pure origin, never legacy alias or pairing link', async ({
  page,
}) => {
  await fakeShell(page);
  await page.goto('/app/settings/machines?scenario=06');
  await expect(page.getByText('Cairn 最新界面')).toHaveCount(0);
  await expect(page.getByText(/pair=|env=|\/app#/)).toHaveCount(0);
  await expect(page.getByTestId('desktop-host-origin')).toHaveText(ORIGIN);
});

test('the desktop shell’s boot error shows the origin only', async ({ page }) => {
  await fakeShell(page, {
    bootError: {
      message: `Cannot reach remote host ${PAIRING_LINK}: connection refused`,
      hostUrl: PAIRING_LINK,
    },
  });
  await page.goto(TAURI_PAGE);
  await expect(page.locator('#error-title')).toHaveText('无法连接 Cairn 主机');
  await expect(page.locator('#error-msg')).toHaveText(
    `Cannot reach remote host ${ORIGIN}: connection refused`,
  );
  await expect(page.locator('body')).not.toContainText('pair=');
});

// 12-12: the owner pressed 更换, saw only a disabled button for a long time, quit and reopened, and the startup page sat
// still; the change had in fact gone through.
test('更换 answers at once, then shows each step of the change and the seconds since the press', async ({ page }) => {
  await fakeShell(page, { activeId: 'local' });
  await page.goto('/app/settings/machines?scenario=06');
  await page.getByTestId('desktop-host-change').click();
  const dialog = page.getByTestId('host-change-dialog');
  await dialog.getByText(ORIGIN, { exact: true }).click();
  await page.getByTestId('host-change-confirm').click();

  const status = dialog.getByTestId('host-change-status');
  await expect(status).toHaveText(`正在更换到 ${ORIGIN} · 0 秒`);
  await expect.poll(() => hostCalls(page)).toEqual(['switch remote-ian']);

  const now = Date.now();
  await shellSays(page, toRemote(now - 3000, 2, now - 1000));
  const steps = dialog.getByTestId('host-change-step');
  await expect(steps).toHaveText([`连接 ${ORIGIN}`, '保存所选主机', '停止本机服务', `打开 ${ORIGIN}`]);
  expect(await steps.evaluateAll((rows) => rows.map((row) => row.getAttribute('data-state')))).toEqual([
    'done',
    'done',
    'current',
    'pending',
  ]);
  await expect(status).toHaveText(new RegExp(`^正在更换到 ${ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} · [3-5] 秒$`));
  const shown = await secondsIn(status.textContent());
  await expect.poll(() => secondsIn(status.textContent())).toBeGreaterThan(shown);

  await shellSays(page, toRemote(now - 25_000, 3, now - 21_000));
  await expect(status).toHaveText(new RegExp(`^仍在等待 ${ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} 的页面 · 2[5-7] 秒$`));
  await expect(steps.nth(3)).toHaveAttribute('data-state', 'current');
  expect(await hostCalls(page)).toEqual(['switch remote-ian']);
});

test('the startup page shows the change it is finishing, where it connects and the seconds since 更换', async ({
  page,
}) => {
  const now = Date.now();
  await fakeShell(page, { transition: toRemote(now - 5000, 3, now - 2000) });
  await page.goto(TAURI_PAGE);
  await expect(page.locator('#transition-title')).toHaveText(`正在更换到 ${ORIGIN}`);
  await expect(page.locator('#transition-origin')).toHaveText(ORIGIN);
  const step = page.locator('#transition-step');
  await expect(step).toHaveText(new RegExp(`^打开 ${ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} · [5-7] 秒$`));
  const shown = await secondsIn(step.textContent());
  await expect.poll(() => secondsIn(step.textContent())).toBeGreaterThan(shown);
  await expect(page.getByRole('button', { name: '重试' })).toBeHidden();
  await expect(page.getByRole('button', { name: '更换主机' })).toBeHidden();

  await shellSays(page, { ...toRemote(now, 0, now), switching: false, title: `正在打开 ${ORIGIN}` });
  await expect(page.locator('#transition-title')).toHaveText(`正在打开 ${ORIGIN}`);
  await expect(step).toHaveText(new RegExp(`^连接 ${ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} · [0-2] 秒$`));
});

test('past 20 s without progress the startup page says what it waits for and offers 重试 and the 更换主机 confirm', async ({
  page,
}) => {
  const now = Date.now();
  await fakeShell(page, { transition: toRemote(now - 30_000, 3, now - 21_000) });
  await page.goto(TAURI_PAGE);
  await expect(page.locator('#stall-msg')).toHaveText(`仍在等待 ${ORIGIN} 的页面`);

  await page.getByRole('button', { name: '重试' }).click();
  await expect.poll(() => hostCalls(page)).toEqual(['retry']);
  await expect(page.locator('#actions')).toBeHidden();

  await shellSays(page, toRemote(now - 30_000, 3, now - 21_000));
  await page.getByRole('button', { name: '更换主机' }).click();
  const panel = page.locator('#change-panel');
  await expect(panel.locator('[data-host-id]')).toHaveText(['本机', MINI, '新地址']);
  await expect(panel).not.toContainText('Mac mini');
  expect(await hostCalls(page)).toEqual(['retry']);
  await panel.getByRole('button', { name: '取消' }).click();
  await expect(panel).toBeHidden();
  expect(await hostCalls(page)).toEqual(['retry']);

  await page.getByRole('button', { name: '更换主机' }).click();
  await panel.getByRole('button', { name: '更换' }).click();
  await expect.poll(() => hostCalls(page)).toEqual(['retry', 'switch local']);
});

test('from this computer the startup page’s 更换主机 offers every saved host and a new address', async ({ page }) => {
  await fakeShell(page, {
    activeId: 'local',
    bootError: { message: '本机的 Cairn 服务没有响应。', hostUrl: '' },
  });
  await page.goto(TAURI_PAGE);
  await page.getByRole('button', { name: '更换主机' }).click();
  const panel = page.locator('#change-panel');
  await expect(panel.locator('[data-host-id]')).toHaveText([MINI, ORIGIN, '新地址']);
  await expect(panel).not.toContainText('Mac mini');
  await expect(panel).not.toContainText('Cairn 最新界面');
  await expect(panel).toContainText(ORIGIN);
  await expect(panel).not.toContainText('pair=');
  await panel.getByText('新地址', { exact: true }).click();
  await panel.getByRole('textbox', { name: '主机地址' }).fill('https://studio-mac.tail4c2a.ts.net');
  expect(await hostCalls(page)).toEqual([]);
  await panel.getByRole('button', { name: '更换' }).click();
  await expect.poll(() => hostCalls(page)).toEqual(['add https://studio-mac.tail4c2a.ts.net']);
});

// 12-12, measured in the Mac app on a slow link: the new host's page answered 3 s after 更换, but its boot screen waited
// for its own script and the app's stylesheet, so the window kept the previous page's last frame, its seconds frozen.
test('while the new host’s page loads, its boot screen paints the shell’s step and seconds from the page alone', async ({
  page,
}) => {
  const now = Date.now();
  await fakeShell(page, { transition: toRemote(now - 6000, 3, now - 1000) });
  // Nothing but the page itself arrives, as on a slow link.
  await page.route(
    (url) => url.pathname !== '/app',
    () => {},
  );
  await page.goto('/app', { waitUntil: 'commit' });
  const boot = page.locator('#boot');
  await expect(boot).toContainText(`正在更换到 ${ORIGIN}`);
  await expect(boot).toContainText(ORIGIN);
  await expect(boot).toContainText(new RegExp(`打开 ${ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} · [6-8] 秒`));
  await expect
    .poll(() => page.evaluate(() => performance.getEntriesByName('first-contentful-paint').length))
    .toBe(1);
});

test('a click in the host settings never changes the host; only 更换 in the 更换主机 dialog does', async ({
  page,
}) => {
  await fakeShell(page, { activeId: 'local' });
  await page.goto('/app/settings/machines?scenario=06');
  const panel = page.getByTestId('desktop-host-panel');
  await expect(panel.getByTestId('desktop-host-current')).toContainText('本机');
  await expect(panel.getByRole('button', { name: '切换' })).toHaveCount(0);

  await panel.getByTestId('desktop-host-change').click();
  const dialog = page.getByTestId('host-change-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('host-change-target')).toHaveText([
    new RegExp(MINI.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    new RegExp(ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    /新地址/,
  ]);
  await expect(dialog.getByText('Mac mini')).toHaveCount(0);
  await expect(dialog.getByText('Cairn 最新界面')).toHaveCount(0);
  await expect(dialog.getByText(ORIGIN, { exact: true })).toBeVisible();
  await dialog.getByText(ORIGIN, { exact: true }).click();
  await expect(dialog.getByRole('radio', { name: ORIGIN })).toBeChecked();
  expect(await hostCalls(page)).toEqual([]);

  await page.getByTestId('host-change-confirm').click();
  await expect.poll(() => hostCalls(page)).toEqual(['switch remote-ian']);
});

test('from an unreachable remote host the startup page allows switching to another saved host or entering a new URL (s270)', async ({
  page,
}) => {
  await fakeShell(page, {
    activeId: 'remote-ian',
    bootError: { message: '无法连接 https://gcloud-devbox.tailac09a9.ts.net:8443', hostUrl: ORIGIN },
  });
  await page.goto(TAURI_PAGE);
  await page.getByRole('button', { name: '更换主机' }).click();
  const panel = page.locator('#change-panel');
  await expect(panel.locator('[data-host-id]')).toHaveText(['本机', MINI, '新地址']);

  await panel.getByText('新地址', { exact: true }).click();
  await panel.getByRole('textbox', { name: '主机地址' }).fill('https://34-80-166-223.sslip.io');
  await panel.getByRole('button', { name: '更换' }).click();
  await expect.poll(() => hostCalls(page)).toEqual(['add https://34-80-166-223.sslip.io']);
});

test('the account menu changes the host through the same dialog, and from a remote host still offers all targets', async ({
  page,
}) => {
  await fakeShell(page);
  await page.goto('/app?scenario=06');
  await page.getByTestId('sidebar-account').click();
  await expect(page.locator('[data-host-id]')).toHaveCount(0);
  await page.getByTestId('account-host-change').click();
  expect(await hostCalls(page)).toEqual([]);

  const dialog = page.getByTestId('host-change-dialog');
  await expect(dialog.getByTestId('host-change-target')).toHaveText(['本机', MINI, /新地址/]);
  await page.getByTestId('host-change-confirm').click();
  await expect.poll(() => hostCalls(page)).toEqual(['switch local']);
});

// 12-12: the sign-in gate's 切回本机 sat under the password field and restarted the app on one click.
test('on the sign-in gate, 切回本机 opens the 更换主机 confirm: the click never switches, 取消 stays, 更换 switches', async ({
  page,
}) => {
  await fakeShell(page);
  await page.route('{http,https}://*/api/**', (route) => route.fulfill({ status: 401, body: '' }));
  await page.goto('/app');
  const gate = page.getByTestId('password-sign-in-gate');
  const way = gate.getByRole('button', { name: '切回本机' });
  const dialog = page.getByTestId('host-change-dialog');

  await way.click();
  expect(await hostCalls(page)).toEqual([]);
  await expect(dialog.getByTestId('host-change-target')).toHaveText(['本机', MINI, /新地址/]);

  await page.getByRole('dialog', { name: '更换主机' }).getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(gate.getByTestId('password-input')).toBeVisible();
  expect(await hostCalls(page)).toEqual([]);

  await way.click();
  await page.getByTestId('host-change-confirm').click();
  await expect.poll(() => hostCalls(page)).toEqual(['switch local']);
});

test('a new address is checked in the dialog before anything restarts, and a remote one has to be https', async ({
  page,
}) => {
  await fakeShell(page, { activeId: 'local' });
  await page.goto('/app/settings/machines?scenario=06');
  await page.getByTestId('desktop-host-change').click();
  await page.getByTestId('host-change-dialog').getByText('新地址', { exact: true }).click();
  await expect(page.getByTestId('host-change-address')).toHaveAttribute('spellcheck', 'false');
  // Plain http reaches another computer only as an insecure page, where copy buttons stop working.
  await page.getByTestId('host-change-address').fill('http://100.64.0.12:8787');
  await page.getByTestId('host-change-address').press('Enter');
  await expect(page.getByRole('alert')).toHaveText('请使用主机的 https:// 地址。');
  expect(await hostCalls(page)).toEqual([]);

  await page.getByTestId('host-change-address').fill('studio-mac');
  await page.getByTestId('host-change-confirm').click();
  await expect(page.getByRole('alert')).toHaveText('请输入以 https:// 开头的完整主机地址。');
  expect(await hostCalls(page)).toEqual([]);

  await page.getByTestId('host-change-address').fill('https://studio-mac.tail4c2a.ts.net');
  await page.getByTestId('host-change-address').press('Enter');
  await expect.poll(() => hostCalls(page)).toEqual(['add https://studio-mac.tail4c2a.ts.net']);
  // This shell answers without saving the address: the dialog says so and 更换 works again.
  await expect(page.getByText('连接远程主机失败，请检查地址后重试。')).toBeVisible();
  await expect(page.getByTestId('host-change-confirm')).toBeEnabled();
});

test('when the shell answers 更换 and this page stays, the dialog lets go of 更换', async ({ page }) => {
  await fakeShell(page, { activeId: 'local', switchAnswers: true });
  await page.goto('/app/settings/machines?scenario=06');
  await page.getByTestId('desktop-host-change').click();
  await page.getByTestId('host-change-dialog').getByText(ORIGIN, { exact: true }).click();
  await page.getByTestId('host-change-confirm').click();
  await expect.poll(() => hostCalls(page)).toEqual(['switch remote-ian']);
  await expect(page.getByTestId('host-change-status')).toHaveCount(0);
  await expect(page.getByTestId('host-change-confirm')).toBeEnabled();
});

test('a host saved over plain http is refused with the same line, and nothing restarts', async ({
  page,
}) => {
  await fakeShell(page, { activeId: 'local' });
  await page.goto('/app/settings/machines?scenario=06');
  await page.getByTestId('desktop-host-change').click();
  const dialog = page.getByTestId('host-change-dialog');
  await dialog.getByText(MINI, { exact: true }).click();
  await page.getByTestId('host-change-confirm').click();
  await expect(dialog.getByRole('alert')).toHaveText('请使用主机的 https:// 地址。');
  expect(await hostCalls(page)).toEqual([]);

  await dialog.getByText(ORIGIN, { exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await page.getByTestId('host-change-confirm').click();
  await expect.poll(() => hostCalls(page)).toEqual(['switch remote-ian']);
});

test('at 800px the 更换主机 list fits the dialog: a long address truncates and nothing scrolls sideways', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 844 });
  await fakeShell(page, { activeId: 'local' });
  await page.goto('/app/settings/machines?scenario=06');
  await page.getByTestId('desktop-host-change').click();
  const dialog = page.getByTestId('host-change-dialog');
  await dialog.getByText(MINI, { exact: true }).click();
  const body = page.getByTestId('dialog-body').filter({ has: dialog });
  expect(await body.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  expect(await body.evaluate((node) => node.scrollLeft)).toBe(0);
});

// m1: from this computer to a new host by its pairing link, 更换 moves this computer's data there when that host has
// none, then switches. The new host's pairing and this host's move endpoint are stand-ins; `pairs` and `moves` record
// what reached them.
const NEW_HOST = 'https://studio-mac.tail4c2a.ts.net';
const NEW_HOST_LINK = `${NEW_HOST}/app#pair=one-time-code&env=env-studio`;
const NEW_HOST_TOKEN = 'cairn_dev_studio';
const NOTE_CONNECT = '应用会打开所选主机，项目和对话留在各自的主机上。';
const NOTE_MOVE = '新主机尚无数据时，本机的项目和对话会搬到新主机，这台电脑改为它的执行机。';
const EMPTY_COUNTS = {
  projects: 0,
  messages: 0,
  tasks: 0,
  providers: 0,
  secrets: 0,
  connectors: 0,
  skills: 0,
};

type MoveAnswer = { status: number; body: unknown };

async function newHostStandIns(page: Page, answers: MoveAnswer[]) {
  const pairs: unknown[] = [];
  const moves: unknown[] = [];
  // Like the real server: no CORS headers, so the page cannot reach it; only the desktop shell can pair.
  await page.route(`${NEW_HOST}/api/remote/pair`, async (route) => {
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 404 });
      return;
    }
    pairs.push(route.request().postDataJSON());
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({ token: NEW_HOST_TOKEN, deviceId: 'dev-1', environmentId: 'env-studio' }),
    });
  });
  await page.route('{http,https}://*/api/server/host-migration/move', async (route) => {
    moves.push(route.request().postDataJSON());
    const answer = answers[Math.min(moves.length, answers.length) - 1] ?? {
      status: 500,
      body: { error: 'no answer' },
    };
    await route.fulfill({
      status: answer.status,
      contentType: 'application/json',
      body: JSON.stringify(answer.body),
    });
  });
  return { pairs, moves };
}

async function openNewAddress(page: Page) {
  await fakeShell(page, { activeId: 'local' });
  await page.goto('/app/settings/machines?scenario=06');
  await page.getByTestId('desktop-host-change').click();
  const dialog = page.getByTestId('host-change-dialog');
  await dialog.getByText('新地址', { exact: true }).click();
  return dialog;
}

test('from this computer, a new host by its pairing link gets this computer’s data first, then the app switches to it', async ({
  page,
}) => {
  const seen = await newHostStandIns(page, [
    { status: 200, body: { moved: true, counts: { ...EMPTY_COUNTS, projects: 2, messages: 40 } } },
  ]);
  const dialog = await openNewAddress(page);
  await expect(dialog.getByText(NOTE_CONNECT)).toBeVisible();
  await page.getByTestId('host-change-address').fill(NEW_HOST_LINK);
  await expect(dialog.getByText(NOTE_MOVE)).toBeVisible();
  await expect(dialog.getByText(NOTE_CONNECT)).toHaveCount(0);

  await page.getByTestId('host-change-confirm').click();
  await expect.poll(() => hostCalls(page)).toEqual([`pair ${NEW_HOST} one-time-code studio-mac.tail4c2a.ts.net env-studio`, `add ${NEW_HOST}`]);
  // The page never calls the new host's pairing itself: the real server answers no CORS preflight.
  expect(seen.pairs).toEqual([]);
  expect(seen.moves).toEqual([
    { targetOrigin: NEW_HOST, targetAuthToken: NEW_HOST_TOKEN, enrollLocalRunner: true },
  ]);
});

test('from this computer to a new host by its pairing link, pairing and the data move show as the first steps', async ({
  page,
}) => {
  await newHostStandIns(page, [{ status: 200, body: { moved: true, counts: EMPTY_COUNTS } }]);
  let release = () => {};
  const held = new Promise<void>((done) => {
    release = done;
  });
  await page.route('{http,https}://*/api/server/host-migration/move', async (route) => {
    await held;
    await route.fallback();
  });
  const dialog = await openNewAddress(page);
  await page.getByTestId('host-change-address').fill(NEW_HOST_LINK);
  await page.getByTestId('host-change-confirm').click();

  const steps = dialog.getByTestId('host-change-step');
  await expect(steps).toHaveText([`配对 ${NEW_HOST}`, `把本机数据搬到 ${NEW_HOST}`, `更换到 ${NEW_HOST}`]);
  await expect(steps.nth(1)).toHaveAttribute('data-state', 'current');
  await expect(steps.nth(0)).toHaveAttribute('data-state', 'done');
  await expect(dialog.getByTestId('host-change-status')).toHaveText(/^正在更换到 https:\/\/studio-mac\.tail4c2a\.ts\.net · \d+ 秒$/);
  expect(await hostCalls(page)).toEqual([`pair ${NEW_HOST} one-time-code studio-mac.tail4c2a.ts.net env-studio`]);

  release();
  await expect.poll(() => hostCalls(page)).toEqual([`pair ${NEW_HOST} one-time-code studio-mac.tail4c2a.ts.net env-studio`, `add ${NEW_HOST}`]);
});

test('a new host that already has data gets nothing: the dialog says so, and the next 更换 only connects', async ({
  page,
}) => {
  const seen = await newHostStandIns(page, [
    {
      status: 200,
      body: { moved: false, reason: 'target_has_data', counts: { ...EMPTY_COUNTS, projects: 1 } },
    },
  ]);
  const dialog = await openNewAddress(page);
  await page.getByTestId('host-change-address').fill(NEW_HOST_LINK);
  await page.getByTestId('host-change-confirm').click();

  await expect(dialog.getByText('新主机已有数据，本机的项目和对话留在本机，只连接新主机。')).toBeVisible();
  await expect(page.getByTestId('host-change-confirm')).toBeEnabled();
  expect(await hostCalls(page)).toEqual([`pair ${NEW_HOST} one-time-code studio-mac.tail4c2a.ts.net env-studio`]);

  await page.getByTestId('host-change-confirm').click();
  await expect.poll(() => hostCalls(page)).toEqual([`pair ${NEW_HOST} one-time-code studio-mac.tail4c2a.ts.net env-studio`, `add ${NEW_HOST}`]);
  expect(seen.pairs).toEqual([]);
  expect(seen.moves).toHaveLength(1);
});

test('a move that fails says so and keeps the dialog; the retry reuses the pairing, whose code works once', async ({
  page,
}) => {
  const seen = await newHostStandIns(page, [
    { status: 502, body: { error: 'target status check failed (503)' } },
    { status: 200, body: { moved: true, counts: EMPTY_COUNTS } },
  ]);
  const dialog = await openNewAddress(page);
  await page.getByTestId('host-change-address').fill(NEW_HOST_LINK);
  await page.getByTestId('host-change-confirm').click();

  await expect(page.getByText('数据未能搬到新主机，请重试。')).toBeVisible();
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('host-change-confirm')).toBeEnabled();
  expect(await hostCalls(page)).toEqual([`pair ${NEW_HOST} one-time-code studio-mac.tail4c2a.ts.net env-studio`]);

  await page.getByTestId('host-change-confirm').click();
  await expect.poll(() => hostCalls(page)).toEqual([`pair ${NEW_HOST} one-time-code studio-mac.tail4c2a.ts.net env-studio`, `add ${NEW_HOST}`]);
  expect(seen.pairs).toEqual([]);
  expect(seen.moves).toHaveLength(2);
  expect(seen.moves[1]).toEqual(seen.moves[0]);
});

test('a saved host, or a new address without a pairing link, only connects: nothing moves and the note is unchanged', async ({
  page,
}) => {
  const seen = await newHostStandIns(page, []);
  const dialog = await openNewAddress(page);
  await page.getByTestId('host-change-address').fill(NEW_HOST);
  await expect(dialog.getByText(NOTE_CONNECT)).toBeVisible();
  await page.getByTestId('host-change-confirm').click();
  await expect.poll(() => hostCalls(page)).toEqual([`add ${NEW_HOST}`]);

  await page.reload();
  await page.getByTestId('desktop-host-change').click();
  await page.getByTestId('host-change-dialog').getByText(ORIGIN, { exact: true }).click();
  await page.getByTestId('host-change-confirm').click();
  await expect.poll(() => hostCalls(page)).toEqual(['switch remote-ian']);
  expect(seen.pairs).toEqual([]);
  expect(seen.moves).toEqual([]);
});

test('s154 Tail #1: Step::Open transition keeps localized seconds unit from shell before localStorage hydration', async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  const now = Date.now();
  await fakeShell(page, {
    transition: {
      switching: true,
      title: `正在更换到 ${ORIGIN}`,
      hostName: ORIGIN,
      hostOrigin: ORIGIN,
      steps: [{ key: 'open', label: `打开 ${ORIGIN}`, waiting: `仍在等待 ${ORIGIN} 的页面` }],
      current: 0,
      startedAtMs: now,
      stepStartedAtMs: now,
      seconds: '{n} 秒',
    },
  });
  await page.addInitScript(() => {
    window.localStorage.clear();
  });
  await page.route(
    (url) => url.pathname !== '/app',
    () => {},
  );
  await page.goto('/app', { waitUntil: 'commit' });
  const boot = page.locator('#boot');
  await expect(boot).toContainText(`打开 ${ORIGIN}`);
  await expect(boot).toContainText(/\d+\s*秒/);
  await expect(boot).not.toContainText(/\d+\s*s\b/);
  await context.close();
});

test('s154 Tail #3: new host origin inherits shell locale and theme without overwriting shell with browser default', async ({
  browser,
}) => {
  const context = await browser.newContext({ locale: 'en-US', colorScheme: 'dark' });
  const page = await context.newPage();
  await page.addInitScript(() => {
    const shellStore = { locale: 'zh', theme: 'light' };
    (window as unknown as { __SHELL_STORE__: { locale: string; theme: string } }).__SHELL_STORE__ =
      shellStore;
    window.localStorage.clear();
    window.__TAURI__ = {
      core: {
        invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
          if (cmd === 'get_app_preferences') {
            return { locale: shellStore.locale, theme: shellStore.theme };
          }
          if (cmd === 'set_app_locale' && typeof args.locale === 'string') {
            shellStore.locale = args.locale;
            return null;
          }
          if (cmd === 'set_app_theme' && typeof args.theme === 'string') {
            shellStore.theme = args.theme;
            return null;
          }
          return null;
        },
      },
      event: { listen: async () => () => {} },
    };
  });
  await page.addInitScript({ path: BRIDGE });
  await page.goto('/app?scenario=01');
  await expect
    .poll(() =>
      page.evaluate(() => ({
        storedLocale: window.localStorage.getItem('cairn.locale'),
        storedTheme: window.localStorage.getItem('cairn-theme'),
        domTheme: document.documentElement.dataset.theme,
        isLight: document.documentElement.classList.contains('light'),
        shell: (
          window as unknown as { __SHELL_STORE__: { locale: string; theme: string } }
        ).__SHELL_STORE__,
      })),
    )
    .toEqual({
      storedLocale: 'zh',
      storedTheme: 'light',
      domTheme: 'light',
      isLight: true,
      shell: { locale: 'zh', theme: 'light' },
    });
  await context.close();
});
