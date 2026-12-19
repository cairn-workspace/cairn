import { expect, type Page, test } from '@playwright/test';
import { mockLive, sessionRecordsBody, TASK, taskEntry, THREAD } from './chief-home-mock';
import { type DecodedPng, decodePng } from './png';

const TASK_2 = {
  ...TASK,
  id: 'todo-2',
  seqNum: 12,
  orderIndex: 1,
  title: '探讨主输入框圆润玻璃样式与 Tauri 实现方案评估',
};

const TASK_1 = {
  ...TASK,
  id: 'todo-1',
  seqNum: 11,
  orderIndex: 0,
  title: '修复聚焦光晕过重、融合胶囊滑移回弹及状态胶囊叠字',
};

const REPLY_CONTENT = [
  '已分两条任务并附上对应截图推进：由 [修复聚焦光晕过重、融合胶囊滑移回弹及状态胶囊叠字](todo:todo-1) 专门修掉重蓝色聚焦环、胶囊滑动回弹以及状态胶囊叠字这三个问题，完成后附 HTML 验收报告；由 [探讨主输入框圆润玻璃样式与 Tauri 实现方案评估](todo:todo-2) 先评估桌面端玻璃圆角样式及实现方案并制作多套交互原型发给你拍板。',
  '',
  '第二段说明与代码示例的边界验证，确保跨段落及代码块选中时语言标题栏不被误选：',
  '',
  '```ts',
  "export const quoteHighlight = 'cairn-quote';",
  '```',
].join('\n');

async function openSeededChat(page: Page, theme: 'light' | 'dark') {
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await page.addInitScript((value) => {
    localStorage.setItem('cairn-theme', value);
  }, theme);
  await mockLive(
    page,
    {
      threads: [THREAD],
      todos: [TASK_1, TASK_2],
      messages: [
        { id: 'm1', role: 'user', content: '拆成两条任务推进', createdAt: 10 },
        { id: 'm2', role: 'assistant', content: REPLY_CONTENT, createdAt: 20 },
      ],
    },
    (path, _route, json) => {
      if (path === '/api/todos/todo-1') return json(TASK_1);
      if (path === '/api/todos/todo-2') return json(TASK_2);
      return undefined;
    },
  );
  await page.goto('/app');
  const reply = page.locator('[data-reply-source="m2"]');
  await expect(reply).toBeVisible();
  await expect(reply.locator('[data-slot="task-mention-status"]').first()).toBeVisible();
  await page.evaluate(() => document.fonts?.ready);
  return reply;
}

interface BoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function isHighlightPixel(
  rest: DecodedPng,
  sample: DecodedPng,
  px: number,
  py: number,
): boolean {
  const [r0, g0, b0] = rest.px(px, py);
  const [r1, g1, b1] = sample.px(px, py);
  return (
    Math.abs(r1 - r0) + Math.abs(g1 - g0) + Math.abs(b1 - b0) > 14 &&
    b1 - r1 > 16 &&
    b1 - r1 - (b0 - r0) > 8
  );
}

function countHighlightPixels(
  rest: DecodedPng,
  sample: DecodedPng,
  clip: BoxRect,
  rect: BoxRect,
): number {
  const sx = rest.width / clip.width;
  const sy = rest.height / clip.height;
  const x0 = Math.max(0, Math.floor((rect.x - clip.x) * sx));
  const y0 = Math.max(0, Math.floor((rect.y - clip.y) * sy));
  const x1 = Math.min(rest.width, Math.ceil((rect.x + rect.width - clip.x) * sx));
  const y1 = Math.min(rest.height, Math.ceil((rect.y + rect.height - clip.y) * sy));
  let count = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      if (isHighlightPixel(rest, sample, x, y)) count += 1;
    }
  }
  return count;
}

function maskIoU(
  rest: DecodedPng,
  a: DecodedPng,
  b: DecodedPng,
  clip: BoxRect,
  rect: BoxRect,
): number {
  const sx = rest.width / clip.width;
  const sy = rest.height / clip.height;
  const x0 = Math.max(0, Math.floor((rect.x - clip.x) * sx));
  const y0 = Math.max(0, Math.floor((rect.y - clip.y) * sy));
  const x1 = Math.min(rest.width, Math.ceil((rect.x + rect.width - clip.x) * sx));
  const y1 = Math.min(rest.height, Math.ceil((rect.y + rect.height - clip.y) * sy));
  let inter = 0;
  let union = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const ha = isHighlightPixel(rest, a, x, y);
      const hb = isHighlightPixel(rest, b, x, y);
      if (ha || hb) union += 1;
      if (ha && hb) inter += 1;
    }
  }
  return union === 0 ? 1 : inter / union;
}

