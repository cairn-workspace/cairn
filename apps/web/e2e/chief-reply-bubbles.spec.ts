import { expect, type Page, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock.js';
import { evidenceShot } from './evidence';

const ROUTE = '/app?scenario=chief-md-ref';

const reply = (page: Page) =>
  page
    .getByTestId('home-c')
    .getByTestId('chief-msg')
    .filter({ hasText: '这是一段测试用的 Markdown' });

test('one reply is one text block with loose paragraph spacing inside; tables and code are bordered surfaces', async ({
  page,
}) => {
  await page.goto(ROUTE);
  const message = reply(page);
  const blocks = message.locator('[data-slot="reply-block"]');
  await expect(blocks).toHaveCount(5);
  await expect(message.getByTestId('chief-reply-bubble')).toHaveCount(3);
  const bubble = message.getByTestId('chief-reply-bubble').first();
  await expect(bubble).toHaveCSS('padding-left', '0px');
  const inner = await bubble
    .locator('.chat-md-block')
    .evaluateAll((els) => els.map((el) => el.getBoundingClientRect()));
  expect(inner.length).toBe(4);
  for (let i = 1; i < inner.length; i++) {
    const prev = inner[i - 1];
    const next = inner[i];
    if (prev === undefined || next === undefined) continue;
    expect(Math.round(next.top - prev.bottom), `loose gap before inner block ${i}`).toBe(12);
  }
  const boxes = await blocks.evaluateAll((els) => els.map((el) => el.getBoundingClientRect()));
  for (let i = 1; i < boxes.length; i++) {
    const prev = boxes[i - 1];
    const next = boxes[i];
    if (prev === undefined || next === undefined) continue;
    expect(Math.round(next.top - prev.bottom), `gap before block ${i}`).toBe(12);
  }
  const widest = Math.max(...boxes.map((box) => box.width));
  expect(widest).toBeLessThanOrEqual(576);
  const table = message.getByTestId('md-table');
  await expect(table).toHaveCSS('border-top-width', '1px');
  await expect(table.locator('xpath=ancestor::*[@data-slot="reply-bubble"]')).toHaveCount(0);
  await expect(table.locator('td').nth(1)).toHaveCSS('text-align', 'right');
  await expect(message.getByTestId('md-code-block')).toHaveCount(1);
  await evidenceShot(page, 'chief-reply-bubbles.png');
});

test('headings, inline styles, quote and a task list with the dashed-circle and filled-check glyphs render through the parser', async ({ page }) => {
  await page.goto(ROUTE);
  const message = reply(page);
  await expect(message.locator('h1.chat-md-head')).toHaveCSS('font-size', '18px');
  await expect(message.locator('h2.chat-md-head')).toHaveCSS('font-size', '16px');
  await expect(message.locator('em')).toHaveText('斜体');
  await expect(message.locator('del')).toHaveText('删除线');
  await expect(message.getByTestId('md-quote')).toHaveCSS('border-left-width', '3px');
  const boxes = message.getByTestId('md-checkbox');
  await expect(boxes).toHaveCount(2);
  await expect(boxes.nth(0)).not.toBeChecked();
  await expect(boxes.nth(1)).toBeChecked();
  await expect(boxes.nth(1)).toBeDisabled();
  await expect(boxes.nth(0)).toHaveCSS('border-top-style', 'dashed');
  await expect(boxes.nth(0)).toHaveCSS('border-top-left-radius', /e\+\d+px$|^8px$/);
  await expect(boxes.nth(1).locator('svg')).toHaveCount(1);
  await expect(message.getByTestId('md-item-task').nth(1)).toHaveCSS('text-decoration-line', 'line-through');
  await expect(message.getByTestId('md-tasks')).toHaveCount(0);
  const linkInk = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--chat-link)';
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  });
  // Rex's blue accent (95d6b674e): dark #4cabff, light #0667d8.
  expect(['rgb(76, 171, 255)', 'rgb(6, 103, 216)']).toContain(linkInk);
  await expect(message.getByRole('link', { name: '链接示例' })).toHaveCSS('color', linkInk);
  await expect(message.getByRole('link', { name: '链接示例' })).toHaveCSS('text-decoration-line', 'underline');
  await expect(message.getByRole('link', { name: '链接示例' })).toHaveAttribute(
    'href',
    'https://example.com',
  );
  await expect(message).not.toContainText('**');
  await expect(message).not.toContainText('~~');
});

