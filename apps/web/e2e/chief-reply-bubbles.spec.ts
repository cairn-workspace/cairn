import { expect, type Locator, type Page, test } from '@playwright/test';
import { CHIEF_MACHINE_TABLE_REPLY } from '../src/fixtures/chief.js';
import { mockLive, TASK, THREAD } from './chief-home-mock.js';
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

/**
 * What a reader sees of a reply table: how far it scrolls sideways, which cell text lies past the visible edge of its
 * surface, how many lines each cell takes, and every line break that splits a word that is not a long token.
 */
async function readTable(table: Locator) {
  return table.evaluate((scroller) => {
    const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/u;
    const view = scroller.getBoundingClientRect();
    const edge = view.right - (scroller.offsetWidth - scroller.clientWidth);
    const hidden: string[] = [];
    const midWord: string[] = [];
    const cells = [...scroller.querySelectorAll('th, td')].map((cell) => {
      const chars: { char: string; top: number; right: number }[] = [];
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const text = node.textContent ?? '';
        for (let i = 0; i < text.length; i++) {
          const range = document.createRange();
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          const rect = range.getBoundingClientRect();
          chars.push({ char: text[i] ?? '', top: rect.width > 0 ? rect.top : Number.NaN, right: rect.right });
        }
      }
      const text = chars.map((c) => c.char).join('');
      const breaks: { prev: string; next: string }[] = [];
      let line = Number.NaN;
      chars.forEach((c, i) => {
        if (Number.isNaN(c.top)) return;
        if (c.right > edge + 1) hidden.push(`${text} @ ${c.char}`);
        if (!Number.isNaN(line) && c.top > line + 4) {
          const prev = text[i - 1] ?? '';
          breaks.push({ prev, next: c.char });
          const start = text.slice(0, i).search(/\S*$/);
          const token = text.slice(start).match(/^\S*/)?.[0] ?? '';
          const atBreak = /[\s/-]/.test(prev) || /\s/.test(c.char) || WIDE.test(prev) || WIDE.test(c.char);
          if (!atBreak && token.length < 20) midWord.push(`${text.slice(0, i)}|${text.slice(i)}`);
        }
        line = Number.isNaN(line) || c.top > line + 4 ? c.top : line;
      });
      return { text: text.trim(), lines: breaks.length + 1, breaks };
    });
    return {
      overflow: scroller.scrollWidth - scroller.clientWidth,
      hidden,
      midWord,
      cells,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
}

async function expectFits(table: Locator, name: string) {
  const seen = await readTable(table);
  expect(seen.overflow, `C46: ${name} needs no sideways scroll`).toBeLessThanOrEqual(0);
  expect(seen.hidden, `C46: no text of ${name} lies past its right edge`).toEqual([]);
  expect(seen.midWord, `C46: ${name} breaks no short word mid-word`).toEqual([]);
  expect(seen.pageOverflow, 'the page does not scroll sideways').toBeLessThanOrEqual(0);
  await expect(table, `C46: ${name} is not a scroll region`).not.toHaveAttribute('tabindex');
  await expect(table).not.toHaveAttribute('role');
  return seen;
}

for (const width of [1440, 390]) {
  test(`C46: at ${width}px a 机器 | 文件内容 | 所在目录 reply table shows every column in full, its paths wrapping after a slash`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/app?scenario=chief-machine-table');
    const tables = page.getByTestId('home-c').getByTestId('md-table');
    await expect(tables).toHaveCount(2);
    for (const n of [0, 1]) {
      const seen = await expectFits(tables.nth(n), `the machine table ${n + 1}`);
      const path = seen.cells.find((c) => c.text.startsWith('/Users/alex/'));
      expect(path?.breaks[0]?.prev, 'C46: a path first breaks right after a slash').toBe('/');
      if (width === 1440)
        expect(
          seen.cells.find((c) => c.text === 'Alex-Mac-mini')?.lines,
          'C46: with room to spare a short label stays on one line',
        ).toBe(1);
    }
  });

  test(`C46: at ${width}px a table whose columns cannot fit even wrapped scrolls inside its own surface, its labels on one line`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/app?scenario=chief-table-matrix');
    const wide = page.getByTestId('home-c').getByTestId('md-table').first();
    const seen = await readTable(wide);
    expect(seen.overflow, 'C46: the eight-column table scrolls sideways').toBeGreaterThan(0);
    expect(seen.pageOverflow, 'the page does not scroll sideways').toBeLessThanOrEqual(0);
    expect(seen.midWord).toEqual([]);
    for (const label of ['macmini-runner', 'fix/reply-table', 'claude-sonnet-5', '11-26 23:58:16']) {
      expect(seen.cells.find((c) => c.text === label)?.lines, `C46: "${label}" stays on one line`).toBe(1);
    }
    await expect(wide).toHaveAttribute('tabindex', '0');
    await expect(wide).toHaveAttribute('role', 'region');
    await expect(wide).toHaveAttribute('aria-label', '可横向滚动的表格');
    await expect(wide).toHaveClass(/scroll-fade-h/);
    await expect
      .poll(() => wide.evaluate((node) => Number.parseFloat(getComputedStyle(node).getPropertyValue('--scroll-fade-right') || '0')))
      .toBeGreaterThan(0);
    await wide.focus();
    await expect
      .poll(
        async () => {
          await page.keyboard.press('ArrowRight');
          return wide.evaluate((node) => {
            const last = node.querySelector('thead th:last-child')?.getBoundingClientRect();
            return last !== undefined && last.right <= node.getBoundingClientRect().right + 2;
          });
        },
        { timeout: 5_000, intervals: [50] },
      )
      .toBe(true);
  });
}

