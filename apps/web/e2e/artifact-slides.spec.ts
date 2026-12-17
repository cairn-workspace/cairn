import { expect, type Page, test } from '@playwright/test';
import { mockLive, TASK, THREAD } from './chief-home-mock';

const DECK_TASK = { ...TASK, id: 'todo-s', title: '整理 Q3 复盘幻灯片', phase: 'done', seqNum: 31 };

const DECK = `<!doctype html><html data-slides><head><style>.slide{padding:120px;font:64px sans-serif}</style></head><body>
<section class="slide cover"><h1>Q3 复盘</h1><p>2026 年第三季度</p></section>
<section class="slide"><h2>本季目标</h2><input aria-label="slide-input" /></section>
<section class="slide"><h2>收入</h2><div><b>¥1,280 万</b> 同比 +18%</div></section>
</body></html>`;

const LANDING = `<!doctype html><html><body><h1>Cairn 定价</h1><section class="slide"><p>轮播：每月 ¥99</p></section><section class="slide"><p>轮播：团队版</p></section></body></html>`;

const SHORT = `<!doctype html><html data-slides><body><section class="slide"><h1>只剩封面</h1></section></body></html>`;

type Comment = Record<string, unknown> & { id: string; pin: number; status: string };

function seeded(id: string, pin: number, anchor: Record<string, unknown> | null, note: string): Comment {
  return {
    id,
    todoId: DECK_TASK.id,
    fileName: 'q3-review.html',
    versionId: 'ver-s2',
    versionSeq: 2,
    pin,
    viewport: 'desktop',
    selector: 'h1',
    elementId: '',
    label: 'h1',
    text: 'Q3 复盘',
    note,
    markAttachmentId: null,
    anchor,
    status: 'open',
    messageId: null,
    sentAt: null,
    handledSeq: null,
    createdAt: Date.now() - 30_000,
    updatedAt: Date.now() - 30_000,
  };
}

