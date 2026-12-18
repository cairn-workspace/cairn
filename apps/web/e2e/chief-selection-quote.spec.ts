import { expect, type Page, test } from '@playwright/test';
import { HISTORY, mockLive, TASK, THREAD } from './chief-home-mock';

const LAST_REPLY = '这条和 #9 是同一处，已经补给它了。';
const OWN_MSG = '顺便把空列的提示也改一下';

async function openChat(page: Page, width: number, theme: 'light' | 'dark') {
  await page.setViewportSize({ width, height: width <= 420 ? 844 : 900 });
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), theme);
  await mockLive(page, { threads: [THREAD], messages: [...HISTORY] }, (path, _route, json) =>
    path === '/api/todos/todo-1' ? json(TASK) : undefined,
  );
  await page.goto('/app');
  const stream = page.getByTestId('home-c').getByTestId('chief-stream');
  await expect(stream).toContainText(LAST_REPLY);
  return stream;
}

async function dragSelectSource(page: Page, sourceId: string) {
  const source = page.locator(`[data-reply-source="${sourceId}"]`);
  const bubble = source.locator('[data-slot="reply-bubble"]').first();
  const target = (await bubble.count()) > 0 ? bubble : source;
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (box === null) throw new Error(`no box for ${sourceId}`);
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
}

for (const width of [1440, 390] as const) {
  for (const theme of ['light', 'dark'] as const) {
    test(`selecting Coordinator or owner bubble text shows no floating selection-reply box and keeps native selection (${width}px, ${theme})`, async ({
      page,
    }) => {
      await openChat(page, width, theme);

      await dragSelectSource(page, 'm6');
      await page.waitForTimeout(300);
      await expect(page.getByTestId('selection-quote-box')).toHaveCount(0);
      await expect(page.getByTestId('selection-reply-bar')).toHaveCount(0);
      const selectedReply = await page.evaluate(() => window.getSelection()?.toString() ?? '');
      expect(selectedReply.trim()).toContain(LAST_REPLY.slice(2, 8));

      await dragSelectSource(page, 'm4');
      await page.waitForTimeout(300);
      await expect(page.getByTestId('selection-quote-box')).toHaveCount(0);
      await expect(page.getByTestId('selection-reply-bar')).toHaveCount(0);
      const selectedOwn = await page.evaluate(() => window.getSelection()?.toString() ?? '');
      expect(selectedOwn.trim()).toContain(OWN_MSG.slice(2, 8));

      if (width === 390) {
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        expect(overflow).toBe(0);
      }
    });
  }
}