test('C46: at 1440px a six-column table of short labels wraps them at spaces and hyphens instead of scrolling, and a table that stops fitting turns into a scroll region and back', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/app?scenario=chief-medium-table');
  const tables = page.getByTestId('home-c').getByTestId('md-table');
  await expect(tables).toHaveCount(2);
  await expectFits(tables.nth(0), 'the six-column table');
  const build = tables.nth(1);
  await expectFits(build, 'the build table');
  await page.setViewportSize({ width: 240, height: 900 });
  await expect(build).toHaveAttribute('tabindex', '0');
  await expect(build).toHaveAttribute('role', 'region');
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(build).not.toHaveAttribute('tabindex');
  await expect(build).not.toHaveAttribute('role');

  await page.goto('/app?scenario=chief-table-matrix');
  const matrix = page.getByTestId('home-c').getByTestId('md-table');
  await expectFits(matrix.nth(1), 'the four-column CJK prose table');
  await expectFits(matrix.nth(2), 'the four-column English prose table');
});

for (const width of [1440, 390]) {
  test(`C46: at ${width}px a prose table and a table of long paths, commands and links fit the reply`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/app?scenario=chief-prose-table');
    const tables = page.getByTestId('home-c').getByTestId('md-table');
    await expect(tables).toHaveCount(2);
    const prose = await expectFits(tables.nth(0), 'the prose table');
    for (const label of ['重试预算', '发送修复', '进行中', '已完成', 'mini']) {
      expect(prose.cells.find((c) => c.text === label)?.lines, `C46: "${label}" stays on one line`).toBe(1);
    }
    const paths = await expectFits(tables.nth(1), 'the path table');
    const url = paths.cells.find((c) => c.text.startsWith('example.com/'));
    expect(url?.text.length, 'C55: a bare link cell shows a short host/…/last label').toBeLessThanOrEqual(40);
  });
}