async function openFile(page: Page, fileName: string, html: string, comments: Comment[] = []) {
  const state = { comments, posts: [] as Record<string, unknown>[] };
  const version = (seq: number, body: string) => ({
    id: `ver-s${seq}`,
    todoId: DECK_TASK.id,
    fileName,
    seq,
    attachmentId: 'att-deck',
    sizeBytes: body.length,
    source: 'agent',
    restoredFromSeq: null,
    createdAt: Date.now() - (3 - seq) * 60_000,
  });
  const older = version(1, SHORT);
  const current = version(2, html);
  const pages: Record<string, string> = { [older.id]: SHORT, [current.id]: html };
  const base = `/api/todos/${DECK_TASK.id}/design`;
  await mockLive(page, { threads: [THREAD], messages: [], todos: [DECK_TASK] } as Parameters<typeof mockLive>[1], (path, route, json) => {
    const method = route.request().method();
    if (path === '/api/attachments/att-deck/artifact')
      return json({
        todoId: DECK_TASK.id,
        fileName,
        kind: 'page',
        versionId: current.id,
        versionSeq: 2,
        versionCount: 2,
        openComments: 0,
      });
    if (path === `/api/todos/${DECK_TASK.id}`) return json(DECK_TASK);
    if (path === base)
      return json({
        pages: [{ fileName, current, versionCount: 2, openComments: 0, shareToken: null }],
        shareOrigin: null,
      });
    if (path === `${base}/${fileName}/versions`) return json([older, current]);
    if (path === `${base}/${fileName}/comments`) return json(state.comments);
    if (path === `${base}/comments` && method === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      state.posts.push(body);
      const row: Comment = {
        ...body,
        id: `cmt-${state.comments.length + 1}`,
        todoId: DECK_TASK.id,
        fileName,
        versionSeq: 2,
        pin: state.comments.length + 1,
        markAttachmentId: null,
        anchor: body.anchor ?? null,
        status: 'open',
        messageId: null,
        sentAt: null,
        handledSeq: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      state.comments = [...state.comments, row];
      return json(row, 201);
    }
    const pageId = /^\/api\/design\/versions\/([^/]+)\/page$/.exec(path)?.[1];
    if (pageId !== undefined && pages[pageId] !== undefined)
      return route.fulfill({ status: 200, contentType: 'text/html', body: pages[pageId] });
    return undefined;
  });
  await page.goto(`/app?artifact=att-deck.html&artifactName=${encodeURIComponent(fileName)}`);
  const panel = page.getByTestId('artifact-panel');
  return { panel, frame: panel.getByTestId('design-frame').contentFrame(), state };
}

test('a page whose carousel uses section.slide, without the deck mark, opens as a page', async ({ page }) => {
  const { panel, frame } = await openFile(page, 'pricing.html', LANDING);
  await expect(frame.getByRole('heading', { name: 'Cairn 定价' })).toBeVisible();
  await expect(frame.getByText('轮播：团队版')).toBeVisible();
  await expect(panel.getByTestId('design-viewport-mobile')).toHaveCount(1);
  await expect(panel.getByTestId('artifact-slides')).toHaveCount(0);
  await expect(panel.getByTestId('artifact-deck-position')).toHaveCount(0);
});

test('an HTML deck shows one 16:9 slide at a time and pages with the pager and the keyboard', async ({ page }) => {
  const { panel, frame } = await openFile(page, 'q3-review.html', DECK);
  const position = panel.getByTestId('artifact-deck-position');
  await expect(position).toHaveText('1 / 3');
  await expect(frame.getByRole('heading', { name: 'Q3 复盘' })).toBeVisible();
  await expect(frame.getByRole('heading', { name: '收入' })).toBeHidden();
  await expect(panel.getByTestId('design-viewport-mobile')).toHaveCount(0);
  const box = await panel.getByTestId('design-stage').boundingBox();
  if (box === null) throw new Error('stage not laid out');
  expect(Math.abs(box.width / box.height - 16 / 9)).toBeLessThan(0.01);
  await expect(panel.getByTestId('artifact-deck-prev')).toBeDisabled();

  await panel.getByTestId('artifact-deck-next').click();
  await expect(position).toHaveText('2 / 3');
  await expect(frame.getByRole('heading', { name: '本季目标' })).toBeVisible();
  await expect(frame.getByRole('heading', { name: 'Q3 复盘' })).toBeHidden();

  await frame.getByRole('textbox', { name: 'slide-input' }).fill('x');
  await frame.getByRole('textbox', { name: 'slide-input' }).press('ArrowRight');
  await expect(position).toHaveText('2 / 3');

  await frame.getByRole('heading', { name: '本季目标' }).click();
  await page.keyboard.press('ArrowRight');
  await expect(position).toHaveText('3 / 3');
  await expect(panel.getByTestId('artifact-deck-next')).toBeDisabled();
  await page.keyboard.press('ArrowRight');
  await expect(position).toHaveText('3 / 3');

  await panel.getByTestId('artifact-deck-prev').click();
  await page.keyboard.press('ArrowLeft');
  await expect(position).toHaveText('1 / 3');
});

test('present fills the screen with the deck, Esc never closes the panel, and leaving full screen keeps the slide', async ({ page }) => {
  const { panel } = await openFile(page, 'q3-review.html', DECK);
  await panel.getByTestId('artifact-deck-next').click();
  await panel.getByTestId('artifact-deck-present').click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement?.getAttribute('data-testid') ?? null))
    .toBe('artifact-slides');
  await expect(panel.getByTestId('artifact-deck-present')).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await expect(panel.getByTestId('artifact-deck-position')).toHaveText('3 / 3');
  await page.keyboard.press('Escape');
  await expect(panel).toBeVisible();
  await page.evaluate(() => (document.fullscreenElement === null ? undefined : document.exitFullscreen()));
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('artifact-deck-position')).toHaveText('3 / 3');
  await expect(panel.getByTestId('artifact-deck-present')).toBeVisible();
});

test('a refused full screen keeps the slide in the panel and says so', async ({ page }) => {
  await page.addInitScript(() => {
    HTMLElement.prototype.requestFullscreen = () => Promise.reject(new TypeError('Permissions check failed'));
  });
  const { panel } = await openFile(page, 'q3-review.html', DECK);
  await panel.getByTestId('artifact-deck-present').click();
  const toast = page.locator('[data-sonner-toast]').filter({ hasText: '未能全屏放映' });
  await expect(toast).toBeVisible();
  await expect(toast).not.toContainText('网络');
  await expect(panel.getByTestId('artifact-deck-position')).toHaveText('1 / 3');
});

