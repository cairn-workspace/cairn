import { expect, type Locator, type Page, test } from '@playwright/test';
import { HISTORY, mockLive, sessionRecordsBody, TASK, taskEntry, THREAD } from './chief-home-mock';

const REPORT_KEY = 't1/fp-report.html';
const REPORT_HTML = '<!doctype html><html><body><h1>验收报告</h1></body></html>';
const details = (page: Page) => page.getByRole('complementary', { name: '任务', exact: true });
const docked = (page: Page) => page.getByTestId('docked-task-panel');

const OTHER_TASKS = Array.from({ length: 24 }, (_, index) => ({
  ...TASK,
  id: `todo-other-${index}`,
  title: `排在前面的任务 ${index + 1}`,
  latestBuildId: `build-other-${index}`,
  oarSessionId: `build-other-${index}`,
  seqNum: 100 + index,
}));

function workerRecords() {
  const at = Date.now() - 60 * 60_000;
  const record = (globalSeq: number, kind: string, payload: unknown) => ({
    sessionId: TASK.latestBuildId,
    runEpoch: 1,
    oarSeq: globalSeq,
    globalSeq,
    at: at + globalSeq * 1000,
    kind,
    payload,
  });
  const filler = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) =>
      record(from + index, 'assistant', {
        text: `第 ${from + index} 步：检查计数刷新、拖拽排序和看板列宽，把观察到的现象逐条记下来，方便回头对照。`,
        messageId: `m-${from + index}`,
      }),
    );
  return [
    record(1, 'user', { event: 'user_message', input: '修好计数并出验收报告' }),
    ...filler(2, 18),
    record(20, 'assistant', { text: `验收报告在这里：\n![验收报告](attachment:${REPORT_KEY})`, messageId: 'm-20' }),
    ...filler(21, 6),
  ];
}

async function mockWorkspace(page: Page, messages: unknown[] = []) {
  const records = workerRecords();
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: messages as never,
      tasks: [...OTHER_TASKS, TASK].map((todo) => taskEntry({ ...todo, section: 'working' })),
      todos: [...OTHER_TASKS, TASK],
    },
    (path, route, json) => {
      if (path === `/api/oar/sessions/${TASK.latestBuildId}/records`)
        return json(sessionRecordsBody(TASK.latestBuildId, records, route));
      if (path === '/api/attachments/fp-report')
        return route.fulfill({ contentType: 'text/html', body: REPORT_HTML });
      return undefined;
    },
  );
}

function scrollerOf(region: Locator) {
  return region.evaluateHandle((root) => {
    const all = [root, ...root.querySelectorAll<HTMLElement>('*')] as HTMLElement[];
    const found = all.find((el) => {
      const style = getComputedStyle(el);
      return /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 40;
    });
    if (found === undefined) throw new Error('no scroller');
    return found;
  });
}

async function settledScrollTop(scroller: Awaited<ReturnType<typeof scrollerOf>>) {
  const read = () => scroller.evaluate((el) => Math.round((el as HTMLElement).scrollTop));
  let last = await read();
  await expect
    .poll(async () => {
      const next = await read();
      const steady = next === last;
      last = next;
      return steady;
    }, { intervals: [300] })
    .toBe(true);
  return last;
}

async function openDockedReportTask(page: Page) {
  await page.setViewportSize({ width: 1920, height: 900 });
  await page.goto('/app?pane=tasks');
  const list = await scrollerOf(details(page));
  const row = details(page).locator('[data-slot="task-row"]').filter({ hasText: TASK.title });
  await row.scrollIntoViewIfNeeded();
  await row.click();
  await expect(docked(page)).toBeVisible();
  const open = docked(page).getByTestId('chat-artifact-html-open');
  await open.scrollIntoViewIfNeeded();
  await expect(
    docked(page).getByTestId('chat-artifact-html').frameLocator('iframe').locator('h1'),
  ).toHaveText('验收报告');
  await open.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expect(open).toBeInViewport({ ratio: 1 });
  const stream = await scrollerOf(docked(page));
  const streamTop = await settledScrollTop(stream);
  const bottom = await stream.evaluate((el) => (el as HTMLElement).scrollHeight - (el as HTMLElement).clientHeight);
  expect(streamTop).toBeLessThan(bottom - 40);
  const listTop = await list.evaluate((el) => (el as HTMLElement).scrollTop);
  expect(listTop).toBeGreaterThan(0);
  const widths = await panelWidths(page);
  return { open, listTop, streamTop, widths };
}