test('C31: a Coordinator reply sits in the grey reply bubble and the owner keeps the sand bubble, both in the one sans', async ({
  page,
}) => {
  await page.goto('/app?scenario=chief-voice');
  const stream = page.getByTestId('home-c').getByTestId('chief-stream');
  const reply = stream.getByTestId('chief-msg').filter({ hasText: '压测结果整理好了' });
  await expect(reply.getByTestId('chief-reply').first()).toBeVisible();
  const look = await page.evaluate(() => {
    const resolve = (prop: 'fontFamily' | 'backgroundColor', value: string) => {
      const probe = document.createElement('div');
      probe.style[prop] = value;
      document.body.append(probe);
      const out = getComputedStyle(probe)[prop];
      probe.remove();
      return out;
    };
    const style = (el: Element | null) => {
      if (el === null) return null;
      const css = getComputedStyle(el);
      return { background: css.backgroundColor, font: css.fontFamily, size: css.fontSize };
    };
    const coordinator = [
      ...document.querySelectorAll(
        '[data-testid="chief-stream"] [data-slot="reply-block"][data-bubble="true"]',
      ),
    ]
      .filter((el) => el.querySelector('.chat-para') !== null)
      .map((el) => ({
        ...style(el.querySelector('[data-slot="message-bubble"]') ?? el),
        text: (el.textContent ?? '').trim().slice(0, 24),
      }));
    const owner = [
      ...document.querySelectorAll(
        '[data-testid="chief-stream"] [data-slot="message-bubble"][data-side="owner"]',
      ),
    ].map(style);
    const table = style(document.querySelector('[data-testid="chief-stream"] [data-testid="md-table"]'));
    const para = document.querySelector('[data-testid="chief-stream"] [data-testid="chief-reply"] .chat-para');
    const item = document.querySelector('[data-testid="chief-stream"] [data-testid="chief-reply"] li');
    const metrics = (el: Element | null) =>
      el === null ? null : { size: getComputedStyle(el).fontSize, family: getComputedStyle(el).fontFamily };
    return {
      sans: resolve('fontFamily', 'var(--font-sans)'),
      sand: resolve('backgroundColor', 'var(--bubble-fill)'),
      grey: resolve('backgroundColor', 'var(--reply-bubble-fill)'),
      serifLeft: [...document.querySelectorAll('[data-testid="chief-stream"] *')].filter((el) =>
        getComputedStyle(el).fontFamily.includes('sourceSerif4'),
      ).length,
      coordinator,
      owner,
      table,
      para: metrics(para),
      item: metrics(item),
    };
  });
  expect(look.coordinator.length).toBeGreaterThanOrEqual(3);
  for (const said of look.coordinator) {
    expect(
      said?.background,
      `C31: the Coordinator reply "${said?.text}" sits on the grey reply surface`,
    ).toBe(look.grey);
    expect(said?.font, 'C31: a Coordinator reply is set in the sans').toBe(look.sans);
  }
  expect(look.serifLeft, 'C31: no serif is left in the conversation').toBe(0);
  expect(look.owner.length).toBe(4);
  for (const own of look.owner) {
    expect(own?.background, 'C31: the owner keeps the sand bubble').toBe(look.sand);
    expect(own?.font, 'C31: the owner bubble is set in the same sans').toBe(look.sans);
    expect(own?.size, 'C31: both sides share one size').toBe(look.coordinator[0]?.size);
  }
  expect(look.table?.font, 'C31: a table stays in the sans').toBe(look.sans);
  expect(look.para, 'C31: reply prose is the bubble size in the sans').toEqual({
    size: look.coordinator[0]?.size,
    family: look.sans,
  });
  expect(look.item?.size, 'C31: a list inside a reply keeps the bubble size').toBe(look.coordinator[0]?.size);
  await expect(stream.getByTestId('md-code-block')).toHaveCount(1);
  await expect(stream.getByTestId('chief-turn-error')).toHaveCount(1);
});

