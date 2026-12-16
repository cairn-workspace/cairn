import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';

const LAB_URL = '/app?scenario=chief-delivery-lab';
const SHOT_DIR = process.env.DELIVERY_SHOT_DIR ?? '';

async function maybeShot(page: Page, name: string): Promise<void> {
  if (SHOT_DIR === '') return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOT_DIR, name), fullPage: false });
}

async function scrollBodyTo(page: Page, top: number): Promise<void> {
  await page.evaluate((y) => {
    const body = document.querySelector<HTMLElement>('[data-testid="chief-body"]');
    if (body !== null) body.scrollTop = y;
  }, top);
  await page.waitForTimeout(250);
}

async function scrollMessageIntoCenter(page: Page, messageId: string): Promise<void> {
  await page.evaluate(
    (id) => {
      const target = document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
      if (target !== null) target.scrollIntoView({ block: 'center' });
    },
    messageId,
  );
  await page.waitForTimeout(200);
}

async function measureExperimentA(page: Page) {
  return page.evaluate(() => {
    const body = document.querySelector<HTMLElement>('[data-testid="chief-body"]');
    const stream = document.querySelector<HTMLElement>('[data-testid="chief-stream"]');
    const anchors = [...document.querySelectorAll<HTMLElement>('[data-testid="chief-delivery-anchor"]')];
    const receipts = [...document.querySelectorAll<HTMLElement>('[data-testid="chief-ship-receipt"]')];
    const msgs = [...document.querySelectorAll<HTMLElement>('[data-testid="chief-msg"]')];
    const bodyRect = body?.getBoundingClientRect() ?? null;
    const visibleMsgs =
      bodyRect === null
        ? 0
        : msgs.filter((el) => {
            const rect = el.getBoundingClientRect();
            return rect.bottom > bodyRect.top + 8 && rect.top < bodyRect.bottom - 8;
          }).length;
    const anchorHeights = anchors.map((el) => el.getBoundingClientRect().height);
    const totalAnchorHeight = anchorHeights.reduce((sum, h) => sum + h, 0);
    return {
      anchorCount: anchors.length,
      avgAnchorHeight: anchors.length > 0 ? Math.round((totalAnchorHeight / anchors.length) * 10) / 10 : 0,
      totalAnchorHeight: Math.round(totalAnchorHeight),
      visibleMsgs,
      receiptCount: receipts.length,
      horizontalOverflow:
        (stream?.scrollWidth ?? 0) > (stream?.clientWidth ?? 0) + 1 ||
        document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    };
  });
}

async function measureViewportGeometry(page: Page) {
  return page.evaluate(() => {
    const composer = document.querySelector<HTMLElement>('[data-testid="chief-composer-block"]');
    const hint = document.querySelector<HTMLElement>('[data-testid="chief-pending-merge-hint"]');
    const body = document.querySelector<HTMLElement>('[data-testid="chief-body"]');
    const phoneTabs = document.querySelector<HTMLElement>('[data-slot="phone-tabs"]');
    const pendingRows = document.querySelectorAll('[data-testid="tasks-pending-merge-row"]').length;
    const bodyRect = body?.getBoundingClientRect() ?? null;
    const composerRect = composer?.getBoundingClientRect() ?? null;
    const hintRect = hint?.getBoundingClientRect() ?? null;
    const phoneTabsRect = phoneTabs?.getBoundingClientRect() ?? null;
    return {
      streamHeight: bodyRect !== null ? Math.round(bodyRect.height) : 0,
      composerTop: composerRect !== null ? Math.round(composerRect.top) : 0,
      hintHeight: hintRect !== null ? Math.round(hintRect.height) : 0,
      pendingRows,
      phoneTabsPresent: phoneTabsRect !== null,
      phoneTabsHeight: phoneTabsRect !== null ? Math.round(phoneTabsRect.height) : 0,
      composerOverlapsPhoneTabs:
        composerRect !== null && phoneTabsRect !== null
          ? composerRect.bottom > phoneTabsRect.top + 1
          : false,
      horizontalOverflow:
        document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    };
  });
}

