import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';

const SHOT_DIR = process.env.SWARM_SHOT_DIR ?? '';

async function maybeShot(page: Page, name: string) {
  if (SHOT_DIR === '') return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOT_DIR, name), animations: 'disabled' });
}

async function openSwarmScenario(
  page: Page,
  scenario: 'chief-swarm-board' | 'chief-swarm-board-empty',
  opts: { theme: 'light' | 'dark'; width: number; height: number },
) {
  await page.setViewportSize({ width: opts.width, height: opts.height });
  await page.emulateMedia({ colorScheme: opts.theme });
  await page.addInitScript((theme) => {
    window.localStorage.setItem('cairn-theme', theme);
    window.localStorage.setItem('cairn-locale', 'zh');
  }, opts.theme);
  await page.goto(`/app?scenario=${scenario}`);
  await expect(page.getByTestId('chief-stream')).toBeVisible();
  await expect(page.getByTestId('swarm-capsule').first()).toBeVisible();
}

test('collapsed Swarm Capsules keep main chat minimal, open Swarm Board, preview lightbox, and post mid-run mention', async ({
  page,
}) => {
  await openSwarmScenario(page, 'chief-swarm-board', { theme: 'light', width: 1440, height: 900 });

  const capsules = page.getByTestId('swarm-capsule');
  await expect(capsules).toHaveCount(3);
  await expect(capsules.nth(0)).toContainText('打回重修 #2');
  await expect(capsules.nth(1)).toContainText('独立复核中');
  await expect(capsules.nth(2)).toContainText('复核通过');
  await expect(page.getByTestId('swarm-capsule-roster')).toHaveCount(0);
  await expect(page.getByTestId('chief-stream')).not.toContainText('第 1 轮复核未通过');

  await maybeShot(page, '01-chief-capsules-1440-light.png');

  await capsules.first().getByTestId('swarm-capsule-toggle').click();
  await expect(capsules.first().getByTestId('swarm-capsule-roster')).toBeVisible();
  await expect(capsules.first().getByTestId('swarm-capsule-roster')).toContainText('编写者');
  await expect(capsules.first().getByTestId('swarm-capsule-roster')).toContainText('复核者');
  await expect(capsules.first().getByTestId('swarm-capsule-roster')).toContainText('只读');

  await capsules.first().getByTestId('swarm-capsule-open-board').click();
  await expect(page).toHaveURL(/[?&]pane=tasks/);
  await expect(page).toHaveURL(/[?&]board=1/);

  const panel = page.getByTestId('swarm-board-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('swarm-board-stage')).toContainText('打回重修 #2');
  await expect(panel.getByTestId('swarm-member-pill')).toHaveCount(3);
  await expect(panel.getByTestId('swarm-board-message')).toHaveCount(5);
  await expect(panel.getByTestId('swarm-board-seq').first()).toHaveText('#1');
  await expect(panel.getByTestId('swarm-board-seq').last()).toHaveText('#5');

  await maybeShot(page, '02-board-drawer-1440-light.png');

  await panel.getByTestId('swarm-board-attachment-image').first().click();
  const lightbox = page.getByRole('dialog');
  await expect(lightbox).toBeVisible();
  await maybeShot(page, '03-board-lightbox-1440-light.png');
  await page.keyboard.press('Escape');
  await expect(lightbox).toHaveCount(0);

  await panel.getByTestId('swarm-member-pill').nth(1).click();
  const input = panel.getByTestId('swarm-composer-input');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('@verifier ');
  await input.fill('@verifier 请重点确认 390px 移动端的折行效果');
  await panel.getByTestId('swarm-composer-send').click();

  await expect(panel.getByTestId('swarm-board-message')).toHaveCount(6);
  await expect(panel.getByTestId('swarm-board-seq').last()).toHaveText('#6');
  await expect(panel.getByTestId('swarm-board-message').last()).toContainText('请重点确认 390px');
  await expect(capsules.first()).toContainText('独立复核中');
  await expect(capsules.first()).toContainText('6 条黑板');

  await maybeShot(page, '04-board-post-mention-1440-light.png');
});

test('dark theme renders Swarm Capsule and Swarm Board with clean surface contrast', async ({
  page,
}) => {
  await openSwarmScenario(page, 'chief-swarm-board', { theme: 'dark', width: 1440, height: 900 });
  await page.getByTestId('swarm-capsule').first().getByTestId('swarm-capsule-open-board').click();
  const panel = page.getByTestId('swarm-board-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('swarm-board-message')).toHaveCount(5);

  await maybeShot(page, '05-board-drawer-1440-dark.png');
});

test('390px mobile viewport keeps zero horizontal overflow across capsule and Swarm Board in light and dark', async ({
  page,
}) => {
  await openSwarmScenario(page, 'chief-swarm-board', { theme: 'light', width: 390, height: 844 });
  const chatOverflowLight = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(chatOverflowLight).toBeLessThanOrEqual(0);
  await maybeShot(page, '06-chief-capsules-390-light.png');

  await page.getByTestId('swarm-capsule').first().getByTestId('swarm-capsule-open-board').click();
  await expect(page.getByTestId('swarm-board-panel')).toBeVisible();
  const boardOverflowLight = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(boardOverflowLight).toBeLessThanOrEqual(0);
  await maybeShot(page, '07-board-drawer-390-light.png');

  await openSwarmScenario(page, 'chief-swarm-board', { theme: 'dark', width: 390, height: 844 });
  await page.getByTestId('swarm-capsule').first().getByTestId('swarm-capsule-open-board').click();
  await expect(page.getByTestId('swarm-board-panel')).toBeVisible();
  const boardOverflowDark = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(boardOverflowDark).toBeLessThanOrEqual(0);
  await maybeShot(page, '08-board-drawer-390-dark.png');
});

test('empty board scenario renders EmptyState cleanly', async ({ page }) => {
  await openSwarmScenario(page, 'chief-swarm-board-empty', {
    theme: 'light',
    width: 1440,
    height: 900,
  });
  await page.getByTestId('swarm-capsule').first().getByTestId('swarm-capsule-open-board').click();
  const panel = page.getByTestId('swarm-board-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('swarm-board-empty')).toBeVisible();
  await expect(panel.getByTestId('swarm-board-empty')).toContainText('暂无黑板动态');
  await maybeShot(page, '09-board-empty-1440-light.png');
});
