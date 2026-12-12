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
}

// The desktop shell's own bridge (apps/tauri/src-tauri/src/bridge.js) over a stand-in for Tauri's IPC, so the pages
// here meet the same window.cairnDesktop the Mac app gives them; every command that would restart the app lands in
// window.hostCalls.
const BRIDGE = resolve(import.meta.dirname, '..', '..', 'tauri', 'src-tauri', 'src', 'bridge.js');

async function fakeShell(page: Page, { activeId = 'remote-ian', bootError = null }: ShellOptions = {}) {
  await page.addInitScript(
    ({ link, mini, active, error }) => {
      const calls: string[] = [];
      (window as unknown as { hostCalls: string[] }).hostCalls = calls;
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
      // The shell's answers (apps/tauri/src-tauri/src/lib.rs, locale.rs); a command not listed answers null.
      const answers: Record<string, (args: Record<string, unknown>) => unknown> = {
        host_status: () => status,
        host_add_remote: (args) => {
          calls.push(`add ${String(args.url)}`);
          return status;
        },
        host_remove_remote: () => status,
        host_switch: (args) => {
          calls.push(`switch ${String(args.id)}`);
          return new Promise(() => {});
        },
        host_set_resident: () => status,
        get_boot_error: () => error,
        get_boot_copy: () => ({
          lang: 'en',
          starting: 'Starting Cairn…',
          title: 'Cannot connect to the Cairn host',
          connect: 'Connect',
          retry: 'Retry',
          useLocal: 'Use this computer',
        }),
      };
      (window as unknown as { __TAURI__: unknown }).__TAURI__ = {
        core: { invoke: async (cmd: string, args: Record<string, unknown> = {}) => (answers[cmd] ?? (() => null))(args) },
        event: { listen: async () => () => {} },
      };
    },
    { link: PAIRING_LINK, mini: MINI, active: activeId, error: bootError },
  );
  await page.addInitScript({ path: BRIDGE });
}

const hostCalls = (page: Page) =>
  page.evaluate(() => (window as unknown as { hostCalls: string[] }).hostCalls);

test('settings show a saved host by its origin, never the pairing link it was saved from', async ({
  page,
}) => {
  await fakeShell(page);
  await page.goto('/app/settings/machines?scenario=06');
  await expect(page.getByText('Cairn 最新界面', { exact: true })).toBeVisible();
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
  await expect(page.locator('#error-title')).toHaveText('Cannot connect to the Cairn host');
  await expect(page.locator('#error-msg')).toHaveText(
    `Cannot reach remote host ${ORIGIN}: connection refused`,
  );
  await expect(page.locator('#remote-url')).toHaveValue(ORIGIN);
  await expect(page.locator('body')).not.toContainText('pair=');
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
    /Mac mini/,
    /Cairn 最新界面/,
    /新地址/,
  ]);
  await expect(dialog.getByText(ORIGIN, { exact: true })).toBeVisible();
  await dialog.getByText('Cairn 最新界面', { exact: true }).click();
  await expect(dialog.getByRole('radio', { name: /Cairn 最新界面/ })).toBeChecked();
  expect(await hostCalls(page)).toEqual([]);

  await page.getByTestId('host-change-confirm').click();
  await expect.poll(() => hostCalls(page)).toEqual(['switch remote-ian']);
});

test('the account menu changes the host through the same dialog, and from a remote host offers only this computer', async ({
  page,
}) => {
  await fakeShell(page);
  await page.goto('/app?scenario=06');
  await page.getByTestId('sidebar-account').click();
  await expect(page.locator('[data-host-id]')).toHaveCount(0);
  await page.getByTestId('account-host-change').click();
  expect(await hostCalls(page)).toEqual([]);

  const dialog = page.getByTestId('host-change-dialog');
  await expect(dialog.getByTestId('host-change-target')).toHaveText(['本机']);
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
});

test('a host saved over plain http is refused with the same line, and nothing restarts', async ({
  page,
}) => {
  await fakeShell(page, { activeId: 'local' });
  await page.goto('/app/settings/machines?scenario=06');
  await page.getByTestId('desktop-host-change').click();
  const dialog = page.getByTestId('host-change-dialog');
  await dialog.getByText('Mac mini', { exact: true }).click();
  await page.getByTestId('host-change-confirm').click();
  await expect(dialog.getByRole('alert')).toHaveText('请使用主机的 https:// 地址。');
  expect(await hostCalls(page)).toEqual([]);

  await dialog.getByText('Cairn 最新界面', { exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await page.getByTestId('host-change-confirm').click();
  await expect.poll(() => hostCalls(page)).toEqual(['switch remote-ian']);
});

test('at 390px the 更换主机 list fits the dialog: a long address truncates and nothing scrolls sideways', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fakeShell(page, { activeId: 'local' });
  await page.goto('/app/settings/machines?scenario=06');
  await page.getByTestId('desktop-host-change').click();
  const dialog = page.getByTestId('host-change-dialog');
  await dialog.getByText('Mac mini', { exact: true }).click();
  const body = page.getByTestId('dialog-body').filter({ has: dialog });
  expect(await body.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  expect(await body.evaluate((node) => node.scrollLeft)).toBe(0);
});