test('an older version with fewer slides clamps to its last slide and the current version returns to where you were', async ({
  page,
}) => {
  const { panel, frame } = await openFile(page, 'q3-review.html', DECK);
  await panel.getByTestId('artifact-deck-next').click();
  await panel.getByTestId('artifact-deck-next').click();
  await expect(panel.getByTestId('artifact-deck-position')).toHaveText('3 / 3');
  await panel.getByTestId('artifact-history-toggle').click();
  await panel.getByTestId('artifact-history').locator('[data-seq="1"]').click();
  await expect(panel.getByTestId('artifact-deck-position')).toHaveText('1 / 1');
  await expect(frame.getByRole('heading', { name: '只剩封面' })).toBeVisible();
  await expect(panel.getByTestId('artifact-deck-next')).toBeDisabled();
  await panel.getByTestId('artifact-version-current').click();
  await expect(panel.getByTestId('artifact-deck-position')).toHaveText('3 / 3');
  await expect(frame.getByRole('heading', { name: '收入' })).toBeVisible();
});

test('a browser without full screen offers no present button', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false });
  });
  const { panel } = await openFile(page, 'q3-review.html', DECK);
  await expect(panel.getByTestId('artifact-deck-position')).toHaveText('1 / 3');
  await expect(panel.getByTestId('artifact-deck-present')).toHaveCount(0);
});

test('source view and back keeps the slide', async ({ page }) => {
  const { panel, frame } = await openFile(page, 'q3-review.html', DECK);
  await panel.getByTestId('artifact-deck-next').click();
  await expect(panel.getByTestId('artifact-deck-position')).toHaveText('2 / 3');
  await panel.getByTestId('design-source-toggle').click();
  await expect(panel.getByTestId('design-source')).toBeVisible();
  await panel.getByTestId('design-source-toggle').click();
  await expect(panel.getByTestId('artifact-deck-position')).toHaveText('2 / 3');
  await expect(frame.getByRole('heading', { name: '本季目标' })).toBeVisible();
});

test('the source view stays open when the page goes full screen and back', async ({ page }) => {
  const { panel } = await openFile(page, 'pricing.html', LANDING);
  await panel.getByTestId('design-source-toggle').click();
  await expect(panel.getByTestId('design-source')).toBeVisible();
  await panel.getByTestId('artifact-full').click();
  await expect(panel.getByTestId('artifact-full')).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.getByTestId('design-source')).toBeVisible();
  await panel.getByTestId('artifact-full').click();
  await expect(panel.getByTestId('artifact-full')).toHaveAttribute('aria-pressed', 'false');
  await expect(panel.getByTestId('design-source')).toBeVisible();
});

test('a marked file without any slide falls back to the page', async ({ page }) => {
  const { panel, frame } = await openFile(
    page,
    'notes.html',
    '<!doctype html><html data-slides><body><h1>只有标题</h1></body></html>',
  );
  await expect(frame.getByRole('heading', { name: '只有标题' })).toBeVisible();
  await expect(panel.getByTestId('design-viewport-mobile')).toHaveCount(1);
  await expect(panel.getByTestId('artifact-deck-position')).toHaveCount(0);
});

test('present from the last slide still pages back with the keyboard', async ({ page }) => {
  const { panel } = await openFile(page, 'q3-review.html', DECK);
  await panel.getByTestId('artifact-deck-next').click();
  await panel.getByTestId('artifact-deck-next').click();
  await expect(panel.getByTestId('artifact-deck-position')).toHaveText('3 / 3');
  await panel.getByTestId('artifact-deck-present').click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
  await page.keyboard.press('ArrowLeft');
  await expect(panel.getByTestId('artifact-deck-position')).toHaveText('2 / 3');
});

test('1920x1080 slide deck scales to fit stage without clipping right-edge content', async ({ page }) => {
  const wideDeck = `<!doctype html><html data-slides><head><style>.slide{position:relative;font:64px sans-serif}.edge{position:absolute;right:40px;bottom:40px}</style></head><body><section class="slide"><h1>第 2 页 · 交付架构</h1><div class="edge" data-testid="right-edge">右侧边界完整可见</div></section></body></html>`;
  const { panel, frame } = await openFile(page, 'wide-deck.html', wideDeck);
  await expect(frame.getByTestId('right-edge')).toBeVisible();
  const stageBox = await panel.getByTestId('design-stage').boundingBox();
  const edgeBox = await frame.getByTestId('right-edge').boundingBox();
  if (stageBox === null || edgeBox === null) throw new Error('missing stage or edge box');
  expect(edgeBox.x + edgeBox.width).toBeLessThanOrEqual(stageBox.x + stageBox.width + 2);
  expect(edgeBox.y + edgeBox.height).toBeLessThanOrEqual(stageBox.y + stageBox.height + 2);
});

