import { expect, type Locator, type Page, test } from '@playwright/test';
import { mockLive, type Row, sessionRecordsBody, TASK, THREAD } from './chief-home-mock';

const reply = (n: number) =>
  `第 ${n} 条回复。先说结论：这一处已经改好，验收步骤写在下面。${'接着补充说明这次改动的范围和验证方法，'.repeat(4)}`;

const ROWS: Row[] = Array.from({ length: 40 }, (_, n) => ({
  id: `r${n}`,
  role: n % 2 === 0 ? 'user' : 'assistant',
  content: n % 2 === 0 ? `第 ${n} 个问题：这一段要看完再决定怎么改。` : reply(n),
  createdAt: 100 + n,
}));

const streamUrl = `/api/conversations/${THREAD.id}/stream`;

test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

async function openLongChat(page: Page, messages: Row[] = [...ROWS]) {
  await mockLive(page, { threads: [THREAD], messages });
  await page.goto('/app');
  const body = page.getByTestId('home-c').getByTestId('chief-body');
  await expect(body.getByText(reply(39).slice(0, 12))).toBeVisible();
  await page.evaluate(() => document.fonts?.ready);
  return body;
}

const SESSION = TASK.latestBuildId;
const at = Date.now() - 600_000;
const RECORDS = Array.from({ length: 40 }, (_, n) => ({
  sessionId: SESSION,
  runEpoch: 1,
  oarSeq: n + 1,
  globalSeq: n + 1,
  at: at + n * 1000,
  kind: n % 2 === 0 ? 'user' : 'assistant',
  payload:
    n % 2 === 0
      ? { agentPath: [], text: `第 ${n} 步：先确认这一段再往下。` }
      : { agentPath: [], text: reply(n), messageId: `w${n}` },
}));

async function openWorkerThread(page: Page) {
  await mockLive(page, { threads: [THREAD], messages: [], todos: [{ ...TASK, phase: 'building' }] }, (path, route, json) => {
    if (path === `/api/oar/sessions/${SESSION}/records`) return json(sessionRecordsBody(SESSION, RECORDS, route));
    if (path === `/api/oar/sessions/${SESSION}`)
      return json({
        session: {
          id: SESSION,
          teamId: 't1',
          kind: 'worker',
          status: 'active',
          runtime: 'pi',
          runtimeSessionId: 'rt-1',
          machineId: 'm-ready',
          runEpoch: 1,
          nextGlobalSeq: 41,
          epochCursors: {},
          checkpointEveryRecords: 50,
          disposeAfterIdleMs: null,
          createdAt: at,
          updatedAt: at,
          closedAt: null,
        },
      });
    return undefined;
  });
  await page.goto(`/app?pane=tasks&task=${TASK.id}`);
  const view = page.getByTestId('task-stream-view');
  await expect(view.getByText(reply(39).slice(0, 12))).toBeVisible();
  await page.evaluate(() => document.fonts?.ready);
  return view.getByTestId('chief-body');
}

const message = (body: Locator, n: number) =>
  body.locator('[data-reply-source]').filter({ hasText: `第 ${n} 条回复` });

const bubble = (body: Locator, n: number) =>
  message(body, n).locator('[data-slot="reply-bubble"], [data-testid="chief-bubble"]').first();

async function drag(page: Page, from: Locator, to: Locator) {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  if (a === null || b === null) throw new Error('no box');
  await page.mouse.move(a.x + 6, a.y + 10);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width - 6, b.y + b.height - 8, { steps: 8 });
  await page.mouse.up();
}