test('C46: in the task drawer a 机器 | 文件内容 | 所在目录 reply table fits the reply column', async ({
  page,
}) => {
  const at = Date.now() - 60_000;
  const record = (globalSeq: number, kind: string, payload: unknown) => ({
    sessionId: TASK.latestBuildId,
    runEpoch: 1,
    oarSeq: globalSeq,
    globalSeq,
    at: at + globalSeq,
    kind,
    payload,
  });
  const records = [
    record(1, 'user', { event: 'user_message', input: '两台机器各建一个 hello.txt' }),
    record(2, 'assistant', { text: CHIEF_MACHINE_TABLE_REPLY, messageId: 'm-2' }),
  ];
  await mockLive(page, { threads: [THREAD], messages: [], todos: [TASK] }, (path, _route, json) =>
    path === `/api/oar/sessions/${TASK.latestBuildId}/records`
      ? json({ sessionId: TASK.latestBuildId, records, checkpoint: null, latestGlobalSeq: 2, nextBeforeSeq: null })
      : undefined,
  );
  await page.goto(`/app?pane=tasks&task=${TASK.id}`);
  const drawer = page.locator('aside.side-panel');
  const table = drawer.getByTestId('md-table');
  await expect(table).toHaveCount(1);
  await table.scrollIntoViewIfNeeded();
  for (const scheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const frame = await drawer.boundingBox();
    if (frame !== null) await evidenceShot(page, `c46-task-drawer-table-${scheme}.png`, frame);
  }
  await expectFits(table, 'the drawer table');
});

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
  const expanded = page.getByRole('dialog', { name: 'src/app.ts' });
  const body = page.getByTestId('md-code-dialog-body');
  await expect(body).toBeVisible();
  const frame = await expanded.evaluate((dialog) => {
    const title = dialog.querySelector('h2');
    const code = dialog.querySelector('[data-testid="md-code-dialog-body"]');
    return {
      width: dialog.getBoundingClientRect().width,
      title: title === null ? '' : getComputedStyle(title).fontSize,
      border: code === null ? '' : getComputedStyle(code).borderTopWidth,
    };
  });
  expect(frame.width, 'chrome.md: an expanded code block is an L (640px) dialog').toBeLessThanOrEqual(640);
  expect(frame.title).toBe('18px');
  expect(frame.border, 'V4: the code is not framed again inside the dialog').toBe('0px');
  await expect(expanded.getByRole('button', { name: '完成' })).toHaveCount(0);
  await expect(expanded.getByTestId('md-code-dialog-copy')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(body).toHaveCount(0);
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

const GAP_TABLE_REPLY = [
  '多列运行状态：',
  '',
  '| 任务 | 状态 | 耗时 |',
  '| --- | --- | --- |',
  '| 重试预算 | 进行中 | 12s |',
  '| 发送修复 | 已完成 | 4s |',
].join('\n');

const GAP_CODE_REPLY = ['```sh', 'curl -s http://127.0.0.1:8787/healthz', '```'].join('\n');

const GAP_DIFF_GLANCE = {
  todoId: TASK.id,
  path: 'apps/web/src/chief/bubble-runs.ts',
  lines: [
    { kind: 'context', old: 40, new: 40, text: 'if (meetsAtBlock(prevItem, item)) {' },
    { kind: 'add', new: 41, text: '  if (currRun !== undefined) currRun.blockGap = true;' },
    { kind: 'context', old: 42, new: 42, text: '}' },
  ],
};

const GAP_CHART = {
  type: 'bar',
  title: '接口 p95 延迟',
  unit: '毫秒',
  categories: ['列表', '详情'],
  series: [
    { name: '改前', values: [820, 1240], role: 'before' },
    { name: '改后', values: [210, 380], role: 'after' },
  ],
  summary: '平均下降 71%。',
};

const gapBlockRow = (id: string, name: string, block: unknown, at: number) => ({
  id,
  role: 'assistant',
  content: {
    kind: 'toolcall',
    call: {
      id: `c-${id}`,
      name,
      arguments: {},
      startedAt: at,
      result: [{ type: 'text', text: JSON.stringify(block) }],
      endedAt: at + 200,
    },
  },
  createdAt: at,
});

for (const scheme of ['light', 'dark'] as const) {
  for (const width of [1440, 390]) {
    test(`consecutive replies keep a 12px block gap across table and code edges (${scheme}, ${width}px)`, async ({
      page,
    }) => {
      const now = Date.now();
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 960 });
      await mockLive(page, {
        threads: [THREAD],
        messages: [
          { id: 'u-1', role: 'user', content: '看下各任务状态和排查命令', createdAt: now - 120_000 },
          { id: 'r-1', role: 'assistant', content: GAP_TABLE_REPLY, createdAt: now - 100_000 },
          { id: 'r-2', role: 'assistant', content: '排查健康检查用这条命令：', createdAt: now - 95_000 },
          { id: 'r-3', role: 'assistant', content: GAP_CODE_REPLY, createdAt: now - 90_000 },
          { id: 'r-4', role: 'assistant', content: '处理完了。', createdAt: now - 85_000 },
          { id: 'r-5', role: 'assistant', content: '再补一句，日志也正常。', createdAt: now - 80_000 },
        ],
        todos: [],
      });
      await page.goto('/app');
      const stream = page.getByTestId('home-c').getByTestId('chief-stream');
      await expect(stream).toContainText('再补一句，日志也正常。');
      await stream.getByTestId('chief-msg').last().scrollIntoViewIfNeeded();
      await evidenceShot(page, `reply-block-gap-edges-${scheme}-${width}.png`);

      const metrics = await stream.evaluate((root) => {
        const msgs = [...root.querySelectorAll('[data-testid="chief-msg"]')].slice(-5);
        const edge = (el: Element | undefined, pick: 'first' | 'last') => {
          if (el === undefined) return null;
          const blocks = [...el.querySelectorAll('[data-slot="reply-block"]')];
          const target = pick === 'first' ? blocks[0] : blocks.at(-1);
          return target?.getBoundingClientRect() ?? el.getBoundingClientRect();
        };
        const gap = (a: Element | undefined, b: Element | undefined) => {
          const prev = edge(a, 'last');
          const next = edge(b, 'first');
          if (prev === null || next === null) return null;
          return Math.round(next.top - prev.bottom);
        };
        const bubbleStyle = (el: Element | undefined) => {
          const b = el?.querySelector('[data-slot="message-bubble"]');
          if (b == null) return null;
          const css = getComputedStyle(b);
          return {
            topLeft: Number.parseFloat(css.borderTopLeftRadius),
            bottomLeft: Number.parseFloat(css.borderBottomLeftRadius),
          };
        };
        return {
          tableToText: gap(msgs[0], msgs[1]),
          textToCode: gap(msgs[1], msgs[2]),
          codeToText: gap(msgs[2], msgs[3]),
          textToText: gap(msgs[3], msgs[4]),
          r2Corners: bubbleStyle(msgs[1]),
          r4Corners: bubbleStyle(msgs[3]),
          r5Corners: bubbleStyle(msgs[4]),
          pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
        };
      });

      expect(metrics.pageOverflow).toBeLessThanOrEqual(0);
      expect(metrics.tableToText, 'table-ended reply to next reply keeps 12px block gap').toBe(12);
      expect(metrics.textToCode, 'reply to code-started reply keeps 12px block gap').toBe(12);
      expect(metrics.codeToText, 'code-ended reply to next reply keeps 12px block gap').toBe(12);
      expect(metrics.textToText, 'consecutive plain replies still cluster at 2px').toBe(2);
      expect(metrics.r2Corners?.topLeft).toBe(metrics.r2Corners?.bottomLeft);
      expect(metrics.r4Corners?.bottomLeft).toBeLessThan(metrics.r4Corners?.topLeft ?? 0);
      expect(metrics.r5Corners?.topLeft).toBeLessThan(metrics.r5Corners?.bottomLeft ?? 0);
    });
  }
}