test('sandboxed preview opens safe external links via parent window.open and ignores unsafe schemes', async ({ page }) => {
  await page.addInitScript(() => {
    const calls: unknown[] = [];
    Reflect.set(window, '__openedLinks', calls);
    window.open = ((url?: string | URL, target?: string, features?: string) => {
      calls.push({ url: String(url ?? ''), target, features });
      return null;
    }) as typeof window.open;
  });
  const html = `<!doctype html><html><body><a href="https://example.com/docs">打开文档</a><a href="javascript:alert(1)">危险链接</a></body></html>`;
  const { frame } = await openFile(page, 'links.html', html);
  await frame.getByRole('link', { name: '危险链接' }).click();
  await frame.getByRole('link', { name: '打开文档' }).click();
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, '__openedLinks') ?? []))
    .toEqual([{ url: 'https://example.com/docs', target: '_blank', features: 'noopener,noreferrer' }]);
});

test('thread-scoped HTML artifact keeps PageArtifact viewport switcher and version history', async ({ page }) => {
  const v1 = { id: 'ver-t1', todoId: '', fileName: 'thread-page.html', seq: 1, attachmentId: 'att-t1', sizeBytes: 40, source: 'agent', restoredFromSeq: null, createdAt: Date.now() - 120_000 };
  const v2 = { id: 'ver-t2', todoId: '', fileName: 'thread-page.html', seq: 2, attachmentId: 'att-t2', sizeBytes: 40, source: 'agent', restoredFromSeq: null, createdAt: Date.now() - 60_000 };
  const pages: Record<string, string> = {
    'ver-t1': '<!doctype html><html><body><h1>会话页面第一版</h1></body></html>',
    'ver-t2': '<!doctype html><html><body><h1>会话页面第二版</h1></body></html>',
  };
  await mockLive(page, { threads: [THREAD], messages: [], todos: [] } as Parameters<typeof mockLive>[1], (path, route, json) => {
    if (path === '/api/attachments/att-t2/artifact') {
      return json({ todoId: '', scopeKey: `thread:${THREAD.id}`, fileName: 'thread-page.html', kind: 'page', versionId: v2.id, versionSeq: 2, versionCount: 2, openComments: 0 });
    }
    if (path === `/api/threads/${THREAD.id}/design`) {
      return json({ pages: [{ fileName: 'thread-page.html', kind: 'page', current: v2, versionCount: 2, openComments: 0, shareToken: null }], shareOrigin: null });
    }
    if (path === `/api/threads/${THREAD.id}/design/thread-page.html/versions`) return json([v2, v1]);
    const pageId = /^\/api\/design\/versions\/([^/]+)\/page$/.exec(path)?.[1];
    if (pageId !== undefined && pages[pageId] !== undefined) {
      return route.fulfill({ status: 200, contentType: 'text/html', body: pages[pageId] });
    }
    return undefined;
  });
  await page.goto('/app?artifact=att-t2.html&artifactName=thread-page.html');
  const panel = page.getByTestId('artifact-panel');
  const frame = panel.getByTestId('design-frame').contentFrame();
  await expect(frame.getByRole('heading', { name: '会话页面第二版' })).toBeVisible();
  await expect(panel.getByTestId('design-viewport-mobile')).toBeVisible();
  await panel.getByTestId('artifact-history-toggle').click();
  await panel.getByTestId('artifact-history').locator('[data-seq="1"]').click();
  await expect(frame.getByRole('heading', { name: '会话页面第一版' })).toBeVisible();
});