async function readQuoteHighlightSnapshot(page: Page) {
  return page.evaluate(() => {
    const highlight = CSS.highlights?.get('cairn-quote');
    const ranges =
      highlight === undefined ? [] : [...highlight].filter((r): r is Range => r instanceof Range);
    const texts = [...new Set(ranges.map((r) => r.toString()))].sort();
    const seen = new Set<string>();
    const rects: { x: number; y: number; width: number; height: number }[] = [];
    for (const range of ranges) {
      for (const b of range.getClientRects()) {
        const rect = {
          x: Math.round(b.x),
          y: Math.round(b.y),
          width: Math.round(b.width),
          height: Math.round(b.height),
        };
        const key = `${rect.x},${rect.y},${rect.width},${rect.height}`;
        if (!seen.has(key)) {
          seen.add(key);
          rects.push(rect);
        }
      }
    }
    rects.sort((a, b) => a.y - b.y || a.x - b.x || a.width - b.width || a.height - b.height);
    return { texts, rects };
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`C40 ${theme}: pre-release drag highlight matches post-release quote highlight and excludes trailing blank space and status badges`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const reply = await openSeededChat(page, theme);
    const bubble = reply.locator('[data-slot="reply-bubble"]').first();
    await bubble.scrollIntoViewIfNeeded();
    const bubbleBox = await bubble.boundingBox();
    if (bubbleBox === null) throw new Error('missing bubble box');

    const clip: BoxRect = {
      x: Math.max(0, Math.floor(bubbleBox.x - 8)),
      y: Math.max(0, Math.floor(bubbleBox.y - 8)),
      width: Math.ceil(bubbleBox.width + 16),
      height: Math.ceil(bubbleBox.height + 16),
    };

    const geometry = await bubble.evaluate((el) => {
      const firstTextOf = (root: Element) => {
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let n = w.nextNode(); n !== null; n = w.nextNode()) {
          if ((n.textContent ?? '').trim().length > 0) return n;
        }
        return null;
      };
      const lastTextOf = (root: Element) => {
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let last: Node | null = null;
        for (let n = w.nextNode(); n !== null; n = w.nextNode()) {
          if ((n.textContent ?? '').trim().length > 0) last = n;
        }
        return last;
      };
      const p1 = el.querySelector('p');
      if (p1 === null) throw new Error('missing p1');
      const firstText = firstTextOf(p1);
      const lastText = lastTextOf(p1);
      if (firstText === null || lastText === null) throw new Error('missing text nodes');
      const rStart = document.createRange();
      rStart.setStart(firstText, 0);
      rStart.setEnd(firstText, Math.min(2, (firstText.textContent ?? '').length));
      const startBox = rStart.getBoundingClientRect();

      const line1Tolerance = Math.max(4, startBox.height * 0.6);
      let line1Right = startBox.right;
      const p1Walker = document.createTreeWalker(p1, NodeFilter.SHOW_TEXT);
      for (let n = p1Walker.nextNode(); n !== null; n = p1Walker.nextNode()) {
        if ((n.textContent ?? '').trim().length === 0) continue;
        const rNode = document.createRange();
        rNode.selectNodeContents(n);
        for (const rect of rNode.getClientRects()) {
          if (rect.width > 0 && Math.abs(rect.top - startBox.top) <= line1Tolerance) {
            line1Right = Math.max(line1Right, rect.right);
          }
        }
      }
      for (const glyph of p1.querySelectorAll('svg, [data-slot="task-mention-status"], [data-glyph]')) {
        const gBox = glyph.getBoundingClientRect();
        if (gBox.width > 0 && Math.abs(gBox.top - startBox.top) <= line1Tolerance) {
          line1Right = Math.max(line1Right, gBox.right);
        }
      }

      const rEnd = document.createRange();
      const lastLen = (lastText.textContent ?? '').length;
      rEnd.setStart(lastText, Math.max(0, lastLen - 1));
      rEnd.setEnd(lastText, lastLen);
      const endBox = rEnd.getBoundingClientRect();

      const bBox = el.getBoundingClientRect();
      const useLine1Tail = bBox.right - 6 - (line1Right + 6) >= 8;
      const trailX = useLine1Tail ? line1Right + 6 : endBox.right + 6;
      const trailY = useLine1Tail ? startBox.top : endBox.top;
      const trailHeight = useLine1Tail ? startBox.height : endBox.height;
      const statuses = [...el.querySelectorAll('[data-slot="task-mention-status"]')].map((node) => {
        const r = node.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      });
      return {
        startX: startBox.left + 2,
        startY: startBox.top + startBox.height / 2,
        endX: endBox.right - 2,
        endY: endBox.top + endBox.height / 2,
        bubbleRect: { x: bBox.x, y: bBox.y, width: bBox.width, height: bBox.height },
        trailingRect: {
          x: trailX,
          y: trailY + 2,
          width: Math.max(4, bBox.right - 6 - trailX),
          height: Math.max(4, trailHeight - 4),
        },
        statuses,
      };
    });

    const restPng = decodePng(await page.screenshot({ clip, animations: 'disabled' }));

    await page.mouse.move(geometry.startX, geometry.startY);
    await page.mouse.down();
    await page.mouse.move(geometry.endX, geometry.endY, { steps: 10 });

    const preReleaseMeta = await page.evaluate(() => ({
      attr: document.documentElement.hasAttribute('data-selection-highlight'),
      highlightSize: CSS.highlights.get('cairn-quote')?.size ?? 0,
    }));
    expect(preReleaseMeta.attr).toBe(true);
    expect(preReleaseMeta.highlightSize).toBeGreaterThan(0);

    const duringDragPng = decodePng(await page.screenshot({ clip, animations: 'disabled' }));
    expect(countHighlightPixels(restPng, duringDragPng, clip, geometry.bubbleRect)).toBeGreaterThan(
      5_000,
    );
    expect(countHighlightPixels(restPng, duringDragPng, clip, geometry.trailingRect)).toBe(0);
    for (const statusRect of geometry.statuses) {
      expect(countHighlightPixels(restPng, duringDragPng, clip, statusRect)).toBe(0);
    }

    await page.mouse.up();
    const quoteBox = page.getByTestId('selection-quote-box');
    await expect(quoteBox).toBeVisible();
    await expect(page.getByTestId('selection-quote-input')).toBeFocused();

    const afterReleasePng = decodePng(await page.screenshot({ clip, animations: 'disabled' }));
    for (const statusRect of geometry.statuses) {
      expect(countHighlightPixels(restPng, afterReleasePng, clip, statusRect)).toBe(0);
    }

    const iou = maskIoU(restPng, duringDragPng, afterReleasePng, clip, geometry.bubbleRect);
    expect(iou).toBeGreaterThan(0.98);
  });
}

