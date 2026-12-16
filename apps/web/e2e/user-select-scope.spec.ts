import { expect, type Locator, type Page, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock';

async function computedUserSelect(locator: Locator): Promise<string> {
  return locator.first().evaluate((el) => getComputedStyle(el).userSelect);
}

async function readSelectedOrQuotedText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const live = (window.getSelection()?.toString() ?? '').trim();
    if (live !== '') return live;
    const highlight = CSS.highlights?.get('cairn-quote');
    if (highlight === undefined) return '';
    return [...highlight]
      .map((range) => (range instanceof Range ? range.toString() : ''))
      .join('')
      .trim();
  });
}

async function copyActiveSelection(page: Page): Promise<string> {
  return page.evaluate(() => {
    const live = (window.getSelection()?.toString() ?? '').trim();
    if (live !== '') return live;
    const target = document.activeElement;
    if (!(target instanceof HTMLElement)) return '';
    const data = new DataTransfer();
    const event = new ClipboardEvent('copy', {
      bubbles: true,
      cancelable: true,
      clipboardData: data,
    });
    target.dispatchEvent(event);
    return data.getData('text/plain').trim();
  });
}

async function clearSelection(page: Page): Promise<void> {
  if ((await page.getByTestId('selection-quote-box').count()) > 0) {
    await page.keyboard.press('Escape');
  }
  await page.evaluate(() => {
    window.getSelection()?.removeAllRanges();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
}

async function dragAcross(page: Page, locator: Locator): Promise<string> {
  await clearSelection(page);
  await locator.first().scrollIntoViewIfNeeded();
  const points = await locator.first().evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = [...range.getClientRects()].filter((r) => r.width > 2 && r.height > 2);
    if (rects.length > 0) {
      const first = rects[0];
      const last = rects[rects.length - 1];
      return {
        startX: first.left + 1,
        startY: first.top + first.height / 2,
        endX: last.right - 1,
        endY: last.top + last.height / 2,
      };
    }
    const box = el.getBoundingClientRect();
    const inset = Math.min(4, Math.max(1, box.width / 8));
    return {
      startX: box.left + inset,
      startY: box.top + box.height / 2,
      endX: box.right - inset,
      endY: box.top + box.height / 2,
    };
  });
  await page.mouse.move(points.startX, points.startY);
  await page.mouse.down();
  await page.mouse.move(points.endX, points.endY, { steps: 6 });
  await page.mouse.up();
  return readSelectedOrQuotedText(page);
}

test('C40: desktop chat, sidebar and tasks drawer keep chrome unselectable while messages, code and inputs stay selectable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/app?scenario=home-c&pane=tasks');
  const stream = page.getByTestId('chief-stream');
  await expect(stream).toBeVisible();

  expect(await computedUserSelect(page.locator('body'))).toBe('none');
  expect(await computedUserSelect(page.locator('.board-sidebar'))).toBe('none');
  expect(await computedUserSelect(page.getByTestId('chief-task-ref'))).toBe('none');
  expect(await computedUserSelect(page.getByTestId('chief-question-option-0-0'))).toBe('none');
  expect(await computedUserSelect(page.getByTestId('chief-composer-placeholder'))).toBe('none');

  expect(await computedUserSelect(page.getByTestId('chief-bubble'))).toBe('text');
  expect(await computedUserSelect(page.locator('[data-slot="reply-bubble"]'))).toBe('text');
  expect(
    await computedUserSelect(page.locator('[data-testid="chief-question-text"] .chat-md-block')),
  ).toBe('text');
  expect(await computedUserSelect(page.getByTestId('chief-composer-input'))).toBe('text');
  expect(await computedUserSelect(page.getByTestId('chief-question-other-0'))).toBe('text');

  expect(await dragAcross(page, page.locator('.board-sidebar').getByText('项目列表'))).toBe('');
  expect(await dragAcross(page, page.locator('aside.side-panel').getByText('待你回答'))).toBe('');
  expect(await dragAcross(page, page.getByTestId('chief-bubble'))).toContain('orb canary');
  expect(await copyActiveSelection(page)).toContain('orb canary');
  expect(await dragAcross(page, page.locator('[data-slot="reply-bubble"]'))).toContain(
    'round 7 is running',
  );
  expect(await copyActiveSelection(page)).toContain('round 7 is running');

  await clearSelection(page);
  await page.keyboard.press('ControlOrMeta+a');
  const pageSelection = await page.evaluate(() => (window.getSelection()?.toString() ?? '').trim());
  expect(pageSelection).not.toContain('项目列表');
  expect(pageSelection).not.toContain('待你回答');
  expect(pageSelection).not.toContain('进行中');
  expect(pageSelection).not.toContain('给 Coordinator 发消息');

  const composer = page.getByTestId('home-c').getByTestId('chief-composer-input');
  await composer.click();
  await composer.fill('hello cairn');
  await page.keyboard.press('ControlOrMeta+a');
  const composerSelected = await page.evaluate(() => window.getSelection()?.toString() ?? '');
  expect(composerSelected).toBe('hello cairn');
});