async function measureTable(table: ReturnType<Page['locator']>) {
  return table.evaluate((wrapper) => {
    const bubble = wrapper.closest('[data-slot="message-bubble"]') ?? wrapper;
    const inside = wrapper.getBoundingClientRect();
    const outside = bubble.getBoundingClientRect();
    const beforeScroll = wrapper.scrollLeft;
    wrapper.scrollLeft = wrapper.scrollWidth;
    const reached = wrapper.scrollLeft;
    const lastHead = wrapper.querySelector('thead th:last-child')?.getBoundingClientRect();
    const cells = [...wrapper.querySelectorAll('th, td')].map((cell) => {
      const box = cell.getBoundingClientRect();
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      const rects: DOMRect[] = [];
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(node);
        rects.push(...range.getClientRects());
      }
      rects.sort((a, b) => a.top - b.top);
      let lines = 0;
      let floor = Number.NEGATIVE_INFINITY;
      for (const rect of rects) {
        if ((rect.top + rect.bottom) / 2 <= floor) continue;
        lines += 1;
        floor = rect.bottom;
      }
      let textSpill = 0;
      for (const rect of rects) {
        if (rect.width === 0 || rect.height === 0) continue;
        textSpill = Math.max(
          textSpill,
          Math.ceil(rect.right - box.right),
          Math.ceil(box.left - rect.left),
        );
      }
      return {
        text: (cell.textContent ?? '').trim(),
        width: Math.round(box.width),
        lines,
        textSpill,
      };
    });
    wrapper.scrollLeft = beforeScroll;
    return {
      spill: Math.max(0, Math.round(inside.right - outside.right)),
      overflows: wrapper.scrollWidth > wrapper.clientWidth,
      reached,
      lastShown: lastHead !== undefined && lastHead.right <= inside.right + 2,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      cells,
    };
  });
}