for (const scheme of ['light', 'dark'] as const) {
  test(`table reply still joins a following typing row and diff/chart cards without extra gap (${scheme})`, async ({
    page,
  }) => {
    const now = Date.now();
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 1440, height: 960 });

    await mockLive(page, {
      threads: [{ ...THREAD, activeRun: { phase: 'chief' }, turnRunning: true, turnQueue: null }],
      messages: [
        { id: 'u-1', role: 'user', content: '先看状态，顺便帮我继续排查', createdAt: now - 120_000 },
        { id: 'r-1', role: 'assistant', content: GAP_TABLE_REPLY, createdAt: now - 100_000 },
        {
          id: 't-run',
          role: 'assistant',
          content: {
            kind: 'toolcall',
            call: { id: 'c-run', name: 'todo_write', arguments: {}, startedAt: now - 20_000 },
          },
          createdAt: now - 20_000,
        },
      ],
      todos: [],
    });
    await page.goto('/app');
    const stream = page.getByTestId('home-c').getByTestId('chief-stream');
    await expect(stream.getByTestId('typing-dots')).toBeVisible();
    await stream.getByTestId('typing-dots').scrollIntoViewIfNeeded();
    await evidenceShot(page, `reply-table-to-typing-${scheme}.png`);

    const typingGap = await stream.evaluate((root) => {
      const tableBlock = root.querySelector('[data-testid="md-table"]')?.closest('[data-slot="reply-block"]');
      const typing = root.querySelector('[data-testid="typing-dots"]');
      if (tableBlock == null || typing == null) return null;
      return Math.round(typing.getBoundingClientRect().top - tableBlock.getBoundingClientRect().bottom);
    });
    expect(typingGap, 'typing row stays joined at 2px after a table reply').toBe(2);

    await mockLive(page, {
      threads: [THREAD],
      messages: [
        { id: 'u-1', role: 'user', content: '把状态和 diff、图表一起给我看', createdAt: now - 120_000 },
        { id: 'r-1', role: 'assistant', content: GAP_TABLE_REPLY, createdAt: now - 100_000 },
        gapBlockRow('d-1', 'show_diff', { block: 'diff', glance: GAP_DIFF_GLANCE, fallbackMarkdown: '' }, now - 95_000),
        { id: 'r-2', role: 'assistant', content: GAP_TABLE_REPLY, createdAt: now - 90_000 },
        gapBlockRow('c-1', 'show_chart', { block: 'chart', chart: GAP_CHART, fallbackMarkdown: '' }, now - 85_000),
      ],
      todos: [TASK],
    });
    await page.goto('/app');
    await expect(stream.getByTestId('diff-glance')).toBeVisible();
    await expect(stream.getByTestId('chat-chart')).toBeVisible();
    await stream.getByTestId('chat-chart').scrollIntoViewIfNeeded();
    await evidenceShot(page, `reply-table-to-cards-${scheme}.png`);

    const cardGaps = await stream.evaluate((root) => {
      const tables = [...root.querySelectorAll('[data-testid="md-table"]')].map((el) =>
        el.closest('[data-slot="reply-block"]'),
      );
      const diffCard = root.querySelector('[data-testid="chief-chat-block"][data-block="diff"]');
      const chartCard = root.querySelector('[data-testid="chief-chat-block"][data-block="chart"]');
      if (!tables[0] || !tables[1] || !diffCard || !chartCard) return null;
      return {
        tableToDiff: Math.round(diffCard.getBoundingClientRect().top - tables[0].getBoundingClientRect().bottom),
        tableToChart: Math.round(chartCard.getBoundingClientRect().top - tables[1].getBoundingClientRect().bottom),
      };
    });
    expect(cardGaps?.tableToDiff, 'diff card stays joined at 16px (mt-4) after a table reply').toBe(16);
    expect(cardGaps?.tableToChart, 'chart card stays joined at 16px (mt-4) after a table reply').toBe(16);
  });
}