test('C40: code blocks allow selecting code text while keeping the header language bar unselectable', async ({
  page,
}) => {
  const state = {
    threads: [THREAD],
    messages: [
      { id: 'u1', role: 'user', content: '给我一段示例', createdAt: 10 },
      {
        id: 'a1',
        role: 'assistant',
        content: '看这段代码：\n\n```ts\nexport const answer = 42;\n```',
        createdAt: 20,
      },
    ],
  };
  await mockLive(page, state);
  await page.goto('/app');
  await expect(page.getByTestId('md-code')).toBeVisible();

  expect(await computedUserSelect(page.getByTestId('md-code-lang'))).toBe('none');
  expect(await computedUserSelect(page.getByTestId('md-code'))).toBe('text');
  expect(await dragAcross(page, page.getByTestId('md-code-lang'))).toBe('');
  expect(await dragAcross(page, page.getByTestId('md-code'))).toContain('export const answer');
  expect(await copyActiveSelection(page)).toContain('export const answer');
});

test('C40: desktop settings dialog chrome is unselectable', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/app/settings/account?scenario=providers-fleet');
  const dialog = page.getByRole('dialog', { name: '设置' });
  await expect(dialog).toBeVisible();

  const navItem = dialog.locator('[data-settings-section="account"]');
  expect(await computedUserSelect(navItem)).toBe('none');
  expect(await dragAcross(page, navItem)).toBe('');

  await clearSelection(page);
  await page.keyboard.press('ControlOrMeta+a');
  const selected = await page.evaluate(() => (window.getSelection()?.toString() ?? '').trim());
  expect(selected).toBe('');
});

test('C40: mobile chat chrome and bottom tabs stay unselectable while message bubbles remain selectable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/app?scenario=home-c');
  await expect(page.getByTestId('chief-stream')).toBeVisible();

  const tabBar = page.getByRole('navigation').last();
  expect(await computedUserSelect(tabBar)).toBe('none');
  expect(await dragAcross(page, page.getByTestId('chief-bubble'))).toContain('cairn');

  await clearSelection(page);
  await page.keyboard.press('ControlOrMeta+a');
  const selected = await page.evaluate(() => (window.getSelection()?.toString() ?? '').trim());
  expect(selected).not.toContain('对话');
  expect(selected).not.toContain('详情');
  expect(selected).not.toContain('电脑');
  expect(selected).not.toContain('高级');
  expect(selected).not.toContain('给 Coordinator 发消息');
});

test('C40: run logs keep ledger and step chrome unselectable while inspector logs, facts and stream stay selectable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/app?scenario=run-trace&trace=1&run=turn-b');
  const view = page.getByTestId('run-trace-view');
  await expect(view).toBeVisible();

  const runRowButton = view.locator('[data-run-row="turn-b"] button').first();
  const stepButton = view.locator('[data-run-item="call_write"] button').first();
  const filterTab = view.getByTestId('trace-filter-all');
  expect(await computedUserSelect(runRowButton)).toBe('none');
  expect(await computedUserSelect(stepButton)).toBe('none');
  expect(await computedUserSelect(filterTab)).toBe('none');
  expect(await dragAcross(page, runRowButton)).toBe('');

  const inspector = view.getByTestId('run-trace-inspector');
  const errorPre = inspector.locator('pre').first();
  await expect(errorPre).toContainText('ENOSPC: no space left on device, write');
  expect(await computedUserSelect(errorPre)).toBe('text');
  expect(await dragAcross(page, errorPre)).toContain('ENOSPC');

  await view.locator('[data-run-row="turn-w"] button').first().click();
  await expect(page).toHaveURL(/run=turn-w/);
  const modelStepBtn = view.locator('[data-run-item="model-turn-w-1"] button').first();
  await modelStepBtn.click();
  await expect(modelStepBtn).toHaveAttribute('aria-current', 'true');
  const modelValue = inspector.locator('dd').filter({ hasText: 'claude-sonnet-5' }).first();
  await expect(modelValue).toBeVisible();
  await expect(modelValue).toHaveCSS('user-select', 'text');
  expect(await dragAcross(page, modelValue)).toContain('claude-sonnet-5');
  await expect(inspector.locator('dt').first()).toHaveCSS('user-select', 'none');

  await view.getByTestId('run-trace-mode-stream').click();
  const stream = view.getByTestId('run-trace-stream');
  await expect(stream).toBeVisible();
  const streamBubble = stream.locator('[data-slot="message-bubble"]').first();
  await expect(streamBubble).toBeVisible();
  expect(await computedUserSelect(streamBubble)).toBe('text');
});