for (const width of [1440, 390]) {
  test(`C46: wide, medium, prose, and multi-column reply tables at ${width}px size cells up to 16rem, keep short words whole, and scroll inside the bubble`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });

    await page.goto('/app?scenario=chief-wide-table');
    const wideLoc = page.getByTestId('home-c').getByTestId('md-table');
    const wide = await measureTable(wideLoc);
    expect(wide.spill, 'wide table stays inside bubble').toBe(0);
    expect(wide.overflows, 'wide table scrolls horizontally inside bubble').toBe(true);
    expect(wide.reached, 'wide table horizontal scroll advances').toBeGreaterThan(0);
    expect(wide.lastShown, 'wide table last column can scroll into view').toBe(true);
    expect(wide.pageOverflow, 'page does not scroll sideways').toBeLessThanOrEqual(0);
    await expect(wideLoc).toHaveAttribute('tabindex', '0');
    await expect(wideLoc).toHaveAttribute('role', 'region');
    await expect(wideLoc).toHaveAttribute('aria-label', '可横向滚动的表格');
    await expect(wideLoc).toHaveClass(/scroll-fade-h/);
    const fadeRight = await wideLoc.evaluate((node) =>
      Number.parseFloat(node.style.getPropertyValue('--scroll-fade-right').trim() || '0'),
    );
    expect(fadeRight, 'overflowing table sets a right horizontal scroll fade').toBeGreaterThan(0);
    await wideLoc.focus();
    await expect(wideLoc).toBeFocused();
    await expect
      .poll(
        async () => {
          await page.keyboard.press('ArrowRight');
          return wideLoc.evaluate((node) => {
            const last = node.querySelector('thead th:last-child')?.getBoundingClientRect();
            return {
              scrollLeft: node.scrollLeft,
              lastVisible: last !== undefined && last.right <= node.getBoundingClientRect().right + 2,
            };
          });
        },
        { timeout: 5_000, intervals: [50] },
      )
      .toMatchObject({ lastVisible: true });
    const scrolledAfterKey = await wideLoc.evaluate((node) => node.scrollLeft);
    expect(scrolledAfterKey, 'keyboard ArrowRight scrolls table').toBeGreaterThan(0);
    for (const label of ['xiechimon', '欧阳小明', 'releasebot']) {
      const cell = wide.cells.find((c) => c.text === label);
      expect(cell?.lines, `short cell "${label}" stays on one line`).toBe(1);
    }
    const wideHeader = wide.cells.find((c) => c.text.startsWith('其他（'));
    expect(wideHeader, 'wide header exists').toBeDefined();
    if (!wideHeader) throw new Error('missing wide header');
    expect(wideHeader.width, 'wide header caps around 16rem + padding').toBeLessThanOrEqual(286);
    expect(wideHeader.lines, 'wide header wraps inside 16rem cell').toBeGreaterThanOrEqual(2);
    expect(wideHeader.textSpill, 'wide header text stays inside cell bounds').toBeLessThanOrEqual(1);

    await page.goto('/app?scenario=chief-medium-table');
    const mediumTables = page.getByTestId('home-c').getByTestId('md-table');
    await expect(mediumTables).toHaveCount(2);
    const medium = await measureTable(mediumTables.nth(0));
    expect(medium.spill).toBe(0);
    expect(medium.pageOverflow).toBeLessThanOrEqual(0);
    for (const label of [
      '发送修复',
      '11-26 23:58:16',
      'macmini-runner',
      'fix/reply-table',
      'passed on retry',
      'claude-sonnet-5',
    ]) {
      const cell = medium.cells.find((c) => c.text === label);
      expect(cell?.lines, `medium table cell "${label}" stays on one line`).toBe(1);
    }
    const shortLoc = mediumTables.nth(1);
    const shortTable = await measureTable(shortLoc);
    expect(shortTable.spill).toBe(0);
    expect(shortTable.pageOverflow).toBeLessThanOrEqual(0);
    if (width === 1440) {
      expect(shortTable.overflows, 'short table fits at 1440px without scrolling').toBe(false);
      await expect(shortLoc).not.toHaveAttribute('tabindex');
      await expect(shortLoc).not.toHaveAttribute('role');
      await expect(shortLoc).not.toHaveAttribute('aria-label');

      await shortLoc.evaluate((node) => {
        const border = node.offsetWidth - node.clientWidth;
        node.style.maxWidth = `${node.scrollWidth - 1 + border}px`;
      });
      await expect(shortLoc).toHaveAttribute('tabindex', '0');
      await expect(shortLoc).toHaveAttribute('role', 'region');
      await expect(shortLoc).toHaveAttribute('aria-label', '可横向滚动的表格');
      const onePxOverflow = await shortLoc.evaluate((node) => node.scrollWidth - node.clientWidth);
      expect(onePxOverflow, 'short table overflow is exactly 1 CSS px').toBe(1);

      await shortLoc.evaluate((node) => {
        node.style.maxWidth = '';
      });
      await expect(shortLoc).not.toHaveAttribute('tabindex');
      await expect(shortLoc).not.toHaveAttribute('role');
      await expect(shortLoc).not.toHaveAttribute('aria-label');

      await page.setViewportSize({ width: 240, height: 900 });
      await expect(shortLoc).toHaveAttribute('tabindex', '0');
      await expect(shortLoc).toHaveAttribute('role', 'region');
      await expect(shortLoc).toHaveAttribute('aria-label', '可横向滚动的表格');
      await shortLoc.focus();
      await expect(shortLoc).toBeFocused();
      await expect
        .poll(
          async () => {
            await page.keyboard.press('ArrowRight');
            return shortLoc.evaluate((node) => {
              const last = node.querySelector('thead th:last-child')?.getBoundingClientRect();
              return {
                scrolled: node.scrollLeft > 0,
                lastVisible: last !== undefined && last.right <= node.getBoundingClientRect().right + 2,
              };
            });
          },
          { timeout: 5_000, intervals: [50] },
        )
        .toEqual({ scrolled: true, lastVisible: true });

      await page.setViewportSize({ width, height: 900 });
      await expect(shortLoc).not.toHaveAttribute('tabindex');
      await expect(shortLoc).not.toHaveAttribute('role');
      await expect(shortLoc).not.toHaveAttribute('aria-label');
    }

    await page.goto('/app?scenario=chief-prose-table');
    const proseTables = page.getByTestId('home-c').getByTestId('md-table');
    await expect(proseTables).toHaveCount(2);
    const prose = await measureTable(proseTables.nth(0));
    expect(prose.spill).toBe(0);
    expect(prose.pageOverflow).toBeLessThanOrEqual(0);
    for (const label of ['重试预算', '发送修复', '进行中', '已完成', 'mini']) {
      const cell = prose.cells.find((c) => c.text === label);
      expect(cell?.lines, `prose sibling short cell "${label}" stays on one line`).toBe(1);
    }
    const longPaths = await measureTable(proseTables.nth(1));
    expect(longPaths.spill).toBe(0);
    expect(longPaths.pageOverflow).toBeLessThanOrEqual(0);
    for (const cell of longPaths.cells) {
      expect(cell.width, `long path/url cell "${cell.text}" caps around 16rem`).toBeLessThanOrEqual(286);
      expect(cell.textSpill, `long path/url cell "${cell.text}" stays inside cell bounds`).toBeLessThanOrEqual(1);
    }
    const urlCell = longPaths.cells.find((c) => c.text.startsWith('example.com/'));
    expect(urlCell?.text.length, 'C55: a bare link cell shows a short host/…/last label').toBeLessThanOrEqual(40);
    for (const prefix of ['pnpm ', 'apps/web/src/']) {
      const wrappedCell = longPaths.cells.find((c) => c.text.startsWith(prefix));
      expect(wrappedCell, `long token cell "${prefix}" exists`).toBeDefined();
      if (!wrappedCell) throw new Error(`missing long token cell ${prefix}`);
      expect(wrappedCell.lines, `long token "${prefix}" wraps onto >=2 lines`).toBeGreaterThanOrEqual(2);
      expect(wrappedCell.textSpill, `long token "${prefix}" stays inside cell bounds`).toBeLessThanOrEqual(1);
    }

    await page.goto('/app?scenario=chief-table-matrix');
    const matrix = page.getByTestId('home-c').getByTestId('md-table');
    await expect(matrix).toHaveCount(3);

    const cjkMidWide = await measureTable(matrix.nth(0));
    expect(cjkMidWide.spill).toBe(0);
    expect(cjkMidWide.overflows).toBe(true);
    expect(cjkMidWide.pageOverflow).toBeLessThanOrEqual(0);
    for (const label of ['macmini-runner', 'fix/reply-table', 'claude-sonnet-5', '11-26 23:58:16']) {
      const cell = cjkMidWide.cells.find((c) => c.text === label);
      expect(cell?.lines, `cjkMidWide short cell "${label}" stays on one line`).toBe(1);
    }
    const cjkNote = cjkMidWide.cells.find((c) => c.text.includes('压测显示跨区链路超时最多'));
    expect(cjkNote, 'cjkMidWide prose cell exists').toBeDefined();
    if (!cjkNote) throw new Error('missing cjkNote cell');
    expect(cjkNote.width, 'cjkMidWide prose cell is not crushed vertically').toBeGreaterThanOrEqual(160);
    expect(cjkNote.width).toBeLessThanOrEqual(286);
    expect(cjkNote.textSpill).toBeLessThanOrEqual(1);

    const manyProseCjk = await measureTable(matrix.nth(1));
    expect(manyProseCjk.spill).toBe(0);
    expect(manyProseCjk.overflows).toBe(true);
    expect(manyProseCjk.pageOverflow).toBeLessThanOrEqual(0);
    for (const cell of manyProseCjk.cells.filter((c) => c.text.length >= 12)) {
      expect(cell.width, `manyProseCjk cell "${cell.text}" stays readable >= 140px`).toBeGreaterThanOrEqual(140);
      expect(cell.width).toBeLessThanOrEqual(286);
    }

    const manyProseEn = await measureTable(matrix.nth(2));
    expect(manyProseEn.spill).toBe(0);
    expect(manyProseEn.overflows).toBe(true);
    expect(manyProseEn.pageOverflow).toBeLessThanOrEqual(0);
    for (const cell of manyProseEn.cells.filter((c) => c.text.length >= 18)) {
      expect(cell.width, `manyProseEn cell "${cell.text}" stays readable >= 140px`).toBeGreaterThanOrEqual(140);
      expect(cell.width).toBeLessThanOrEqual(286);
    }
  });
}

