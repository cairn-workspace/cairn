import { expect, type Page, test } from '@playwright/test';
import { HISTORY, mockLive, TASK, THREAD } from './chief-home-mock';
import { caretOf, expectDraft } from './plain-field';

const LAST_REPLY = '这条和 #9 是同一处，已经补给它了。';

const composer = (page: Page) =>
  page.getByTestId('home-c').getByTestId('chief-composer-input').first();

async function openThread(page: Page) {
  await mockLive(page, { threads: [THREAD], messages: [...HISTORY] }, (path, _route, json) =>
    path === '/api/todos/todo-1' ? json(TASK) : undefined,
  );
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto('/app');
  await expect(page.getByTestId('home-c').getByTestId('chief-stream')).toContainText(LAST_REPLY);
}

async function blankPoint(page: Page): Promise<{ x: number; y: number }> {
  const point = await page.getByTestId('home-c').getByTestId('chief-body').evaluate((body) => {
    const box = body.getBoundingClientRect();
    const blank = (el: Element | null) =>
      el !== null &&
      body.contains(el) &&
      el.closest('a, button, input, textarea, [contenteditable], [role="button"], pre, code, img, svg') ===
        null &&
      getComputedStyle(el).cursor !== 'pointer' &&
      ![...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
    for (let y = box.top + 24; y < box.bottom - 24; y += 8) {
      const x = box.right - 48;
      if (blank(document.elementFromPoint(x, y))) return { x, y };
    }
    return null;
  });
  if (point === null) throw new Error('no blank space in the thread');
  return point;
}

test('a click on blank thread space puts focus back in the composer, at the caret it left', async ({ page }) => {
  await openThread(page);
  await composer(page).click();
  await page.keyboard.type('abc');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Tab');
  await expect(composer(page)).not.toBeFocused();

  const { x, y } = await blankPoint(page);
  await page.mouse.click(x, y);

  await expect(composer(page)).toBeFocused();
  expect(await caretOf(composer(page))).toBe(1);
  await page.keyboard.type('X');
  await expectDraft(composer(page)).toBe('aXbc');
});

test('a click on message text puts focus back in the composer, so typing goes there', async ({ page }) => {
  await openThread(page);
  await composer(page).click();
  await page.keyboard.press('Tab');
  await expect(composer(page)).not.toBeFocused();

  await page.getByText(LAST_REPLY).click();

  await expect(composer(page)).toBeFocused();
  await page.keyboard.type('X');
  await expectDraft(composer(page)).toBe('X');
});

test('a double click on a reply still selects a word there', async ({ page }) => {
  await openThread(page);
  await page.getByText(LAST_REPLY).dblclick();

  const selected = await page.evaluate(() => String(document.getSelection()));
  expect(selected.length).toBeGreaterThan(0);
  expect(LAST_REPLY).toContain(selected);
  await expectDraft(composer(page)).toBe('');
});