test('C40: cross-block drag over code block skips select-none header while highlighting prose and code body', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const reply = await openSeededChat(page, 'light');
  await reply.scrollIntoViewIfNeeded();
  const replyBox = await reply.boundingBox();
  if (replyBox === null) throw new Error('missing reply box');

  const clip: BoxRect = {
    x: Math.max(0, Math.floor(replyBox.x - 8)),
    y: Math.max(0, Math.floor(replyBox.y)),
    width: Math.ceil(replyBox.width + 16),
    height: Math.ceil(replyBox.height + 8),
  };

  const cross = await reply.evaluate((el) => {
    const p2 = el.querySelectorAll('p')[1];
    const codeHead = el.querySelector('[data-testid="md-code-lang"]');
    const codeBody = el.querySelector('[data-testid="md-code"]');
    if (!p2 || !codeHead || !codeBody) throw new Error('missing cross-block elements');
    const w = document.createTreeWalker(p2, NodeFilter.SHOW_TEXT);
    const p2Text = w.nextNode();
    if (p2Text === null) throw new Error('missing p2 text');
    const rs = document.createRange();
    rs.setStart(p2Text, 0);
    rs.setEnd(p2Text, 2);
    const sb = rs.getBoundingClientRect();
    const hb = codeHead.getBoundingClientRect();
    const cb = codeBody.getBoundingClientRect();
    return {
      startX: sb.left + 2,
      startY: sb.top + sb.height / 2,
      endX: cb.left + 210,
      endY: cb.top + cb.height / 2,
      headRect: { x: hb.x, y: hb.y, width: hb.width, height: hb.height },
      bodyRect: { x: cb.x, y: cb.y, width: cb.width, height: cb.height },
    };
  });

  const restPng = decodePng(await page.screenshot({ clip, animations: 'disabled' }));
  await page.mouse.move(cross.startX, cross.startY);
  await page.mouse.down();
  await page.mouse.move(cross.endX, cross.endY, { steps: 10 });

  const duringDragPng = decodePng(await page.screenshot({ clip, animations: 'disabled' }));
  expect(countHighlightPixels(restPng, duringDragPng, clip, cross.headRect)).toBe(0);
  expect(countHighlightPixels(restPng, duringDragPng, clip, cross.bodyRect)).toBeGreaterThan(500);
  await page.mouse.up();
});

test('C40: editable composer and quote textarea retain visible native ::selection', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const reply = await openSeededChat(page, 'light');

  const composer = page.getByTestId('home-c').getByTestId('chief-composer-input');
  await composer.click();
  await composer.fill('保留输入框中的原生蓝色选中质感');
  const composerBlock = page.getByTestId('chief-composer-block');
  const compBox = await composerBlock.boundingBox();
  if (compBox === null) throw new Error('missing composer box');
  const compRest = decodePng(await composerBlock.screenshot({ animations: 'disabled' }));
  await page.keyboard.press('ControlOrMeta+a');
  const compSel = decodePng(await composerBlock.screenshot({ animations: 'disabled' }));
  expect(
    countHighlightPixels(compRest, compSel, { x: 0, y: 0, width: compBox.width, height: compBox.height }, {
      x: 0,
      y: 0,
      width: compBox.width,
      height: compBox.height,
    }),
  ).toBeGreaterThan(500);

  const p2 = reply.locator('[data-slot="reply-bubble"] p').nth(1);
  const p2Box = await p2.boundingBox();
  if (p2Box === null) throw new Error('missing p2 box');
  await page.mouse.move(p2Box.x + 4, p2Box.y + p2Box.height / 2);
  await page.mouse.down();
  await page.mouse.move(p2Box.x + 180, p2Box.y + p2Box.height / 2, { steps: 6 });
  await page.mouse.up();

  const quoteBox = page.getByTestId('selection-quote-box');
  await expect(quoteBox).toBeVisible();
  const quoteInput = page.getByTestId('selection-quote-input');
  await quoteInput.fill('输入框内的选中态');
  const qBox = await quoteBox.boundingBox();
  if (qBox === null) throw new Error('missing quote box');
  const qRest = decodePng(await quoteBox.screenshot({ animations: 'disabled' }));
  await page.keyboard.press('ControlOrMeta+a');
  const qSel = decodePng(await quoteBox.screenshot({ animations: 'disabled' }));
  expect(
    countHighlightPixels(qRest, qSel, { x: 0, y: 0, width: qBox.width, height: qBox.height }, {
      x: 0,
      y: 0,
      width: qBox.width,
      height: qBox.height,
    }),
  ).toBeGreaterThan(200);
});