test('consecutive assistant replies separated by thinking or tool calls cluster at 2px like user bubbles, while user-to-assistant stays 24px', async ({
  page,
}) => {
  const now = Date.now();
  await mockLive(page, {
    threads: [THREAD],
    messages: [
      { id: 'u-1', role: 'user', content: '测试', createdAt: now - 120_000 },
      { id: 'u-2', role: 'user', content: '你是什么大模型', createdAt: now - 110_000 },
      {
        id: 'a-1',
        role: 'assistant',
        content: '收到，我在的。有什么需要我做的随时告诉我。',
        createdAt: now - 100_000,
      },
      {
        id: 'a-think',
        role: 'assistant',
        content: [{ type: 'thinking', thinking: '检查 usage 记录' }],
        createdAt: now - 95_000,
      },
      {
        id: 'a-tool',
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: { id: 'tc-1', name: 'read_usage', arguments: {}, result: 'ok' },
        },
        createdAt: now - 92_000,
      },
      {
        id: 'a-2',
        role: 'assistant',
        content: '我查了 usage 记录，我现在使用的是 Gemini 4。',
        createdAt: now - 90_000,
      },
    ],
  });

  await page.goto('/app');
  const stream = page.getByTestId('home-c').getByTestId('chief-stream');
  await expect(stream).toContainText('我查了 usage 记录');

  const userBubbles = stream.locator('[data-slot="message-bubble"][data-side="owner"]');
  const replyBubbles = stream.locator('[data-slot="message-bubble"][data-side="coordinator"]');
  await expect(userBubbles).toHaveCount(2);
  await expect(replyBubbles).toHaveCount(2);

  await expect(userBubbles.nth(0)).toHaveAttribute('data-run', 'first');
  await expect(userBubbles.nth(1)).toHaveAttribute('data-run', 'last');
  await expect(replyBubbles.nth(0)).toHaveAttribute('data-run', 'first');
  await expect(replyBubbles.nth(1)).toHaveAttribute('data-run', 'last');

  const boxes = await page.evaluate(() => {
    const rect = (el: Element | null) => el?.getBoundingClientRect() ?? null;
    const users = [
      ...document.querySelectorAll('[data-testid="chief-stream"] [data-slot="message-bubble"][data-side="owner"]'),
    ].map(rect);
    const replies = [
      ...document.querySelectorAll(
        '[data-testid="chief-stream"] [data-slot="message-bubble"][data-side="coordinator"]',
      ),
    ].map(rect);
    return { users, replies };
  });

  const uGap = Math.round(boxes.users[1]!.top - boxes.users[0]!.bottom);
  const rGap = Math.round(boxes.replies[1]!.top - boxes.replies[0]!.bottom);
  const turnGap = Math.round(boxes.replies[0]!.top - boxes.users[1]!.bottom);

  expect(uGap).toBe(2);
  expect(rGap).toBe(2);
  expect(turnGap).toBe(24);

  const corners = await page.evaluate(() => {
    const radius = (el: Element | null) => {
      const style = el === null ? null : getComputedStyle(el);
      return style === null
        ? null
        : {
            topLeft: Number.parseFloat(style.borderTopLeftRadius),
            bottomLeft: Number.parseFloat(style.borderBottomLeftRadius),
          };
    };
    const blocks = [
      ...document.querySelectorAll(
        '[data-testid="chief-stream"] [data-slot="message-bubble"][data-side="coordinator"]',
      ),
    ];
    return { first: radius(blocks[0] ?? null), last: radius(blocks.at(-1) ?? null) };
  });
  expect(corners.first?.bottomLeft).toBeLessThan(corners.first?.topLeft ?? 0);
  expect(corners.last?.topLeft).toBeLessThan(corners.last?.bottomLeft ?? 0);
});

