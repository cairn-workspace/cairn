import { DESKTOP_SHELL_USER_AGENT } from '@cairn/shared';
import { expect, type Page, test } from '@playwright/test';

type Calls = { install: number; check: number; remoteRetry: number };

async function fakeBridge(page: Page, initialRemoteState: Record<string, unknown> | null = null) {
  await page.addInitScript((remoteInitial) => {
    const listeners = new Set<(state: unknown) => void>();
    const remoteListeners = new Set<(state: unknown) => void>();
    const calls = { install: 0, check: 0, remoteRetry: 0 };
    const w = window as unknown as Record<string, unknown>;
    w.__updateCalls = calls;
    w.__emitUpdate = (state: unknown) => {
      for (const listener of listeners) listener(state);
    };
    w.__emitRemote = (state: unknown) => {
      for (const listener of remoteListeners) listener(state);
    };
    w.cairnDesktop = {
      update: {
        state: async () => ({ status: 'available', version: '0.43.0' }),
        check: async () => {
          calls.check += 1;
        },
        install: async () => {
          calls.install += 1;
        },
        subscribe: (listener: (state: unknown) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        ...(remoteInitial !== null
          ? {
              remoteState: async () => remoteInitial,
              retryRemote: async () => {
                calls.remoteRetry += 1;
              },
              subscribeRemote: (listener: (state: unknown) => void) => {
                remoteListeners.add(listener);
                return () => remoteListeners.delete(listener);
              },
            }
          : {}),
      },
    };
  }, initialRemoteState);
}

const emit = (page: Page, state: Record<string, unknown>) =>
  page.evaluate((s) => (window as unknown as { __emitUpdate: (s: unknown) => void }).__emitUpdate(s), state);
const emitRemote = (page: Page, state: Record<string, unknown>) =>
  page.evaluate((s) => (window as unknown as { __emitRemote: (s: unknown) => void }).__emitRemote(s), state);
const calls = (page: Page) =>
  page.evaluate(() => ({ ...(window as unknown as { __updateCalls: Calls }).__updateCalls }));

test.describe('desktop shell', () => {
  test.use({ userAgent: `Mozilla/5.0 ${DESKTOP_SHELL_USER_AGENT}` });

  test('the footer shows the user account at the left and hides desktop-update for routine states, showing it on error/installing/restarting before usage and settings', async ({
    page,
  }) => {
    await fakeBridge(page);
    await page.goto('/app?scenario=providers-fleet');
    const footer = page.getByTestId('sidebar-footer');
    const account = footer.getByTestId('sidebar-account');
    await expect(account.locator('[data-slot="avatar-initial"]')).toHaveText('X');
    await expect(account.locator('span.truncate')).toHaveText('Xmon Dai');
    const update = footer.getByTestId('desktop-update');
    await expect(update).toHaveCount(0);

    for (const routine of [
      { status: 'idle' },
      { status: 'checking' },
      { status: 'current', version: '0.43.0' },
      { status: 'available', version: '0.43.0' },
      { status: 'downloading', version: '0.43.0', percent: 62.4 },
      { status: 'ready', version: '0.43.0' },
      { status: 'offline' },
    ]) {
      await emit(page, routine);
      await expect(update).toHaveCount(0);
    }

    await emit(page, { status: 'installing', version: '0.43.0' });
    await expect(update).toHaveCount(1);
    await expect(update.locator('svg')).toHaveAttribute('data-level', '100');
    await expect(update).toHaveAttribute('aria-disabled', 'true');
    await expect(update).toHaveAttribute('aria-busy', 'true');
    await expect(update.locator('[data-slot="update-spinner"]')).toHaveCount(1);
    await expect(update).toHaveAccessibleName('正在安装…');

    await emit(page, { status: 'restarting', version: '0.43.0' });
    await expect(update).toHaveCount(1);
    await expect(update.locator('svg')).toHaveAttribute('data-level', '100');
    await expect(update).toHaveAttribute('aria-busy', 'true');
    await expect(update.locator('[data-slot="update-spinner"]')).toHaveCount(1);
    await expect(update).toHaveAccessibleName('正在重启…');

    await emit(page, { status: 'error', message: '下载中断' });
    await expect(update).toHaveCount(1);
    await expect(update).toHaveAccessibleName('更新失败，点击重试');
    await expect(update.locator('[data-slot="update-mark"]')).toHaveAttribute('data-mark', 'failed');
    await update.hover();
    await expect(page.locator('[data-slot="tooltip-content"]')).toContainText('更新失败，点击重试');
    const x = async (id: string) => (await footer.getByTestId(id).boundingBox())?.x ?? -1;
    const accountX = (await account.boundingBox())?.x ?? -1;
    expect(accountX).toBeLessThan(await x('desktop-update'));
    expect(await x('desktop-update')).toBeLessThan(await x('sidebar-settings'));
  });

  test('Settings Account About surfaces desktop update status and actions for every state', async ({
    page,
  }) => {
    await fakeBridge(page);
    await page.goto('/app?scenario=providers-fleet');
    await page.getByTestId('sidebar-settings').click();

    const about = page.getByTestId('account-about');
    const row = about.getByTestId('account-desktop-update-row');
    const status = about.getByTestId('account-desktop-update-status');
    const action = about.getByTestId('account-desktop-update-action');
    const sidebarUpdate = page.getByTestId('sidebar-footer').getByTestId('desktop-update');

    await expect(row).toHaveAttribute('data-status', 'available');
    await expect(status).toHaveText('更新到 0.43.0');
    await expect(action).toHaveText('立即更新');
    await expect(action).toBeEnabled();
    await expect(sidebarUpdate).toHaveCount(0);
    await action.click();
    expect(await calls(page)).toEqual({ install: 1, check: 0, remoteRetry: 0 });

    await emit(page, { status: 'downloading', version: '0.43.0', percent: 62.4 });
    await expect(status).toContainText('正在下载更新…');
    await expect(about.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '62');
    await expect(action).toHaveCount(0);
    await expect(sidebarUpdate).toHaveCount(0);

    await emit(page, { status: 'ready', version: '0.43.0' });
    await expect(status).toHaveText('离开时自动更新到 0.43.0');
    await expect(action).toHaveText('立即更新');
    await expect(action).toBeEnabled();
    await expect(sidebarUpdate).toHaveCount(0);
    await action.click();
    expect(await calls(page)).toEqual({ install: 2, check: 0, remoteRetry: 0 });

    await emit(page, { status: 'installing', version: '0.43.0' });
    await expect(status).toHaveText('正在安装…');
    await expect(about.getByRole('progressbar')).toHaveCount(0);
    await expect(action).toHaveCount(0);
    await expect(sidebarUpdate).toHaveCount(1);

    await emit(page, { status: 'current', version: '0.43.0' });
    await expect(status).toHaveText('已是最新版本 0.43.0');
    await expect(action).toHaveText('检查更新');
    await expect(action).toBeEnabled();
    await expect(sidebarUpdate).toHaveCount(0);
    await action.click();
    expect(await calls(page)).toEqual({ install: 2, check: 1, remoteRetry: 0 });

    await emit(page, { status: 'offline' });
    await expect(status).toHaveText('无法连接网络，未能检查更新');
    await expect(action).toHaveText('重试');
    await expect(sidebarUpdate).toHaveCount(0);
    await action.click();
    expect(await calls(page)).toEqual({ install: 2, check: 2, remoteRetry: 0 });

    await emit(page, { status: 'error', message: '下载中断' });
    await expect(status).toHaveText('更新失败，点击重试');
    await expect(action).toHaveText('重试');
    await expect(sidebarUpdate).toHaveCount(1);
    await expect(sidebarUpdate.locator('[data-slot="update-mark"]')).toHaveAttribute(
      'data-mark',
      'failed',
    );
    await action.click();
    expect(await calls(page)).toEqual({ install: 2, check: 3, remoteRetry: 0 });
  });

  test('an install refusal answers immediately with error state and reason', async ({ page }) => {
    await page.addInitScript(() => {
      const listeners = new Set<(state: unknown) => void>();
      const w = window as unknown as Record<string, unknown>;
      w.cairnDesktop = {
        update: {
          state: async () => ({ status: 'ready', version: '0.43.0' }),
          check: async () => {},
          install: async () => ({
            ok: false,
            reason: 'the staged update is not signed by the Cairn certificate',
          }),
          subscribe: (listener: (state: unknown) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
      };
    });
    await page.goto('/app?scenario=providers-fleet');
    const sidebarUpdate = page.getByTestId('sidebar-footer').getByTestId('desktop-update');
    await expect(sidebarUpdate).toHaveCount(0);

    await page.getByTestId('sidebar-settings').click();
    const row = page.getByTestId('account-desktop-update-row');
    const action = page.getByTestId('account-desktop-update-action');
    await expect(row).toHaveAttribute('data-status', 'ready');
    await action.click();
    await expect(row).toHaveAttribute('data-status', 'error');
    await expect(action).toHaveAttribute(
      'title',
      'the staged update is not signed by the Cairn certificate',
    );
    await expect(sidebarUpdate).toHaveAttribute('data-status', 'error');
    await expect(sidebarUpdate).toHaveAttribute(
      'title',
      'the staged update is not signed by the Cairn certificate',
    );
    await expect(page.getByText('更新包签名验证未通过，无法安装')).toBeVisible();
  });

  test('an unsupported desktop update still answers with the blocker hint and renders no dead button in Settings', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const calls = { install: 0, check: 0 };
      const w = window as unknown as Record<string, unknown>;
      w.__updateCalls = calls;
      w.cairnDesktop = {
        update: {
          state: async () => ({ status: 'unsupported', blocker: 'not-in-applications' }),
          check: async () => {
            calls.check += 1;
          },
          install: async () => {
            calls.install += 1;
          },
          subscribe: () => () => {},
        },
      };
    });
    await page.goto('/app?scenario=providers-fleet');
    const update = page.getByTestId('desktop-update');
    await expect(update).toHaveAttribute('data-status', 'unsupported');
    await expect(update).toHaveAttribute('aria-disabled', 'true');
    await update.click({ force: true });
    await expect(page.getByText('把 Cairn 移到「应用程序」后才能自动更新')).toBeVisible();
    expect(await calls(page)).toEqual({ install: 0, check: 0 });

    await page.getByTestId('sidebar-settings').click();
    const row = page.getByTestId('account-desktop-update-row');
    await expect(row).toHaveAttribute('data-status', 'unsupported');
    await expect(page.getByTestId('account-desktop-update-status')).toHaveText(
      '把 Cairn 移到「应用程序」后才能自动更新',
    );
    await expect(page.getByTestId('account-desktop-update-action')).toHaveCount(0);
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`remote update states use one toast and never render a bottom bar in ${theme}`, async ({
      page,
    }, testInfo) => {
      await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), theme);
      await fakeBridge(page, {
        phase: 'old-server',
        serverVersion: null,
        serverCommit: null,
        appVersion: '0.43.0',
        targetVersion: '0.43.0',
        updaterState: 'unsupported',
        percent: null,
        reason: 'no-updater',
      });
      await page.goto('/app?scenario=board-inbox');

      const toast = page.locator('[data-sonner-toast]').first();
      await expect(page.getByTestId('remote-update-bar')).toHaveCount(0);
      await expect(toast).toContainText('这台远程主机版本较旧');
      await expect(toast.getByRole('button', { name: '重新检查' })).toBeVisible();
      await toast.getByRole('button', { name: '重新检查' }).click();
      expect((await calls(page)).remoteRetry).toBe(1);

      await emitRemote(page, {
        phase: 'updating',
        serverVersion: '0.42.0',
        serverCommit: 'abc1234',
        appVersion: '0.43.0',
        targetVersion: '0.43.0',
        updaterState: 'downloading',
        percent: 45,
        reason: null,
      });
      await expect(page.locator('[data-sonner-toast]')).toHaveCount(1);
      await expect(toast).toContainText('正在把远程主机更新到 0.43.0（45%）');
      await expect(toast).not.toContainText('重新检查');
      await expect(toast.getByRole('button', { name: '重新检查' })).toHaveCount(0);
      await expect(page.getByTestId('remote-update-bar')).toHaveCount(0);

      const shot = testInfo.outputPath(`remote-update-toast-1440-${theme}.png`);
      await page.screenshot({ path: shot });
      await testInfo.attach(`remote-update-toast-1440-${theme}`, {
        path: shot,
        contentType: 'image/png',
      });
    });
  }

  test('closing a remote update toast suppresses repeats for the same state but not the next phase', async ({
    page,
  }) => {
    await fakeBridge(page, {
      phase: 'updating',
      serverVersion: '0.42.0',
      serverCommit: 'abc1234',
      appVersion: '0.43.0',
      targetVersion: '0.43.0',
      updaterState: 'downloading',
      percent: 45,
      reason: null,
    });
    await page.goto('/app?scenario=board-inbox');
    const toast = page.locator('[data-sonner-toast]').first();
    await expect(toast).toContainText('正在把远程主机更新到 0.43.0（45%）');
    await toast.locator('[data-close-button]').click();
    await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);

    await emitRemote(page, {
      phase: 'updating',
      serverVersion: '0.42.0',
      serverCommit: 'abc1234',
      appVersion: '0.43.0',
      targetVersion: '0.43.0',
      updaterState: 'downloading',
      percent: 46,
      reason: null,
    });
    await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);

    await emitRemote(page, {
      phase: 'restarting',
      serverVersion: '0.42.0',
      serverCommit: 'abc1234',
      appVersion: '0.43.0',
      targetVersion: '0.43.0',
      updaterState: 'restarting',
      percent: null,
      reason: null,
    });
    await expect(page.locator('[data-sonner-toast]')).toHaveCount(1);
    await expect(page.locator('[data-sonner-toast]').first()).toContainText('远程主机正在重启');
    await expect(page.getByTestId('remote-update-bar')).toHaveCount(0);
  });

  test('a closed remote failure toast comes back when the same failure recurs after a new attempt', async ({
    page,
  }) => {
    const offline = {
      phase: 'failed',
      serverVersion: '0.42.0',
      serverCommit: 'abc1234',
      appVersion: '0.43.0',
      targetVersion: '0.43.0',
      updaterState: 'failed',
      percent: null,
      reason: 'offline',
    };
    await fakeBridge(page, offline);
    await page.goto('/app?scenario=board-inbox');
    const failure = page.locator('[data-sonner-toast]').filter({ hasText: '远程主机无法连接更新服务' });
    await expect(failure).toHaveCount(1);
    await failure.locator('[data-close-button]').click();
    await expect(failure).toHaveCount(0);

    await emitRemote(page, {
      ...offline,
      phase: 'updating',
      updaterState: 'downloading',
      percent: 10,
      reason: null,
    });
    await expect(page.locator('[data-sonner-toast]').first()).toContainText('正在把远程主机更新到 0.43.0（10%）');

    await emitRemote(page, offline);
    await expect(failure).toHaveCount(1);
    await failure.getByRole('button', { name: '重试' }).click();
    expect((await calls(page)).remoteRetry).toBe(1);
  });

  test('remote update toast leaves the phone shell without a bottom bar on 390px', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await fakeBridge(page, {
      phase: 'old-server',
      serverVersion: null,
      serverCommit: null,
      appVersion: '0.43.0',
      targetVersion: '0.43.0',
      updaterState: 'unsupported',
      percent: null,
      reason: 'no-updater',
    });
    await page.goto('/app?scenario=board-inbox');

    await expect(page.getByTestId('remote-update-bar')).toHaveCount(0);
    const toast = page.locator('[data-sonner-toast]').first();
    await expect(toast).toContainText('这台远程主机版本较旧');
    await expect(page.locator('[data-slot="phone-tabs"]')).toBeVisible();
    await expect(page.locator('[data-testid="home-c"] .chief-composer')).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(overflow).toBe(false);

    const shot = testInfo.outputPath('remote-update-toast-390.png');
    await page.screenshot({ path: shot });
    await testInfo.attach('remote-update-toast-390', { path: shot, contentType: 'image/png' });
    await toast.getByRole('button', { name: '重新检查' }).click();
    expect((await calls(page)).remoteRetry).toBe(1);
  });
});

test('in the browser the footer shows the user account and has no update button', async ({ page }) => {
  await page.goto('/app?scenario=providers-fleet');
  const footer = page.getByTestId('sidebar-footer');
  await expect(footer.getByTestId('sidebar-settings')).toBeVisible();
  await expect(footer.getByTestId('sidebar-account').locator('span.truncate')).toHaveText('Xmon Dai');
  await expect(footer.getByTestId('sidebar-footer-brand')).toHaveCount(0);
  await expect(footer.getByTestId('desktop-update')).toHaveCount(0);
});