test('C40: 390px narrow viewport keeps consistent selection highlight without sideways overflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const reply = await openSeededChat(page, 'light');
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(overflow).toBe(false);

  const bubble = reply.locator('[data-slot="reply-bubble"]').first();
  await bubble.scrollIntoViewIfNeeded();
  const bBox = await bubble.boundingBox();
  if (bBox === null) throw new Error('missing mobile bubble');
  const clip: BoxRect = {
    x: 0,
    y: Math.max(0, Math.floor(bBox.y - 8)),
    width: 390,
    height: Math.ceil(bBox.height + 16),
  };
  const restPng = decodePng(await page.screenshot({ clip, animations: 'disabled' }));
  const span = await bubble.evaluate((el) => {
    const p1 = el.querySelector('p');
    if (p1 === null) throw new Error('missing p1');
    const w = document.createTreeWalker(p1, NodeFilter.SHOW_TEXT);
    let first: Node | null = null;
    let last: Node | null = null;
    for (let n = w.nextNode(); n !== null; n = w.nextNode()) {
      if ((n.textContent ?? '').trim().length > 0) {
        if (first === null) first = n;
        last = n;
      }
    }
    if (first === null || last === null) throw new Error('missing text');
    const r1 = document.createRange();
    r1.setStart(first, 0);
    r1.setEnd(first, 2);
    const b1 = r1.getBoundingClientRect();
    const r2 = document.createRange();
    const len = (last.textContent ?? '').length;
    r2.setStart(last, Math.max(0, len - 2));
    r2.setEnd(last, len);
    const b2 = r2.getBoundingClientRect();
    return { x0: b1.left + 2, y0: b1.top + b1.height / 2, x1: b2.right - 2, y1: b2.top + b2.height / 2 };
  });

  await page.mouse.move(span.x0, span.y0);
  await page.mouse.down();
  await page.mouse.move(span.x1, span.y1, { steps: 10 });
  const dragPng = decodePng(await page.screenshot({ clip, animations: 'disabled' }));
  await page.mouse.up();
  await expect(page.getByTestId('selection-quote-box')).toBeVisible();
  const afterPng = decodePng(await page.screenshot({ clip, animations: 'disabled' }));

  expect(maskIoU(restPng, dragPng, afterPng, clip, bBox)).toBeGreaterThan(0.98);
});