test('Coordinator code is separate from the grey reply bubble and carries its name at the top-left', async ({
  page,
}) => {
  await mockLive(page, {
    threads: [THREAD],
    messages: [
      { id: 'ask', role: 'user', content: '看下 uptime 的输出', createdAt: 10 },
      {
        id: 'answer',
        role: 'assistant',
        content: [
          'uptime 的输出如下：',
          '',
          '```',
          ' 10:32:01 up 3 days,  2 users,  load average: 0.41, 0.38, 0.32',
          '```',
          '',
          '源码在这里：',
          '',
          '```ts title="src/app.ts"',
          'export const started = true',
          '```',
          '',
          '```json',
          '{"ok":true}',
          '```',
          '',
          '| 文件 | 行数 |',
          '| --- | --- |',
          '| app.ts | 12 |',
        ].join('\n'),
        createdAt: 20,
      },
    ],
    todos: [],
  });
  await page.goto('/app');
  const stream = page.getByTestId('home-c').getByTestId('chief-stream');
  const reply = stream.getByTestId('chief-msg').filter({ hasText: 'uptime 的输出如下' });
  const bare = reply.getByTestId('md-code-block').first();
  const named = reply.getByTestId('md-code-block').nth(1);
  const json = reply.getByTestId('md-code-block').nth(2);

  await expect(reply.getByTestId('chief-reply-bubble')).toHaveCount(2);
  const shell = await bare.evaluate((el) => {
    const bubble = el.closest('[data-slot="message-bubble"]');
    const text = el.closest('[data-slot="reply-blocks"]')?.querySelector('[data-testid="chief-reply-bubble"]');
    const box = el.getBoundingClientRect();
    const textBox = text?.getBoundingClientRect() ?? null;
    const block = el.closest('[data-slot="reply-block"]');
    return {
      shell: bubble === null ? null : getComputedStyle(bubble).backgroundColor,
      block: block === null ? null : getComputedStyle(block).backgroundColor,
      left: Math.round(box.left),
      blockLeft: block === null ? null : Math.round(block.getBoundingClientRect().left),
      textLeft: textBox === null ? null : Math.round(textBox.left),
    };
  });
  expect(shell.shell).toBeNull();
  expect(shell.block).toBe('rgba(0, 0, 0, 0)');
  expect(shell.textLeft).not.toBeNull();
  expect(shell.left).toBe(shell.blockLeft);

  await expect(bare.getByTestId('md-code-lang')).toHaveText('代码');
  await expect(named.getByTestId('md-code-lang')).toHaveText('src/app.ts');
  await expect(json.getByTestId('md-code-lang')).toHaveText('json');
  await expect(named.getByTestId('md-code-expand')).toBeVisible();
  await expect(named.getByTestId('md-code-copy')).toBeVisible();
  await expect(named.locator('xpath=ancestor::*[@data-slot="reply-bubble"]')).toHaveCount(0);

  const painted = await reply.evaluate((el) => {
    const table = el.querySelector('table');
    const tableBubble = table?.closest('[data-slot="message-bubble"]') ?? null;
    const textBubble =
      el
        .querySelector('[data-testid="chief-reply-bubble"]')
        ?.closest('[data-slot="message-bubble"]') ?? null;
    return {
      table: tableBubble === null ? null : getComputedStyle(tableBubble).backgroundColor,
      text: textBubble === null ? null : getComputedStyle(textBubble).backgroundColor,
    };
  });
  expect(painted.table, 'C31: a table stands outside the grey reply bubble').toBeNull();
  expect(painted.text).not.toBeNull();

  await named.getByTestId('md-code-expand').click();
  await expect(page.getByTestId('md-code-dialog-body')).toBeVisible();
  await expect(page.getByTestId('md-code-done')).toHaveText('完成');
  await page.getByTestId('md-code-done').click();
  await evidenceShot(page, 'chief-reply-code-own-surface.png');
});