test.describe('Coordinator delivery redesign', () => {
  test('renders all seven delivery shapes, keeps non-code/failure clean, and supports Option A single-click ship', async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${LAB_URL}&pane=tasks`);
    await expect(page.getByTestId('chief-stream')).toBeVisible();
    await expect(page.getByTestId('tasks-pending-merge')).toBeVisible();
    await expect(page.getByTestId('tasks-pending-merge-row')).toHaveCount(3);
    await expect(page.getByTestId('chief-composer-input')).toBeVisible();
    await expect(page.getByTestId('chief-stream').locator('textarea, input, [contenteditable]')).toHaveCount(0);

    await scrollBodyTo(page, 0);
    await scrollMessageIntoCenter(page, 'm-del-conclusion');
    const conclusionMsg = page.locator('[data-message-id="m-del-conclusion"]');
    await expect(conclusionMsg).toBeVisible();
    await expect(conclusionMsg.getByTestId('chief-ship-receipt')).toHaveCount(0);

    await scrollMessageIntoCenter(page, 'm-del-research');
    const researchMsg = page.locator('[data-message-id="m-del-research"]');
    await expect(researchMsg.getByTestId('md-table')).toBeVisible();
    await expect(researchMsg.getByTestId('chief-ship-receipt')).toHaveCount(0);

    await scrollMessageIntoCenter(page, 'm-del-ui');
    const uiMsg = page.locator('[data-message-id="m-del-ui"]');
    await expect(uiMsg.getByTestId('chat-image-compare')).toBeVisible();
    const compareImgs = uiMsg.getByTestId('chat-compare-image').locator('img');
    await expect(compareImgs).toHaveCount(2);
    for (const img of await compareImgs.all()) {
      await expect
        .poll(async () => img.evaluate((el: HTMLImageElement) => el.naturalWidth))
        .toBeGreaterThan(0);
    }
    const uiReceipt = uiMsg.getByTestId('chief-ship-receipt');
    await expect(uiReceipt).toHaveAttribute('data-todo-id', 't-del-ui');
    await expect(uiReceipt).toHaveAttribute('data-state', 'ready');
    expect(
      await uiReceipt.evaluate((el) => el.closest('p.chat-para') !== null && el.closest('[data-slot="message-bubble"]') !== null),
    ).toBe(true);
    expect(await page.getByTestId('chief-stream').innerText()).not.toMatch(/(?<!PR )#\d+/);

    await scrollMessageIntoCenter(page, 'm-del-perf');
    const stream = page.getByTestId('chief-stream');
    await expect(stream.getByTestId('chat-chart')).toBeVisible();
    const perfMsg = page.locator('[data-message-id="m-del-perf"]');
    const diffFold = perfMsg.getByTestId('diff-fold-block');
    await expect(diffFold).toHaveAttribute('data-open', 'false');
    await perfMsg.getByTestId('diff-fold-toggle').click();
    await expect(diffFold).toHaveAttribute('data-open', 'true');
    await expect(perfMsg.getByTestId('diff-fold-body')).toContainText('chief-delivery.ts');
    await expect(perfMsg.getByTestId('diff-fold-body')).toContainText('virtuoso-stream.tsx');
    await perfMsg.getByTestId('diff-fold-toggle').click();
    await expect(diffFold).toHaveAttribute('data-open', 'false');
    await expect(page.getByText('打回重改')).toHaveCount(0);

    await scrollMessageIntoCenter(page, 'm-del-proto');
    const protoMsg = page.locator('[data-message-id="m-del-proto"]');
    await expect(protoMsg.getByTestId('chief-ship-receipt')).toHaveCount(0);
    await protoMsg.getByTestId('chat-prototype-entry').click();
    await expect(page.getByTestId('artifact-html-preview')).toBeVisible();
    await page.getByRole('complementary', { name: '文件' }).getByRole('button', { name: '关闭' }).click();
    await page.getByTestId('drawer-toggle').click();
    await expect(page.getByTestId('tasks-pending-merge')).toBeVisible();

    await scrollMessageIntoCenter(page, 'm-del-shipped');
    const shippedReceipt = page
      .locator('[data-message-id="m-del-shipped"]')
      .getByTestId('chief-ship-receipt');
    await expect(shippedReceipt).toHaveAttribute('data-state', 'shipped');
    await expect(shippedReceipt).toContainText('已合入 main');
    await expect(shippedReceipt).toContainText('a4f92c1');
    await expect(shippedReceipt.getByTestId('chief-ship-button')).toHaveCount(0);

    await scrollMessageIntoCenter(page, 'm-del-pr');
    const prReceipt = page
      .locator('[data-message-id="m-del-pr"]')
      .getByTestId('chief-ship-receipt');
    await expect(prReceipt).toHaveAttribute('data-state', 'pull-request');
    await expect(prReceipt).toContainText('PR #418');
    await expect(prReceipt.getByTestId('chief-ship-button')).toHaveCount(0);

    await scrollMessageIntoCenter(page, 'm-del-mixed');
    const mixedMsg = page.locator('[data-message-id="m-del-mixed"]');
    const mixedReceipt = mixedMsg.getByTestId('chief-ship-receipt');
    await expect(mixedReceipt).toHaveAttribute('data-state', 'failed');
    await expect(mixedReceipt).toContainText('rebase conflict');
    await expect(mixedMsg.getByTestId('diff-glance')).toBeVisible();

    const failNotice = stream.getByTestId('chief-task-failure');
    await failNotice.scrollIntoViewIfNeeded();
    await expect(failNotice).toBeVisible();
    await expect(failNotice).toContainText('同步移动端 Playwright 视口基线');
    await expect(failNotice.getByTestId('chief-ship-receipt')).toHaveCount(0);
    await failNotice.getByTestId('failure-marker-detail').click();
    await expect(stream.getByTestId('chief-task-failure-raw')).toContainText('ERR_CONNECTION_TIMED_OUT');

    await mixedReceipt.getByTestId('chief-ship-button').click();
    await expect(mixedReceipt).toHaveAttribute('data-state', 'shipped', { timeout: 5000 });
    await expect(page.getByTestId('tasks-pending-merge-row')).toHaveCount(2);

    await scrollMessageIntoCenter(page, 'm-del-ui');
    await page
      .locator('[data-message-id="m-del-ui"]')
      .getByTestId('chief-ship-button')
      .click();
    await expect(
      page.locator('[data-message-id="m-del-ui"]').getByTestId('chief-ship-receipt'),
    ).toHaveAttribute('data-state', 'shipped', { timeout: 5000 });
    await expect(page.getByTestId('tasks-pending-merge-row')).toHaveCount(1);

    await scrollMessageIntoCenter(page, 'm-del-perf');
    await perfMsg.getByTestId('diff-fold-toggle').click();
    await expect(perfMsg.getByTestId('diff-fold-block')).toHaveAttribute('data-open', 'true');
    await maybeShot(page, 'detail-interactions-1440-light.png');
  });

  test('experiment A: compares unframed flow vs whisper task anchors across 1440px and 390px in light & dark', async ({
    page,
  }) => {
    const report: Record<string, unknown> = {};
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const viewport of [
        { width: 1440, height: 900, key: '1440' },
        { width: 390, height: 844, key: '390' },
      ]) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        for (const mode of ['unframed', 'anchor'] as const) {
          await page.goto(`${LAB_URL}&deliveryFlow=${mode}`);
          await expect(page.getByTestId('chief-stream')).toBeVisible();
          await scrollBodyTo(page, 0);
          await scrollMessageIntoCenter(page, 'm-del-ui');
          await expect(page.locator('[data-message-id="m-del-ui"]')).toBeVisible();
          await page.waitForTimeout(300);

          const metrics = await measureExperimentA(page);
          report[`${mode}-${viewport.key}-${scheme}`] = metrics;
          if (mode === 'unframed') {
            expect(metrics.anchorCount).toBe(0);
          } else {
            expect(metrics.anchorCount).toBeGreaterThan(0);
            expect(metrics.avgAnchorHeight).toBeLessThanOrEqual(28);
          }
          expect(metrics.horizontalOverflow).toBe(false);

          if (viewport.key === '1440' || mode === 'anchor' || scheme === 'light') {
            await maybeShot(page, `exp-a-${mode}-${viewport.key}-${scheme}.png`);
          }
        }
      }
    }
    console.log('EXPERIMENT_A_METRICS:', JSON.stringify(report));
  });

  test('experiment B: compares right-hand panel pending merge overview + jump-back vs inline single-line hint', async ({
    page,
  }) => {
    const report: Record<string, unknown> = {};
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${LAB_URL}&mergeNav=panel&pane=tasks`);
      await expect(page.getByTestId('tasks-pending-merge')).toBeVisible();
      await expect(page.getByTestId('chief-pending-merge-hint')).toHaveCount(0);
      await expect(page.getByTestId('tasks-pending-merge-row')).toHaveCount(3);
      await page
        .locator('[data-testid="tasks-pending-merge-row"][data-todo-id="t-del-ui"]')
        .getByTestId('tasks-pending-merge-jump')
        .click();
      await expect(page.locator('[data-message-id="m-del-ui"]')).toBeVisible();
      await page.waitForTimeout(300);
      report[`panel-1440-${scheme}`] = {
        ...(await measureViewportGeometry(page)),
        clicksToReachOldest: 1,
        jumpKeptSidePanelOpen: await page.getByTestId('tasks-pending-merge').isVisible(),
      };
      await maybeShot(page, `exp-b-panel-1440-${scheme}.png`);

      await page.goto(`${LAB_URL}&mergeNav=inline`);
      await expect(page.getByTestId('chief-pending-merge-hint')).toBeVisible();
      const inlineHint = page.getByTestId('chief-pending-merge-hint');
      await expect(inlineHint).toContainText('3 项待合并');
      await expect(inlineHint).toContainText('1/3');
      await inlineHint.getByTestId('pending-merge-inline-jump').click();
      await expect(inlineHint).toContainText('2/3');
      await inlineHint.getByTestId('pending-merge-inline-jump').click();
      await expect(inlineHint).toContainText('3/3');
      await inlineHint.getByTestId('pending-merge-inline-jump').click();
      await expect(page.locator('[data-message-id="m-del-ui"]')).toBeVisible();
      await page.waitForTimeout(300);
      report[`inline-1440-${scheme}`] = {
        ...(await measureViewportGeometry(page)),
        clicksToReachOldest: 3,
      };
      await maybeShot(page, `exp-b-inline-1440-${scheme}.png`);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${LAB_URL}&mergeNav=panel`);
      await expect(page.locator('[data-slot="phone-tabs"]')).toBeVisible();
      await page.getByTestId('phone-tab-tasks').click();
      await expect(page.getByTestId('tasks-pending-merge')).toBeVisible();
      await page.waitForTimeout(250);
      report[`panel-open-390-${scheme}`] = await measureViewportGeometry(page);
      await maybeShot(page, `exp-b-panel-390-${scheme}.png`);
      await page
        .locator('[data-testid="tasks-pending-merge-row"][data-todo-id="t-del-ui"]')
        .getByTestId('tasks-pending-merge-jump')
        .click();
      await expect(page.locator('[data-message-id="m-del-ui"]')).toBeVisible();
      await expect(page.getByTestId('tasks-pending-merge')).toHaveCount(0);

      await page.goto(`${LAB_URL}&mergeNav=inline`);
      await expect(page.getByTestId('chief-pending-merge-hint')).toBeVisible();
      await page.waitForTimeout(250);
      const inline390 = await measureViewportGeometry(page);
      expect(inline390.phoneTabsPresent).toBe(true);
      expect(inline390.composerOverlapsPhoneTabs).toBe(false);
      expect(inline390.horizontalOverflow).toBe(false);
      report[`inline-390-${scheme}`] = inline390;
      await maybeShot(page, `exp-b-inline-390-${scheme}.png`);
    }
    console.log('EXPERIMENT_B_METRICS:', JSON.stringify(report));
  });
});
