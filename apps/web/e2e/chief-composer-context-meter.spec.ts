import { expect, test } from '@playwright/test';
import { AGENT, mockLive, THREAD } from './chief-home-mock';

test('the context meter sits inside the status pill before send in the composer, hides percent below 75%, and opens its reading', async ({
  page,
}) => {
  await page.goto('/app?scenario=chief-draft');
  const home = page.getByTestId('home-c');
  const composer = home.locator('.chief-composer');
  const pill = composer.getByTestId('composer-status-pill');
  const meter = composer.getByTestId('composer-context-meter');
  await expect(pill).toBeVisible();
  await expect(meter).toBeVisible();
  await expect(meter).toHaveAttribute('data-percent', '12');
  await expect(meter).toHaveAttribute('data-show-percent', 'false');
  await expect(composer.getByTestId('composer-context-percent')).toHaveCount(0);
  await expect(composer.getByTestId('composer-model-chip')).toHaveCount(0);
  const composerBox = await composer.boundingBox();
  expect(Math.round(composerBox?.height ?? 0)).toBeGreaterThanOrEqual(44);
  expect(Math.round(composerBox?.height ?? 0)).toBeLessThanOrEqual(48);
  const meterBox = await meter.boundingBox();
  const sendBox = await composer.getByTestId('chief-composer-send').boundingBox();
  expect(meterBox).not.toBeNull();
  expect(sendBox).not.toBeNull();
  expect((meterBox?.x ?? 0) + (meterBox?.width ?? 0)).toBeLessThanOrEqual((sendBox?.x ?? 0) + 1);

  await meter.click();
  const panel = page.getByTestId('context-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('context-panel-reading')).toHaveText('24K / 200K');
  await expect(panel.getByTestId('context-panel-compact')).toContainText('70K');
});

test('the context meter expands the percent readout at or above 75% and keeps full details in its popover', async ({
  page,
}) => {
  await mockLive(page, { threads: [THREAD], messages: [] }, (path, _route, json) => {
    if (path === '/api/teams/t1/chief') {
      return json({
        chief: {
          id: 'chief-u1-t1',
          userId: 'u1',
          teamId: 't1',
          agent: { agentId: 'agent-1' },
          lastTurnAt: null,
          createdAt: 0,
          tz: null,
        },
        agentActor: AGENT,
        context: { tokens: 164_000, contextWindow: 200_000, compactAt: 180_000 },
        watches: [],
        wakes: [],
      });
    }
    return undefined;
  });
  await page.goto('/app');
  const composer = page.getByTestId('home-c').locator('.chief-composer');
  const pill = composer.getByTestId('composer-status-pill');
  const meter = composer.getByTestId('composer-context-meter');
  await expect(pill).toBeVisible();
  await expect(meter).toHaveAttribute('data-percent', '82');
  await expect(meter).toHaveAttribute('data-show-percent', 'true');
  await expect(composer.getByTestId('composer-context-percent')).toHaveText('82%');
  await meter.click();
  const panel = page.getByTestId('context-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('context-panel-reading')).toHaveText('164K / 200K');
  await expect(panel.getByTestId('context-panel-compact')).toContainText('16K');
});

test('the narrow plus menu lists context above the model row', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/app?scenario=chief-draft');
  await page.getByTestId('composer-plus').click();
  const meter = page.getByTestId('composer-context-meter');
  await expect(meter).toBeVisible();
  await expect(meter.getByTestId('context-panel-reading')).toHaveText('24K / 200K');
  const meterBox = await meter.boundingBox();
  const modelBox = await page.getByTestId('composer-model-row').boundingBox();
  expect(meterBox).not.toBeNull();
  expect(modelBox).not.toBeNull();
  expect((meterBox?.y ?? 0) + (meterBox?.height ?? 0)).toBeLessThanOrEqual((modelBox?.y ?? 0) + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
