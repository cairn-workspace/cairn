import { expect, test } from '@playwright/test';
import { avatarTint } from '../src/lib/avatar-tint.js';
import { pressAndExpect } from './helpers.js';

const USER_NAME = 'Alice Chen';
const INITIAL = '[data-slot="avatar-initial"]';

test('no avatar surface reaches a third-party avatar host', async ({ page }) => {
  const hits: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('api.dicebear.com')) hits.push(request.url());
  });
  await page.goto('/app/account?scenario=01');
  await expect(page.locator('.account-avatar').locator(INITIAL)).toBeVisible();
  await page.goto('/app?scenario=chief-md');
  await expect(page.getByTestId('chief-reply').first()).toBeVisible();
  expect(hits).toEqual([]);
});

test('search drops agent rows', async ({ page }) => {
  await page.goto('/app?scenario=01');
  await expect(page.locator('[data-slot="sidebar-nav-row"]').first()).toBeVisible();
  const searchPanel = page.getByRole('dialog', { name: '搜索' });
  await pressAndExpect(page, 'Meta+k', searchPanel);
  await page.keyboard.type('r3-builder');
  await expect(searchPanel.locator('[data-row-kind="agent"]')).toHaveCount(0);
});

// OAR vNext retired the task transcript (.chat-row--agent / .chat-row--user);
// the Coordinator bubble face is covered by the remaining avatar cases.
test('account head shows the initial on the seeded tint', async ({ page }) => {
  await page.goto('/app/account?scenario=13');
  const head = page.locator('.account-avatar').locator(INITIAL);
  await expect(head).toHaveText(USER_NAME.charAt(0));
  await expect(head).toHaveAttribute('style', new RegExp(avatarTint(USER_NAME)));
  await expect(head).toHaveCSS('font-size', '24px');
  await expect(page.locator('.account-avatar img')).toHaveCount(0);
});

for (const theme of ['light', 'dark'] as const) {
  test(`the tint is a pale wash of the person's colour in ${theme}`, async ({ page }) => {
    await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), theme);
    await page.goto('/app/account?scenario=13');
    const head = page.locator('.account-avatar').locator(INITIAL);
    await expect(head).toBeVisible();
    const alpha = await head.evaluate((node) => {
      const parts = getComputedStyle(node).backgroundColor.match(/[\d.]+/g) ?? [];
      return Number(parts.at(-1));
    });
    expect(alpha).toBeCloseTo(theme === 'light' ? 0.15 : 0.26, 2);
  });
}

test('the 12px avatar is a colour dot with no letter', async ({ page }) => {
  await page.goto('/design.html?only=seeded-avatar');
  const dot = page.locator('[data-gallery-only]').locator(INITIAL).first();
  await expect(dot).toBeVisible();
  await expect(dot).toHaveCSS('font-size', '0px');
  expect((await dot.boundingBox())?.width).toBe(12);
});

// The retired task side-panel live-row is gone; Coordinator typing dots are
// covered by the live-stream cases below.
test('the unbound chief reply carries no face and no avatar column', async ({ page }) => {
  await page.goto('/app?scenario=114');
  const reply = page.getByTestId('chief-stream').getByTestId('chief-msg');
  await expect(reply.first()).toBeVisible();
  await expect(reply.locator('> svg')).toHaveCount(0);
  await expect(reply.locator('> img, > span > img')).toHaveCount(0);
});

test('the Coordinator shows the animated Cairn logo loader under the reply it is still typing, finished ones carry none', async ({
  page,
}) => {
  await page.goto('/app?scenario=chief-md');
  const replies = page.getByTestId('chief-stream').getByTestId('chief-msg');
  await expect(replies.last().getByTestId('logo-loader')).toHaveCount(1);
  const frames = replies.last().getByTestId('logo-loader-frames');
  await expect(frames).toHaveCount(1);
  await expect(frames.locator('.frame-strip-row')).toHaveCount(3);
  await expect(frames.locator('.frame-strip-row').first()).toHaveCSS(
    'animation-name',
    /^frame-strip-\d+$/,
  );
  await expect(replies.first().getByTestId('typing-dots')).toHaveCount(0);
});

test('the logo loader stands still when the user prefers reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/app?scenario=chief-md');
  const loader = page.getByTestId('logo-loader').first();
  await expect(loader).toBeVisible();
  await expect(loader.getByTestId('logo-loader-frames')).toBeHidden();
});