const SIX_STEPS_REPLY = [
  '按 probe-deploy-turn-live 这个部署验证类项目来理解，接下来 6 步可以这样安排：',
  '',
  ...[
    ['明确验证目标与范围', '梳理项目要验证的部署链路、涉及环境、成功标准和不做事项，形成一页简短说明，避免后续执行时边界不断扩大。'],
    ['补齐现状盘点', '检查项目仓库、任务记录、运行环境和已有验证结果，确认哪些环节已经可用、哪些还缺证据，把结论整理成简短清单作为分工基线。'],
    ['设计最小验证路径', '围绕一次真实部署轮转设计最小闭环，包括触发、执行、状态回报、结果落盘和异常退出，优先保证链路完整，而不是一开始覆盖所有场景。'],
    ['实施并记录证据', '按最小路径跑通流程，保存关键日志、时间、版本号、输出截图或链接，确保每步都有可追溯证据；失败时保留现场，便于定位根因。'],
    ['复盘问题并修复', '汇总验证中暴露的问题，按阻塞程度排序，先处理影响主链路的缺陷，再补边界情况；每次修复后重新验证，确认没有引入新的回归。'],
    ['固化结论与后续机制', '把最终结论、操作步骤、已知限制和复跑方法写入项目文档，必要时建立后续检查任务，让之后的人可以按同一套流程重复验证。'],
  ].flatMap(([title, body], i) => [`${i + 1}. **${title}**  `, `   ${body}`]),
  '',
  '一句话总结：接下来应先收敛目标和现状，再跑通最小真实验证闭环，最后用证据驱动修复，并把可复用流程沉淀下来。',
].join('\n');

const STEPS_REPLY = [
  '我当时是按 3 步做的，说清楚一点是这样：',
  '',
  '1. **先检查仓库现状**  ',
  '   看一下目录里有没有已有代码、README、依赖约定或项目风格，避免新文件和现有结构冲突。',
  '   - 目录结构',
  '   - 依赖约定',
  '',
  '2. **实现核心脚本 `worktime.py`**  ',
  '   用 Python 标准库写一个命令行工具，默认把今天 `18:00` 当作下班时间。',
  '',
  '3. **补一份 README**  ',
  '   写明怎么运行、怎么自定义下班时间。',
  '',
  '```mermaid',
  'flowchart LR',
  '  A[看仓库] --> B[写 worktime.py]',
  '  B --> C[补 README]',
  '  C --> D[实际跑一遍]',
  '```',
  '',
  '| 步骤 | 用时 |',
  '| --- | --- |',
  '| 第一次运行 | 43.8 秒 |',
  '| 第二次运行 | 1.5 秒 |',
  '',
  '现在 `python3 worktime.py` 就能看效果。',
].join('\n');