async function wheel(page: Page, over: Locator, dy: number) {
  const box = await over.boundingBox();
  if (box === null) throw new Error('no scroller');
  await page.mouse.move(box.x + box.width / 2, box.y + 80);
  const before = await over.evaluate((el) => el.scrollTop);
  for (let moved = 0; moved < Math.abs(dy); moved += 100) {
    await page.mouse.wheel(0, Math.sign(dy) * 100);
  }
  await expect.poll(() => over.evaluate((el) => el.scrollTop)).not.toBe(before);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

const marked = (page: Page) =>
  page.evaluate(() => {
    const bag = CSS.highlights.get('cairn-quote');
    return bag === undefined ? '' : [...new Set([...bag].map((range) => range.toString()))].join('');
  });
const selected = (page: Page) => page.evaluate(() => document.getSelection()?.toString() ?? '');

async function quotedSelection(page: Page, body: Locator, n: number) {
  await bubble(body, n).scrollIntoViewIfNeeded();
  await drag(page, bubble(body, n), bubble(body, n));
  const box = page.getByTestId('selection-quote-box');
  await expect(box).toBeVisible();
  const text = await marked(page);
  expect(text.length).toBeGreaterThan(20);
  return { box, text };
}

test('a selection in a reply is still there, with its quote box, after scrolling up and back down', async ({
  page,
}) => {
  const body = await openLongChat(page);
  const { box, text } = await quotedSelection(page, body, 37);

  await wheel(page, body, -300);
  await wheel(page, body, 300);

  await expect.poll(() => marked(page)).toBe(text);
  await expect(box).toHaveCSS('opacity', '1');
  await expect(box.getByTestId('selection-quote-input')).toBeFocused();
});

test('a quoted selection scrolled far out of view comes back with what was typed in its box', async ({
  page,
}) => {
  const body = await openLongChat(page);
  const { box, text } = await quotedSelection(page, body, 37);
  const input = box.getByTestId('selection-quote-input');
  await input.fill('先看上面');

  await wheel(page, body, -3000);
  await expect(message(body, 37)).toHaveCount(0);
  await expect(box).toHaveCSS('opacity', '0');
  await wheel(page, body, 3000);

  await expect(message(body, 37)).toBeVisible();
  await expect.poll(() => marked(page)).toBe(text);
  await expect(box).toHaveCSS('opacity', '1');
  await expect(input).toHaveValue('先看上面');
  await expect(input).toBeFocused();
});

test('a selection across several messages survives scrolling all of it out of view and back, and ends on a click elsewhere', async ({
  page,
}) => {
  const body = await openLongChat(page);
  await drag(page, bubble(body, 35), bubble(body, 37));
  const text = await selected(page);
  expect(text).toContain('第 35 条回复');
  expect(text).toContain('第 37 条回复');

  await wheel(page, body, -3000);
  await expect(message(body, 35)).toHaveCount(0);
  await wheel(page, body, 3000);
  await expect(message(body, 37)).toBeVisible();
  await expect.poll(() => selected(page)).toBe(text);

  await wheel(page, body, -3000);
  const elsewhere = await body.locator('[data-reply-source] [data-slot="reply-bubble"]').first().boundingBox();
  if (elsewhere === null) throw new Error('nothing to click');
  await page.mouse.click(elsewhere.x + 10, elsewhere.y + 10);
  await wheel(page, body, 3000);
  await expect(message(body, 37)).toBeVisible();
  expect(await selected(page)).toBe('');
});

test('holding the button while scrolling up keeps where the drag started', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'WebKit does not scroll on the wheel while a drag holds the button');
  const body = await openLongChat(page);
  await bubble(body, 37).scrollIntoViewIfNeeded();
  const start = await bubble(body, 37).boundingBox();
  if (start === null) throw new Error('no box');
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2, start.y + 4, { steps: 5 });
  for (let step = 0; step < 25; step++) await page.mouse.wheel(0, -100);
  await expect(message(body, 37)).toHaveCount(0);
  await page.mouse.move(start.x + 40, start.y + 20, { steps: 5 });
  await page.mouse.up();
  await expect(message(body, 5)).toBeVisible();

  await wheel(page, body, 6000);
  await expect(message(body, 37)).toBeVisible();
  await expect.poll(() => selected(page)).toContain(reply(35));
  expect(await selected(page)).toContain('第 37 条回复。');
});

test('a quoted selection stays while a new reply streams in below it', async ({ page }) => {
  const messages = [...ROWS];
  const body = await openLongChat(page, messages);
  const { box, text } = await quotedSelection(page, body, 39);
  await expect
    .poll(() =>
      page.evaluate((u) => window.__es.some((es) => es.url.includes(u) && es.readyState === 1), streamUrl),
    )
    .toBe(true);
  const streamed: Row = { id: 'r40', role: 'assistant', content: `${reply(40)}\n\n${reply(41)}\n\n${reply(42)}`, createdAt: 200 };
  messages.push(streamed);
  const height = await body.evaluate((el) => el.scrollHeight);
  await page.evaluate(
    ([u, ev]) =>
      window.__es
        .filter((es) => es.url.includes(u as string) && es.readyState === 1)
        .forEach((es) => es.emit(ev)),
    [streamUrl, { type: 'message', message: streamed }] as const,
  );
  await expect.poll(() => body.evaluate((el) => el.scrollHeight)).toBeGreaterThan(height + 200);

  await expect.poll(() => marked(page)).toBe(text);
  await expect(box).toBeVisible();
});

test('a selection in a worker thread keeps its quote box after scrolling up and back down', async ({
  page,
}) => {
  const body = await openWorkerThread(page);
  const { box, text } = await quotedSelection(page, body, 37);

  await wheel(page, body, -300);
  await wheel(page, body, 300);

  await expect.poll(() => marked(page)).toBe(text);
  await expect(box).toHaveCSS('opacity', '1');
});

test('dragging the scrollbar away and back keeps a quoted selection', async ({ page }) => {
  const body = await openLongChat(page);
  const { box, text } = await quotedSelection(page, body, 37);
  const bar = await body.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return {
      x: rect.right - 3,
      y: rect.top + (el.scrollTop / el.scrollHeight) * el.clientHeight + 10,
      top: el.scrollTop,
      width: el.offsetWidth - el.clientWidth,
    };
  });
  test.skip(bar.width === 0, 'this engine draws an overlay scrollbar that takes no room to press');
  await page.mouse.move(bar.x, bar.y);
  await page.mouse.down();
  await page.mouse.move(bar.x, bar.y - 120, { steps: 6 });
  await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBeLessThan(bar.top - 100);
  await page.mouse.move(bar.x, bar.y, { steps: 6 });
  await page.mouse.up();

  await expect.poll(() => marked(page)).toBe(text);
  await expect(box).toHaveCSS('opacity', '1');
});
