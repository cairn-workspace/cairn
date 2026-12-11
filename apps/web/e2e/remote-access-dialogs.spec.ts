import { expect, type Page, test } from '@playwright/test';
import { mockLive } from './chief-home-mock';

const ENV = 'env-remote-1';

async function openRemote(page: Page, passwordSet: boolean) {
  await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    const method = route.request().method();
    if (path === '/api/remote/routes')
      return json({ routes: [{ kind: 'lan', url: 'http://10.0.0.5:8787' }], environmentId: ENV });
    if (path === '/api/remote/devices') return json([]);
    if (path === '/api/remote/pairing' && method === 'POST')
      return json({ code: 'pair-code-1', expiresAt: Date.now() + 300_000, environmentId: ENV }, 201);
    if (path === '/api/remote/pairing') return json([]);
    if (path === '/api/remote/sign-in-password' && method === 'GET')
      return json({ available: true, set: passwordSet });
    if (path.startsWith('/api/remote/')) return json({ error: 'not found' }, 404);
  });
  await page.goto('/app/settings/remote');
}

test('the pairing QR has no inner corner that fights its frame', async ({ page }) => {
  await openRemote(page, false);
  await page.getByTestId('pair-new-device').click();
  const qr = page.getByRole('dialog', { name: '配对新设备' }).getByTestId('pair-qr');
  await expect(qr).toBeVisible();
  // The nearest painted, rounded box around the QR: either its corner is far from the QR's, or the QR's corner is the
  // frame's minus the inset (concentric).
  const mismatch = await qr.evaluate((el) => {
    const own = el.getBoundingClientRect();
    const ownRadius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
    for (let parent = el.parentElement; parent !== null; parent = parent.parentElement) {
      const cs = getComputedStyle(parent);
      const radius = parseFloat(cs.borderTopLeftRadius) || 0;
      const painted =
        !/rgba\(0, 0, 0, 0\)|transparent/.test(cs.backgroundColor) || parseFloat(cs.borderTopWidth) > 0;
      if (!painted || radius === 0) continue;
      const box = parent.getBoundingClientRect();
      const inset = Math.min(own.left - box.left, own.top - box.top);
      if (inset >= radius) return null;
      const want = Math.max(0, radius - inset);
      return Math.abs(want - ownRadius) > 2 ? { radius, inset, ownRadius } : null;
    }
    return null;
  });
  expect(mismatch).toBeNull();
});

test('a first password is set under a labelled field', async ({ page }) => {
  await openRemote(page, false);
  await expect(page.getByTestId('sign-in-password-open')).toHaveText('设置密码');
  await page.getByTestId('sign-in-password-open').click();
  const dialog = page.getByRole('dialog', { name: '设置登录密码' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('登录密码', { exact: true })).toBeFocused();
  await expect(dialog.locator('label')).toHaveText('登录密码');
  await expect(dialog).toContainText('至少 8 个字符');
});

test('a password that is already set is changed, not set again', async ({ page }) => {
  await openRemote(page, true);
  await expect(page.getByTestId('sign-in-password-open')).toHaveText('更改密码');
  await page.getByTestId('sign-in-password-open').click();
  const dialog = page.getByRole('dialog', { name: '更改登录密码' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('label')).toHaveText('新密码');
  await expect(dialog.getByLabel('新密码', { exact: true })).toBeFocused();
});