async function panelWidths(page: Page) {
  return page.evaluate(() =>
    ['[data-testid="docked-task-panel"]', 'aside[aria-label="任务"]'].map((selector) =>
      Math.round(document.querySelector(selector)?.getBoundingClientRect().width ?? 0),
    ),
  );
}

async function expectRestored(
  page: Page,
  before: { listTop: number; streamTop: number; widths: number[] },
) {
  await expect(page.getByTestId('artifact-panel')).toHaveCount(0);
  await expect(docked(page)).toBeVisible();
  await expect.poll(() => panelWidths(page)).toEqual(before.widths);
  await expect(docked(page).getByTestId('task-stream-title')).toHaveText(TASK.title);
  await expect(details(page).getByRole('tab')).toHaveCount(3);
  await expect(page).toHaveURL(/[?&]pane=tasks/);
  await expect(page).toHaveURL(/[?&]task=todo-1/);
  const stream = await scrollerOf(docked(page));
  await expect.poll(() => stream.evaluate((el) => Math.round((el as HTMLElement).scrollTop))).toBe(Math.round(before.streamTop));
  const list = await scrollerOf(details(page));
  await expect.poll(() => list.evaluate((el) => Math.round((el as HTMLElement).scrollTop))).toBe(Math.round(before.listTop));
  await expect(docked(page).getByTestId('chat-artifact-html-open')).toBeFocused();
}

test('closing a report opened from a worker thread returns to that thread and Details as they were, from × after full screen and from Esc', async ({
  page,
}) => {
  await mockWorkspace(page);
  const before = await openDockedReportTask(page);

  await before.open.click();
  await expect(page.getByTestId('artifact-panel')).toBeVisible();
  await expect(page.frameLocator('[data-testid="design-frame"]').locator('h1')).toHaveText('验收报告');
  await page.getByTestId('artifact-full').click();
  await expect(page.getByTestId('artifact-panel')).toHaveAttribute('data-maximized', 'true');
  await page.getByTestId('artifact-close').click();
  await expectRestored(page, before);

  await before.open.click();
  await expect(page.getByTestId('artifact-panel')).toBeVisible();
  await page.keyboard.press('Escape');
  await expectRestored(page, before);

  await before.open.click();
  await expect(page.getByTestId('artifact-panel')).toBeVisible();
  await expect(page.getByTestId('artifact-panel')).not.toHaveAttribute('data-maximized', 'true');
});

test('closing a report opened from the conversation returns the drawer to Details when Details was open, and leaves it closed when it was closed', async ({
  page,
}) => {
  await mockWorkspace(page, [
    ...HISTORY,
    { id: 'm-report', role: 'assistant', content: `报告：\n![验收报告](attachment:${REPORT_KEY})`, createdAt: Date.now() - 1000 },
  ]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/app?pane=tasks');
  const open = page.getByTestId('home-c').getByTestId('chat-artifact-html-open');
  await open.click();
  await expect(page.getByTestId('artifact-panel')).toBeVisible();
  await page.getByTestId('artifact-close').click();
  await expect(page.getByTestId('artifact-panel')).toHaveCount(0);
  await expect(details(page).getByRole('tab')).toHaveCount(3);
  await expect(page).toHaveURL(/[?&]pane=tasks/);
  await expect(open).toBeFocused();

  await page.getByTestId('side-panel-close').click();
  await expect(details(page)).toHaveCount(0);
  await open.click();
  await expect(page.getByTestId('artifact-panel')).toBeVisible();
  await page.getByTestId('artifact-close').click();
  await expect(page.getByTestId('artifact-panel')).toHaveCount(0);
  await expect(details(page)).toHaveCount(0);
  await expect(open).toBeFocused();
});