test('mobile 390px hides redundant viewport toggles so the filename is not squeezed', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { panel, frame } = await openFile(page, 'pricing.html', LANDING);
  await expect(frame.getByRole('heading', { name: 'Cairn 定价' })).toBeVisible();
  await expect(panel.getByTestId('design-viewport-desktop')).toBeHidden();
  await expect(panel.getByTestId('design-viewport-tablet')).toBeHidden();
  await expect(panel.getByTestId('design-viewport-mobile')).toBeHidden();
  const name = panel.getByTestId('artifact-name');
  await expect(name).toBeVisible();
  const nameBox = await name.boundingBox();
  if (nameBox === null) throw new Error('missing artifact-name');
  expect(nameBox.width).toBeGreaterThan(80);
});

test('mobile 390px artifact header 对话 tab is never covered by narrow-menu and stays tappable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { panel } = await openFile(page, 'pricing.html', LANDING);
  const chatTab = panel.getByTestId('artifact-focus-chat');
  await expect(chatTab).toBeVisible();
  const chatBox = await chatTab.boundingBox();
  if (chatBox === null) throw new Error('missing artifact-focus-chat');

  const menu = page.getByTestId('narrow-menu');
  if (await menu.isVisible()) {
    const menuBox = await menu.boundingBox();
    if (menuBox !== null) {
      const overlapX =
        Math.min(chatBox.x + chatBox.width, menuBox.x + menuBox.width) -
        Math.max(chatBox.x, menuBox.x);
      const overlapY =
        Math.min(chatBox.y + chatBox.height, menuBox.y + menuBox.height) -
        Math.max(chatBox.y, menuBox.y);
      expect(Math.max(0, overlapX) * Math.max(0, overlapY)).toBe(0);
    }
  }

  const hitTestId = await page.evaluate(
    ({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      return el?.closest('[data-testid]')?.getAttribute('data-testid') ?? null;
    },
    { x: chatBox.x + chatBox.width / 2, y: chatBox.y + chatBox.height / 2 },
  );
  expect(hitTestId).toBe('artifact-focus-chat');

  await chatTab.click();
  await expect(panel).toBeHidden();
  await expect(page.getByTestId('home-c')).toBeVisible();
});

test('unversioned HTML slide deck scales 1920x1080 slides and handles fullscreen keyboard navigation', async ({
  page,
}) => {
  const unversionedDeck = `<!doctype html><html data-slides><head><style>.slide{position:relative;padding:120px;font:64px sans-serif}.edge{position:absolute;right:40px;bottom:40px}</style></head><body>
<section class="slide"><h1>未版本化封面</h1><div class="edge" data-testid="unv-right-edge">边界可见</div></section>
<section class="slide"><h2>第二页</h2></section>
<section class="slide"><h2>第三页</h2></section>
</body></html>`;
  await mockLive(
    page,
    { threads: [THREAD], messages: [], todos: [] } as Parameters<typeof mockLive>[1],
    (path, route) => {
      if (path === '/api/attachments/att-unv/artifact') {
        return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' });
      }
      if (path === '/api/attachments/att-unv') {
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: unversionedDeck });
      }
      return undefined;
    },
  );
  await page.goto('/app?artifact=att-unv.html&artifactName=unversioned-deck.html');
  const panel = page.getByTestId('artifact-panel');
  const frame = panel.getByTestId('design-frame').contentFrame();
  const position = panel.getByTestId('artifact-deck-position');
  await expect(position).toHaveText('1 / 3');
  await expect(frame.getByTestId('unv-right-edge')).toBeVisible();

  const stageBox = await panel.getByTestId('design-stage').boundingBox();
  const edgeBox = await frame.getByTestId('unv-right-edge').boundingBox();
  if (stageBox === null || edgeBox === null) throw new Error('missing stage or edge box');
  expect(edgeBox.x + edgeBox.width).toBeLessThanOrEqual(stageBox.x + stageBox.width + 2);
  expect(edgeBox.y + edgeBox.height).toBeLessThanOrEqual(stageBox.y + stageBox.height + 2);

  await panel.getByTestId('artifact-deck-present').click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement?.getAttribute('data-testid') ?? null))
    .toBe('artifact-slides');
  await page.keyboard.press('ArrowRight');
  await expect(position).toHaveText('2 / 3');
  await page.keyboard.press('PageDown');
  await expect(position).toHaveText('3 / 3');
  await page.keyboard.press('ArrowLeft');
  await expect(position).toHaveText('2 / 3');
  await page.keyboard.press('PageUp');
  await expect(position).toHaveText('1 / 3');
});
