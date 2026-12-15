import { expect, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock.js';

declare global {
  interface Window {
    __s280FadeWrites?: number;
    __s280ScrollEvents?: number;
  }
}

function make300Messages() {
  const base = Date.now() - 300 * 60_000;
  return Array.from({ length: 300 }, (_, i) => {
    const isUser = i % 2 === 0;
    return {
      id: `m-${i + 1}`,
      role: isUser ? 'user' : 'assistant',
      content: isUser
        ? `第 ${i + 1} 条测试消息：请检查长对话在 Retina 屏幕静止状态下的滚动稳定性。`
        : `收到第 ${i + 1} 条请求。当前执行机运行平稳，长对话列表已定位至最新一条回复，静止期间不应持续触发滚动事件或样式重写。`,
      createdAt: base + i * 60_000,
    };
  });
}

test.use({ deviceScaleFactor: 2 });

test('s280: 300-message chat thread at rest has 0 scroll events and 0 useScrollFade style writes over 2s', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.__s280FadeWrites = 0;
    window.__s280ScrollEvents = 0;
    const origSetProperty = CSSStyleDeclaration.prototype.setProperty;
    CSSStyleDeclaration.prototype.setProperty = function (
      this: CSSStyleDeclaration,
      property: string,
      value: string | null,
      priority?: string,
    ) {
      if (property.startsWith('--scroll-fade-')) {
        window.__s280FadeWrites = (window.__s280FadeWrites ?? 0) + 1;
      }
      return origSetProperty.call(this, property, value, priority);
    };
  });

  await mockLive(page, {
    threads: [THREAD],
    messages: make300Messages(),
  });

  await page.goto(`/app/chat/${THREAD.id}`);
  const viewport = page.locator('[data-slot="message-scroller-viewport"]').first();
  await expect(viewport).toBeVisible();
  await expect(page.getByText('收到第 300 条请求')).toBeVisible({ timeout: 15_000 });

  await page.waitForTimeout(800);

  await page.evaluate(() => {
    window.__s280FadeWrites = 0;
    window.__s280ScrollEvents = 0;
    const vp = document.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
    if (vp) {
      vp.addEventListener(
        'scroll',
        () => {
          window.__s280ScrollEvents = (window.__s280ScrollEvents ?? 0) + 1;
        },
        { passive: true },
      );
      vp.dispatchEvent(new Event('scroll'));
      window.__s280ScrollEvents = 0;
    }
  });

  await page.waitForTimeout(2000);

  const metrics = await page.evaluate(() => ({
    scrollEvents: window.__s280ScrollEvents ?? -1,
    fadeWrites: window.__s280FadeWrites ?? -1,
  }));

  console.log('[s280-perf]', JSON.stringify(metrics));
  expect(metrics.scrollEvents, 'idle 300-message chat must emit 0 scroll events over 2s').toBe(0);
  expect(
    metrics.fadeWrites,
    'idle 300-message chat must perform 0 --scroll-fade-* style writes over 2s',
  ).toBe(0);
});
