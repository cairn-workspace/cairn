import { expect, type Page, type Route, test } from '@playwright/test';
import { HISTORY, mockLive, TASK, THREAD } from './chief-home-mock';
import { decodePng } from './png';
import { expectDraft } from './plain-field';

const LAST_REPLY = '这条和 #9 是同一处，已经补给它了。';
const OWN = '顺便把空列的提示也改一下';

type Json = (body: unknown, status?: number) => Promise<void>;

async function openChat(
  page: Page,
  extra?: (path: string, route: Route, json: Json) => Promise<void> | undefined,
) {
  const state = { threads: [THREAD], messages: [...HISTORY] };
  const sent = await mockLive(page, state, (path, route, json) =>
    path === '/api/todos/todo-1' ? json(TASK) : extra?.(path, route, json),
  );
  await page.goto('/app');
  const stream = page.getByTestId('home-c').getByTestId('chief-stream');
  await expect(stream).toContainText(LAST_REPLY);
  return { sent, stream };
}

async function dragSelect(page: Page, sourceId: string) {
  const source = page.locator(`[data-reply-source="${sourceId}"]`);
  const bubble = source.locator('[data-slot="reply-bubble"]').first();
  const target = (await bubble.count()) > 0 ? bubble : source;
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (box === null) throw new Error('no box');
  await page.mouse.move(box.x + 4, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
}

async function touchSelect(page: Page, sourceId: string) {
  const source = page.locator(`[data-reply-source="${sourceId}"]`);
  const bubble = source.locator('[data-slot="reply-bubble"]').first();
  const target = (await bubble.count()) > 0 ? bubble : source;
  await target.scrollIntoViewIfNeeded();
  await target.evaluate((el) => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch' }));
  });
}

test('selecting a reply shows only the learning hint; Enter stages the quote and focuses the composer with no popup box', async ({
  page,
}) => {
  const { sent } = await openChat(page);
  await dragSelect(page, 'm6');

  const hint = page.getByTestId('selection-quote-hint');
  await expect(hint).toBeVisible();
  await expect(hint).toHaveAttribute('data-source', 'm6');
  await expect(hint).toContainText('↵');
  await expect(hint).toContainText('引用');
  await expect(hint).toContainText('发送');
  await expect(page.getByTestId('selection-quote')).toHaveCount(0);
  await expect(page.getByTestId('selection-quote-box')).toHaveCount(0);
  await expect(page.getByTestId('selection-quote-input')).toHaveCount(0);

  await page.keyboard.press('Enter');
  await expect(hint).toHaveCount(0);
  await expect(page.getByTestId('composer-quote-text')).toHaveText(LAST_REPLY);
  const composer = page.getByTestId('home-c').getByTestId('chief-composer-input');
  await expect(composer).toBeFocused();
  await composer.fill('拖拽的 e2e 也补上');
  await composer.press('Enter');

  await expect
    .poll(() => sent.at(-1))
    .toBe(`<!-- reply source=m6 -->\n> ${LAST_REPLY}\n\n拖拽的 e2e 也补上`);
});

test('Cmd/Ctrl+Enter sends the selected quote immediately and leaves staged quotes and composer draft untouched', async ({
  page,
}) => {
  const { sent, stream } = await openChat(page);
  const composer = page.getByTestId('home-c').getByTestId('chief-composer-input');
  await composer.fill('还在写的草稿');

  await dragSelect(page, 'm6');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('composer-quote-text')).toHaveText(LAST_REPLY);
  await expectDraft(composer).toBe('还在写的草稿');

  await dragSelect(page, 'm4');
  await page.keyboard.press('ControlOrMeta+Enter');

  await expect.poll(() => sent.at(-1)).toBe(`<!-- reply source=m4 -->\n> ${OWN}`);
  await expect(page.getByTestId('composer-quote-text')).toHaveText(LAST_REPLY);
  await expectDraft(composer).toBe('还在写的草稿');
  const bubble = stream.getByTestId('chief-bubble').last();
  await expect(bubble.getByTestId('reply-quote')).toHaveText(OWN);
});