for (const scheme of ['light', 'dark'] as const) {
  for (const width of [1440, 390]) {
    test(`C31: lists of any length stay in the one grey reply bubble while mermaid diagrams and tables stand outside it (${scheme}, ${width}px)`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 1100 });
      await mockLive(page, {
        threads: [THREAD],
        messages: [
          { id: 'ask-six', role: 'user', content: '帮我把这个项目接下来要做的事整理成 6 步，并用一句话总结。', createdAt: 10 },
          { id: 'six', role: 'assistant', content: SIX_STEPS_REPLY, createdAt: 20 },
          { id: 'ask', role: 'user', content: '先说说你打算分几步、每步做什么', createdAt: 30 },
          { id: 'answer', role: 'assistant', content: STEPS_REPLY, createdAt: 40 },
        ],
        todos: [],
      });
      await page.goto('/app');
      const stream = page.getByTestId('home-c').getByTestId('chief-stream');
      const six = stream.getByTestId('chief-msg').filter({ hasText: '接下来 6 步可以这样安排' });
      await expect(six.getByTestId('chief-reply-bubble'), 'C31: intro, list and summary are one bubble').toHaveCount(1);
      const wrapped = await six.evaluate((el) => {
        const bubble = el.querySelector('[data-testid="chief-reply-bubble"]');
        const list = el.querySelector('[data-testid="md-list-ordered"]');
        const paras = bubble === null ? [] : [...bubble.querySelectorAll(':scope .chat-para')];
        return {
          listInside: list !== null && bubble !== null && bubble.contains(list),
          items: list?.querySelectorAll(':scope > li').length ?? 0,
          intro: paras.some((p) => (p.textContent ?? '').includes('接下来 6 步')),
          summary: paras.some((p) => (p.textContent ?? '').startsWith('一句话总结')),
          blocks: el.querySelectorAll('[data-slot="reply-block"]').length,
        };
      });
      expect(wrapped.listInside, 'C31: a list with bold titles and multi-line items sits inside the bubble').toBe(true);
      expect(wrapped.items).toBe(6);
      expect(wrapped.intro, 'C31: the intro shares the bubble with the list').toBe(true);
      expect(wrapped.summary, 'C31: the summary shares the bubble with the list').toBe(true);
      expect(wrapped.blocks, 'C31: the reply is one piece, not three').toBe(1);
      await six.scrollIntoViewIfNeeded();
      await evidenceShot(page, `chief-reply-list-in-bubble-${scheme}-${width}.png`);

      const reply = stream.getByTestId('chief-msg').filter({ hasText: '我当时是按 3 步做的' });
      const diagram = reply.getByTestId('md-mermaid');
      await expect(diagram).toHaveAttribute('data-state', 'drawn');
      await expect(diagram.getByTestId('md-mermaid-diagram').locator('svg')).toBeVisible();
      await expect(reply.getByTestId('chief-reply-bubble')).toHaveCount(2);
      const placed = await reply.evaluate((el) => {
        const outside = (selector: string) => {
          const node = el.querySelector(selector);
          return node === null ? null : node.closest('[data-slot="message-bubble"]') === null;
        };
        return {
          list: outside('[data-testid="md-list-ordered"]'),
          nested: outside('[data-testid="md-list-ordered"] ul'),
          mermaid: outside('[data-testid="md-mermaid"]'),
          table: outside('[data-testid="md-table"]'),
          pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      expect(placed.list, 'C31: a list followed by a diagram stays in the bubble').toBe(false);
      expect(placed.nested, 'C31: a nested list stays in the bubble').toBe(false);
      expect(placed.mermaid, 'C31: a mermaid diagram stands outside the bubble').toBe(true);
      expect(placed.table, 'C31: a table stands outside the bubble').toBe(true);
      expect(placed.pageOverflow, 'the page does not scroll sideways').toBeLessThanOrEqual(0);
      const theme = await diagram.getByTestId('md-mermaid-diagram').evaluate((el) => {
        const own = getComputedStyle(el);
        return {
          bg: own.getPropertyValue('--pele-bg').trim(),
          fg: own.getPropertyValue('--pele-fg').trim(),
          background: own.getPropertyValue('--background').trim(),
          foreground: own.getPropertyValue('--foreground').trim(),
        };
      });
      expect(theme.bg, 'pele draws on the Cairn background token').toBe(theme.background);
      expect(theme.fg, 'pele draws with the Cairn foreground token').toBe(theme.foreground);
      await reply.scrollIntoViewIfNeeded();
      await evidenceShot(page, `chief-reply-blocks-outside-${scheme}-${width}.png`);
    });
  }
}