async function installWKWebViewStyleShim(page: Page) {
  await page.addInitScript(() => {
    const rawGetComputedStyle = window.getComputedStyle.bind(window);
    window.getComputedStyle = (el: Element, pseudo?: string | null) => {
      const real = rawGetComputedStyle(el, pseudo);
      return new Proxy(real, {
        get(target, prop) {
          if (prop === 'userSelect') return undefined;
          if (prop === 'webkitUserSelect') {
            const webkitValue = Reflect.get(target, 'webkitUserSelect', target);
            if (typeof webkitValue === 'string' && webkitValue !== '') return webkitValue;
            return Reflect.get(target, 'userSelect', target);
          }
          if (prop === 'getPropertyValue') {
            return (name: string) => {
              if (name === 'user-select') return '';
              if (name === '-webkit-user-select') {
                return (
                  target.getPropertyValue('-webkit-user-select') ||
                  target.getPropertyValue('user-select')
                );
              }
              return target.getPropertyValue(name);
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    };
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`C40 ${theme}: Safari/WKWebView computed style (undefined userSelect, webkitUserSelect only) paints blue selection on reply and user bubbles`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await installWKWebViewStyleShim(page);
    const reply = await openSeededChat(page, theme);
    const bubble = reply.locator('[data-slot="reply-bubble"]').first();
    await bubble.scrollIntoViewIfNeeded();

    const styleCheck = await bubble.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        userSelect: cs.userSelect,
        webkitUserSelect: cs.webkitUserSelect,
        propUserSelect: cs.getPropertyValue('user-select'),
        propWebkitUserSelect: cs.getPropertyValue('-webkit-user-select'),
      };
    });
    expect(styleCheck.userSelect).toBeUndefined();
    expect(styleCheck.webkitUserSelect).toBe('text');
    expect(styleCheck.propUserSelect).toBe('');
    expect(styleCheck.propWebkitUserSelect).toBe('text');

    const bubbleBox = await bubble.boundingBox();
    if (bubbleBox === null) throw new Error('missing bubble box');
    const clip: BoxRect = {
      x: Math.max(0, Math.floor(bubbleBox.x - 8)),
      y: Math.max(0, Math.floor(bubbleBox.y - 8)),
      width: Math.ceil(bubbleBox.width + 16),
      height: Math.ceil(bubbleBox.height + 16),
    };

    const geometry = await bubble.evaluate((el) => {
      const p1 = el.querySelector('p');
      if (p1 === null) throw new Error('missing p1');
      const w = document.createTreeWalker(p1, NodeFilter.SHOW_TEXT);
      let first: Node | null = null;
      let last: Node | null = null;
      for (let n = w.nextNode(); n !== null; n = w.nextNode()) {
        if ((n.textContent ?? '').trim().length > 0) {
          if (first === null) first = n;
          last = n;
        }
      }
      if (first === null || last === null) throw new Error('missing text nodes');
      const rStart = document.createRange();
      rStart.setStart(first, 0);
      rStart.setEnd(first, Math.min(2, (first.textContent ?? '').length));
      const startBox = rStart.getBoundingClientRect();
      const rEnd = document.createRange();
      const lastLen = (last.textContent ?? '').length;
      rEnd.setStart(last, Math.max(0, lastLen - 1));
      rEnd.setEnd(last, lastLen);
      const endBox = rEnd.getBoundingClientRect();
      const bBox = el.getBoundingClientRect();
      const statuses = [...el.querySelectorAll('[data-slot="task-mention-status"]')].map((node) => {
        const r = node.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      });
      return {
        startX: startBox.left + 2,
        startY: startBox.top + startBox.height / 2,
        endX: endBox.right - 2,
        endY: endBox.top + endBox.height / 2,
        bubbleRect: { x: bBox.x, y: bBox.y, width: bBox.width, height: bBox.height },
        statuses,
      };
    });

    const restPng = decodePng(await page.screenshot({ clip, animations: 'disabled' }));
    await page.mouse.move(geometry.startX, geometry.startY);
    await page.mouse.down();
    await page.mouse.move(geometry.endX, geometry.endY, { steps: 10 });

    const dragMeta = await page.evaluate(() => CSS.highlights.get('cairn-quote')?.size ?? 0);
    expect(dragMeta).toBeGreaterThan(0);

    const duringDragPng = decodePng(await page.screenshot({ clip, animations: 'disabled' }));
    expect(countHighlightPixels(restPng, duringDragPng, clip, geometry.bubbleRect)).toBeGreaterThan(
      5_000,
    );
    for (const statusRect of geometry.statuses) {
      expect(countHighlightPixels(restPng, duringDragPng, clip, statusRect)).toBe(0);
    }

    await page.mouse.up();
    await expect(page.getByTestId('selection-quote-box')).toBeVisible();
    await expect(page.getByTestId('selection-quote-input')).toBeFocused();

    const afterReleasePng = decodePng(await page.screenshot({ clip, animations: 'disabled' }));
    expect(
      countHighlightPixels(restPng, afterReleasePng, clip, geometry.bubbleRect),
    ).toBeGreaterThan(5_000);
    for (const statusRect of geometry.statuses) {
      expect(countHighlightPixels(restPng, afterReleasePng, clip, statusRect)).toBe(0);
    }
    expect(maskIoU(restPng, duringDragPng, afterReleasePng, clip, geometry.bubbleRect)).toBeGreaterThan(
      0.98,
    );

    await page.getByTestId('selection-quote-input').press('Escape');
    const userBubble = page.locator('[data-slot="message-bubble"]').first();
    await userBubble.scrollIntoViewIfNeeded();
    const ubBox = await userBubble.boundingBox();
    if (ubBox === null) throw new Error('missing user bubble');
    const ubClip: BoxRect = {
      x: Math.max(0, Math.floor(ubBox.x - 4)),
      y: Math.max(0, Math.floor(ubBox.y - 4)),
      width: Math.ceil(ubBox.width + 8),
      height: Math.ceil(ubBox.height + 8),
    };
    const ubRest = decodePng(await page.screenshot({ clip: ubClip, animations: 'disabled' }));
    await page.mouse.move(ubBox.x + 12, ubBox.y + ubBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(ubBox.x + ubBox.width - 12, ubBox.y + ubBox.height / 2, { steps: 6 });
    const ubDrag = decodePng(await page.screenshot({ clip: ubClip, animations: 'disabled' }));
    expect(countHighlightPixels(ubRest, ubDrag, ubClip, ubBox)).toBeGreaterThan(200);
    await page.mouse.up();
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`C40 ${theme}: Coordinator reply with WorkspaceFileLink selects continuously, avoids accidental open on drag, and highlights full outer bubble on staged hover`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.addInitScript((value) => {
      localStorage.setItem('cairn-theme', value);
    }, theme);
    const messages = [
      { id: 'u1', role: 'user', content: '检查文件链接与双气泡高亮', createdAt: 10 },
      {
        id: 'r1',
        role: 'assistant',
        content: [
          '已排查 `apps/web/src/selection-highlight.ts` 并转给 [修复聚焦光晕过重、融合胶囊滑移回弹及状态胶囊叠字](todo:todo-1) 推进，详见 apps/web/src/styles/app.css。',
          '',
          '补充 [Amp](https://ampcode.com/manual) 文档参考。',
        ].join('\n'),
        workspaceFileLinks: true,
        workspaceFilePaths: ['apps/web/src/selection-highlight.ts', 'apps/web/src/styles/app.css'],
        createdAt: 20,
      },
    ];
    await mockLive(
      page,
      { threads: [THREAD], todos: [TASK_1], messages },
      (path, _route, json) => {
        if (path === '/api/todos/todo-1') return json(TASK_1);
        return undefined;
      },
    );
    await page.goto('/app');
    const reply = page.locator('[data-reply-source="r1"]');
    await expect(reply).toBeVisible();
    await page.evaluate(() => document.fonts?.ready);

    const fileLinks = reply.getByTestId('message-file-link');
    await expect(fileLinks).toHaveCount(2);
    const computed = await fileLinks.evaluateAll((els) =>
      els.map((el) => ({
        userSelect: getComputedStyle(el).userSelect,
        codeUserSelect: el.querySelector('code')
          ? getComputedStyle(el.querySelector('code') as Element).userSelect
          : null,
      })),
    );
    for (const item of computed) {
      expect(item.userSelect).toBe('text');
      if (item.codeUserSelect !== null) expect(item.codeUserSelect).toBe('text');
    }

    const codeLinkBox = await fileLinks.first().boundingBox();
    if (codeLinkBox === null) throw new Error('missing file link box');
    await page.mouse.move(codeLinkBox.x + 12, codeLinkBox.y + codeLinkBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      codeLinkBox.x + Math.min(codeLinkBox.width - 4, 140),
      codeLinkBox.y + codeLinkBox.height / 2,
      { steps: 6 },
    );
    await page.mouse.up();
    await expect(page.getByTestId('artifact-panel')).toHaveCount(0);
    await expect(page.getByTestId('selection-quote-box')).toBeVisible();
    await page.getByTestId('selection-quote-input').press('Escape');
    await page.evaluate(() => window.getSelection()?.removeAllRanges());

    const bubble = reply.locator('[data-slot="reply-bubble"]').first();
    const bBox = await bubble.boundingBox();
    if (bBox === null) throw new Error('missing reply bubble box');
    const clip: BoxRect = {
      x: Math.max(0, Math.floor(bBox.x - 16)),
      y: Math.max(0, Math.floor(bBox.y - 16)),
      width: Math.ceil(bBox.width + 32),
      height: Math.ceil(bBox.height + 32),
    };
    const geom = await bubble.evaluate((el) => {
      const p1 = el.querySelector('p');
      if (p1 === null) throw new Error('missing p1');
      const w = document.createTreeWalker(p1, NodeFilter.SHOW_TEXT);
      let first: Node | null = null;
      let last: Node | null = null;
      for (let n = w.nextNode(); n !== null; n = w.nextNode()) {
        if ((n.textContent ?? '').trim().length > 0) {
          if (first === null) first = n;
          last = n;
        }
      }
      if (first === null || last === null) throw new Error('missing text nodes');
      const r0 = document.createRange();
      r0.setStart(first, 0);
      r0.setEnd(first, Math.min(2, (first.textContent ?? '').length));
      const sb = r0.getBoundingClientRect();
      const r1 = document.createRange();
      const len = (last.textContent ?? '').length;
      r1.setStart(last, Math.max(0, len - 1));
      r1.setEnd(last, len);
      const eb = r1.getBoundingClientRect();
      const linkRects = [...el.querySelectorAll('[data-testid="message-file-link"]')].map((node) => {
        const r = node.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      });
      const statuses = [...el.querySelectorAll('[data-slot="task-mention-status"]')].map((node) => {
        const r = node.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      });
      const box = el.getBoundingClientRect();
      return {
        x0: sb.left + 1,
        y0: sb.top + sb.height / 2,
        x1: eb.right - 1,
        y1: eb.top + eb.height / 2,
        bubbleRect: { x: box.x, y: box.y, width: box.width, height: box.height },
        linkRects,
        statuses,
      };
    });

    const restPng = decodePng(await page.screenshot({ clip, animations: 'disabled' }));
    await page.mouse.move(geom.x0, geom.y0);
    await page.mouse.down();
    await page.mouse.move(geom.x1, geom.y1, { steps: 12 });
    const dragSnap = await readQuoteHighlightSnapshot(page);
    const dragPng = decodePng(await page.screenshot({ clip, animations: 'disabled' }));
    for (const lr of geom.linkRects) {
      expect(countHighlightPixels(restPng, dragPng, clip, lr)).toBeGreaterThan(200);
    }
    for (const sr of geom.statuses) {
      expect(countHighlightPixels(restPng, dragPng, clip, sr)).toBe(0);
    }
    await page.mouse.up();
    await expect(page.getByTestId('selection-quote-box')).toBeVisible();
    await expect(page.getByTestId('selection-quote-input')).toBeFocused();
    const postSnap = await readQuoteHighlightSnapshot(page);
    const postPng = decodePng(await page.screenshot({ clip, animations: 'disabled' }));
    for (const lr of geom.linkRects) {
      expect(countHighlightPixels(restPng, postPng, clip, lr)).toBeGreaterThan(200);
    }
    expect(postSnap).toEqual(dragSnap);
    expect(maskIoU(restPng, dragPng, postPng, clip, geom.bubbleRect)).toBeGreaterThan(
      theme === 'dark' ? 0.95 : 0.98,
    );

    await page.getByTestId('selection-quote-input').press('Enter');
    const quoteChip = page.getByTestId('composer-quote').first();
    await expect(quoteChip).toBeVisible();
    await expect(quoteChip.getByTestId('composer-quote-text')).toContainText(
      'apps/web/src/selection-highlight.ts',
    );
    await quoteChip.hover();
    const hlMeta = await reply.evaluate((root) =>
      [...root.querySelectorAll('[data-reply-highlight]')].map((el) => ({
        slot: el.getAttribute('data-slot'),
        borderRadius: getComputedStyle(el).borderRadius,
        outlineStyle: getComputedStyle(el).outlineStyle,
      })),
    );
    expect(hlMeta.length).toBeGreaterThan(0);
    for (const entry of hlMeta) {
      expect(entry.slot).toBe('message-bubble');
      expect(entry.borderRadius).toContain('18px');
      expect(entry.outlineStyle).toBe('none');
    }
  });

  test(`C40 ${theme}: owner bubble and worker thread bubble keep consistent pre/post highlight and full outer bubble staged hover`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.addInitScript((value) => {
      localStorage.setItem('cairn-theme', value);
    }, theme);
    const now = Date.now();
    const taskParent = taskEntry({
      id: TASK.id,
      seqNum: 10,
      orderIndex: 0,
      title: '主任务：统一气泡高亮',
      phase: 'building',
      section: 'working',
      phaseAt: now - 300_000,
      oarSessionId: TASK.latestBuildId,
      latestBuildId: TASK.latestBuildId,
    });
    const taskChild = taskEntry({
      id: 'todo-child',
      seqNum: 11,
      orderIndex: 1,
      title: '子任务：验证树分支悬停',
      phase: 'todo',
      section: 'up_next',
      phaseAt: now - 100_000,
      blockedBy: [TASK.id],
      sourceTodo: TASK.id,
      oarSessionId: null,
      latestBuildId: null,
    });
    const record = (globalSeq: number, kind: string, payload: unknown) => ({
      sessionId: TASK.latestBuildId,
      runEpoch: 1,
      oarSeq: globalSeq,
      globalSeq,
      at: now - 60_000 + globalSeq,
      kind,
      payload,
    });
    const workerRecords = [
      record(1, 'user', { event: 'user_message', input: '检查工作线程气泡高亮范围' }),
      record(2, 'assistant', {
        text: '工作线程回复与普通气泡共用 `MessageBubble` 和高亮管线。',
        messageId: 'w-2',
      }),
    ];
    await mockLive(
      page,
      {
        threads: [THREAD],
        todos: [taskParent, taskChild],
        tasks: [taskParent, taskChild],
        messages: [
          { id: 'u1', role: 'user', content: '普通用户气泡划词前后保持一致', createdAt: 10 },
          { id: 'a1', role: 'assistant', content: '已建任务 [主任务：统一气泡高亮](todo:todo-1)。', createdAt: 20 },
        ],
      },
      (path, route, json) => {
        if (path === `/api/todos/${TASK.id}`) return json(taskParent);
        if (path === '/api/todos/todo-child') return json(taskChild);
        if (path === `/api/oar/sessions/${TASK.latestBuildId}/records`) {
          return json(sessionRecordsBody(TASK.latestBuildId, workerRecords, route));
        }
        return undefined;
      },
    );

    await page.goto('/app?pane=tasks');
    const userBubble = page.locator('[data-reply-source="u1"]');
    await expect(userBubble).toBeVisible();
    await page.evaluate(() => document.fonts?.ready);

    const ubBox = await userBubble.boundingBox();
    if (ubBox === null) throw new Error('missing user bubble box');
    const ubClip: BoxRect = {
      x: Math.max(0, Math.floor(ubBox.x - 10)),
      y: Math.max(0, Math.floor(ubBox.y - 10)),
      width: Math.ceil(ubBox.width + 20),
      height: Math.ceil(ubBox.height + 20),
    };
    const uTextRect = await userBubble.evaluate((el) => {
      const r = document.createRange();
      r.selectNodeContents(el);
      const b = r.getBoundingClientRect();
      return { x: b.x, y: b.y, width: b.width, height: b.height };
    });
    const uRest = decodePng(await page.screenshot({ clip: ubClip, animations: 'disabled' }));
    await page.mouse.move(ubBox.x + 12, ubBox.y + ubBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(ubBox.x + ubBox.width - 12, ubBox.y + ubBox.height / 2, { steps: 8 });
    const uDragSnap = await readQuoteHighlightSnapshot(page);
    const uDrag = decodePng(await page.screenshot({ clip: ubClip, animations: 'disabled' }));
    await page.mouse.up();
    await expect(page.getByTestId('selection-quote-box')).toBeVisible();
    const uPostSnap = await readQuoteHighlightSnapshot(page);
    const uPost = decodePng(await page.screenshot({ clip: ubClip, animations: 'disabled' }));
    expect(uPostSnap).toEqual(uDragSnap);
    expect(countHighlightPixels(uRest, uDrag, ubClip, uTextRect)).toBeGreaterThan(100);
    expect(countHighlightPixels(uRest, uPost, ubClip, uTextRect)).toBeGreaterThan(100);
    expect(maskIoU(uRest, uDrag, uPost, ubClip, uTextRect)).toBeGreaterThan(
      theme === 'dark' ? 0.95 : 0.98,
    );
    await page.getByTestId('selection-quote-input').press('Enter');
    await page.getByTestId('composer-quote').first().hover();
    await expect(userBubble).toHaveAttribute('data-reply-highlight', '');
    await page.getByTestId('composer-quote-remove').click();

    const relLink = page.locator('[data-slot="task-relation-link"]').first();
    await expect(relLink).toBeVisible();
    const frame = relLink.locator('xpath=ancestor::*[@data-slot="task-row-frame"][1]');
    const fBox = await frame.boundingBox();
    if (fBox === null) throw new Error('missing task frame box');
    const fClip: BoxRect = {
      x: Math.max(0, Math.floor(fBox.x - 4)),
      y: Math.max(0, Math.floor(fBox.y - 4)),
      width: Math.ceil(fBox.width + 8),
      height: Math.ceil(fBox.height + 8),
    };
    const tRest = decodePng(await page.screenshot({ clip: fClip, animations: 'disabled' }));
    await relLink.hover();
    const tHover = decodePng(await page.screenshot({ clip: fClip, animations: 'disabled' }));
    expect(countHighlightPixels(tRest, tHover, fClip, fBox)).toBe(0);

    await page.locator('[data-slot="task-row"]').filter({ hasText: '主任务：统一气泡高亮' }).click();
    const workerReply = page.locator('[data-testid="task-stream-view"] [data-reply-source]').last();
    await expect(workerReply).toBeVisible();
    const wBubble = workerReply.locator('[data-slot="reply-bubble"]').first();
    const wBox = await wBubble.boundingBox();
    if (wBox === null) throw new Error('missing worker bubble box');
    const wClip: BoxRect = {
      x: Math.max(0, Math.floor(wBox.x - 16)),
      y: Math.max(0, Math.floor(wBox.y - 16)),
      width: Math.ceil(wBox.width + 32),
      height: Math.ceil(wBox.height + 32),
    };
    const wRest = decodePng(await page.screenshot({ clip: wClip, animations: 'disabled' }));
    await page.mouse.move(wBox.x + 4, wBox.y + 8);
    await page.mouse.down();
    await page.mouse.move(wBox.x + wBox.width - 4, wBox.y + wBox.height - 8, { steps: 10 });
    const wDragSnap = await readQuoteHighlightSnapshot(page);
    const wDrag = decodePng(await page.screenshot({ clip: wClip, animations: 'disabled' }));
    await page.mouse.up();
    await expect(page.getByTestId('selection-quote-box')).toBeVisible();
    const wPostSnap = await readQuoteHighlightSnapshot(page);
    const wPost = decodePng(await page.screenshot({ clip: wClip, animations: 'disabled' }));
    expect(wPostSnap).toEqual(wDragSnap);
    expect(countHighlightPixels(wRest, wDrag, wClip, wBox)).toBeGreaterThan(2_000);
    expect(maskIoU(wRest, wDrag, wPost, wClip, wBox)).toBeGreaterThan(
      theme === 'dark' ? 0.95 : 0.98,
    );
    await page.getByTestId('selection-quote-input').press('Enter');
    await page
      .locator('[data-testid="task-stream-view"] [data-testid="composer-quote"]')
      .first()
      .hover();
    const workerHl = await workerReply.evaluate((root) =>
      [...root.querySelectorAll('[data-reply-highlight]')].map((el) => ({
        slot: el.getAttribute('data-slot'),
        borderRadius: getComputedStyle(el).borderRadius,
        outlineStyle: getComputedStyle(el).outlineStyle,
      })),
    );
    expect(workerHl.length).toBeGreaterThan(0);
    for (const entry of workerHl) {
      expect(entry.slot).toBe('message-bubble');
      expect(entry.borderRadius).toContain('18px');
      expect(entry.outlineStyle).toBe('none');
    }
  });
}