test('learning hint disappears permanently on this device after two keyboard quotes', async ({
  page,
}) => {
  await openChat(page);

  await dragSelect(page, 'm6');
  await expect(page.getByTestId('selection-quote-hint')).toBeVisible();
  await page.keyboard.press('Enter');

  await dragSelect(page, 'm4');
  await expect(page.getByTestId('selection-quote-hint')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+Enter');

  await dragSelect(page, 'm6');
  await page.waitForTimeout(300);
  await expect(page.getByTestId('selection-quote-hint')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('composer-quote')).toHaveCount(2);

  await page.reload();
  await expect(page.getByTestId('home-c').getByTestId('chief-stream')).toContainText(LAST_REPLY);
  await dragSelect(page, 'm6');
  await page.waitForTimeout(300);
  await expect(page.getByTestId('selection-quote-hint')).toHaveCount(0);
});

test('learning hint disappears permanently on this device after showing three times', async ({
  page,
}) => {
  await openChat(page);

  for (let i = 0; i < 3; i += 1) {
    await dragSelect(page, 'm6');
    await expect(page.getByTestId('selection-quote-hint')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('selection-quote-hint')).toHaveCount(0);
  }

  await dragSelect(page, 'm6');
  await page.waitForTimeout(300);
  await expect(page.getByTestId('selection-quote-hint')).toHaveCount(0);

  await page.reload();
  await expect(page.getByTestId('home-c').getByTestId('chief-stream')).toContainText(LAST_REPLY);
  await dragSelect(page, 'm6');
  await page.waitForTimeout(300);
  await expect(page.getByTestId('selection-quote-hint')).toHaveCount(0);
});

test('touch selection shows a small Quote button that stages the quote without spending keyboard learning turns', async ({
  page,
}) => {
  await openChat(page);
  await touchSelect(page, 'm6');

  const bar = page.getByTestId('selection-touch-quote-bar');
  await expect(bar).toBeVisible();
  await expect(page.getByTestId('selection-quote-hint')).toHaveCount(0);
  await bar.getByTestId('selection-quote').click();

  await expect(bar).toHaveCount(0);
  await expect(page.getByTestId('composer-quote-text')).toHaveText(LAST_REPLY);
  await expect(page.getByTestId('home-c').getByTestId('chief-composer-input')).toBeFocused();

  await dragSelect(page, 'm4');
  await expect(page.getByTestId('selection-quote-hint')).toBeVisible();
});

test('390px mobile touch via press menu shows the small Quote button and stages the quote on tap', async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    locale: 'zh-CN',
  });
  const page = await context.newPage();
  try {
    await openChat(page);
    const bubble = page.locator('[data-reply-source="m6"] [data-slot="reply-bubble"]').first();
    await bubble.scrollIntoViewIfNeeded();
    await bubble.dispatchEvent('contextmenu', { bubbles: true, cancelable: true });
    const menu = page.getByTestId('message-press-menu');
    await expect(menu).toBeVisible();
    await menu.getByRole('menuitem', { name: '选择文字' }).tap();

    const bar = page.getByTestId('selection-touch-quote-bar');
    await expect(bar).toBeVisible();
    await expect(page.getByTestId('selection-quote-hint')).toHaveCount(0);
    await bar.getByTestId('selection-quote').tap();

    await expect(bar).toHaveCount(0);
    await expect(page.getByTestId('composer-quote-text')).toHaveText(LAST_REPLY);
    await expect(page.getByTestId('home-c').getByTestId('chief-composer-input')).toBeFocused();
  } finally {
    await context.close();
  }
});

async function textClip(page: Page, sourceId: string) {
  const rect = await page
    .locator(`[data-reply-source="${sourceId}"] [data-slot="reply-bubble"]`)
    .first()
    .evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = range.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height };
    });
  return {
    x: Math.ceil(rect.x),
    y: Math.ceil(rect.y),
    width: Math.floor(rect.width),
    height: Math.floor(rect.height),
  };
}

async function changedShare(
  page: Page,
  clip: { x: number; y: number; width: number; height: number },
  before: Buffer,
) {
  const a = decodePng(before);
  const b = decodePng(await page.screenshot({ clip, animations: 'disabled' }));
  let changed = 0;
  for (let y = 0; y < a.height; y += 1) {
    for (let x = 0; x < a.width; x += 1) {
      const [r1, g1, b1] = a.px(x, y);
      const [r2, g2, b2] = b.px(x, y);
      if (Math.abs(r1 - r2) + Math.abs(g1 - g2) + Math.abs(b1 - b2) > 24) changed += 1;
    }
  }
  return changed / (a.width * a.height);
}

for (const theme of ['light', 'dark'] as const) {
  test(`C40 ${theme}: selected text and the staged quote span are visibly marked on a reply bubble`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await openChat(page);
    await page.evaluate(
      (light) => document.documentElement.classList.toggle('light', light),
      theme === 'light',
    );
    const clip = await textClip(page, 'm6');
    const before = await page.screenshot({ clip, animations: 'disabled' });

    await dragSelect(page, 'm6');
    await expect(page.getByTestId('selection-quote-hint')).toBeVisible();
    expect(
      await changedShare(page, clip, before),
      'C40: the native selection on a reply bubble must differ from the bubble fill',
    ).toBeGreaterThan(0.4);

    await page.keyboard.press('Enter');
    await expect(page.getByTestId('composer-quote-text')).toContainText('已经补给它了');
    expect(
      await changedShare(page, clip, before),
      'C40: a staged quote keeps its span marked',
    ).toBeGreaterThan(0.4);
  });
}

async function quotePassage(page: Page, sourceId: string) {
  await dragSelect(page, sourceId);
  await page.keyboard.press('Enter');
}

test('two staged quotes and the main text go out as one message', async ({ page }) => {
  const { sent, stream } = await openChat(page);
  const composer = page.getByTestId('home-c').getByTestId('chief-composer-input');
  await composer.fill('其余都没问题');
  await quotePassage(page, 'm6');
  await quotePassage(page, 'm4');
  const items = page.getByTestId('composer-quote');
  await expect(items).toHaveCount(2);
  await expect(items.nth(0).getByTestId('composer-quote-text')).toHaveText(LAST_REPLY);
  await expect(items.nth(1).getByTestId('composer-quote-text')).toHaveText(OWN);
  await expectDraft(composer).toBe('其余都没问题');
  const inCard = await items
    .first()
    .evaluate((el) => el.closest('.chief-composer') !== null);
  expect(inCard).toBe(true);

  await composer.press('Enter');
  await expect
    .poll(() => sent.at(-1))
    .toBe(`<!-- reply source=m6 lines=0 -->\n> ${LAST_REPLY}\n<!-- reply source=m4 lines=0 -->\n> ${OWN}\n\n其余都没问题`);
  await expect(items).toHaveCount(0);
  const bubble = stream.getByTestId('chief-bubble').last();
  await expect(bubble.getByTestId('reply-quote')).toHaveCount(2);
  await expect(bubble).toContainText('其余都没问题');
  await expect(bubble).not.toContainText('<!--');
});

test('removing one of two staged quotes sends only the other; quotes alone can be sent with an empty input', async ({
  page,
}) => {
  const { sent } = await openChat(page);
  await quotePassage(page, 'm6');
  await quotePassage(page, 'm4');
  const items = page.getByTestId('composer-quote');
  await items.nth(1).getByTestId('composer-quote-remove').click();
  await expect(items).toHaveCount(1);
  await expect(items.getByTestId('composer-quote-text')).toHaveText(LAST_REPLY);
  await page.getByTestId('home-c').getByTestId('chief-composer-input').press('Enter');
  await expect.poll(() => sent.at(-1)).toBe(`<!-- reply source=m6 -->\n> ${LAST_REPLY}`);
});

test('two staged quotes go out with an empty main input', async ({ page }) => {
  const { sent } = await openChat(page);
  await quotePassage(page, 'm6');
  await quotePassage(page, 'm4');
  await page.getByTestId('home-c').getByTestId('chief-composer-input').press('Enter');
  await expect
    .poll(() => sent.at(-1))
    .toBe(`<!-- reply source=m6 lines=0 -->\n> ${LAST_REPLY}\n<!-- reply source=m4 lines=0 -->\n> ${OWN}`);
  await expect(page.getByTestId('composer-quote')).toHaveCount(0);
});

test('the same passage quoted twice gives two items, and × removes only the pressed one', async ({
  page,
}) => {
  const { sent } = await openChat(page);
  await quotePassage(page, 'm6');
  await quotePassage(page, 'm6');
  const items = page.getByTestId('composer-quote');
  await expect(items).toHaveCount(2);
  await items.nth(1).getByTestId('composer-quote-remove').click();
  await expect(items).toHaveCount(1);
  await page.getByTestId('home-c').getByTestId('chief-composer-input').press('Enter');
  await expect.poll(() => sent.at(-1)).toBe(`<!-- reply source=m6 -->\n> ${LAST_REPLY}`);
});

test('withdrawing a refused send brings every quote and the main text back', async ({ page }) => {
  let refused = false;
  await openChat(page, (path, route, json) => {
    if (refused || path !== `/api/conversations/${THREAD.id}/messages`) return undefined;
    if (route.request().method() !== 'POST') return undefined;
    refused = true;
    return json({ error: 'Submission refused' }, 400);
  });
  await quotePassage(page, 'm6');
  await quotePassage(page, 'm4');
  const composer = page.getByTestId('home-c').getByTestId('chief-composer-input');
  await composer.fill('其余没问题');
  await composer.press('Enter');
  const bubble = page
    .getByTestId('home-c')
    .locator('[data-testid=chief-bubble][data-delivery=failed]')
    .filter({ hasText: '其余没问题' });
  await expect(bubble).toBeVisible();
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);
  await expect(page.getByTestId('composer-quote')).toHaveCount(0);
  await expectDraft(composer).toBe('');
  await bubble.hover();
  await page.getByTestId('home-c').getByTestId('chief-steer-withdraw').click();
  await expect(bubble).toHaveCount(0);
  await expect(page.getByTestId('composer-quote-text')).toHaveText([LAST_REPLY, OWN]);
  await expectDraft(composer).toBe('其余没问题');
});
