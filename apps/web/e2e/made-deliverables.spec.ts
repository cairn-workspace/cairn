import { expect, type Page, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock';

const PAGE_HTML =
  '<!doctype html><html><body><h1>Export benchmark</h1><p>Parquet halves CSV.</p><img src="https://tracker.example/pixel.png" alt=""></body></html>';
const SCRIPTED_HTML = '<html><body><h1>Live board</h1><script>document.title="ran"</script></body></html>';
const HIDDEN_SCRIPTS: Record<string, string> = {
  'att-handler': '<h1>Chart</h1><svg onload="document.title=1"></svg>',
  'att-jsurl': '<h1>Links</h1><a href="java&#x73;cript&colon;void(document.title=1)">go</a>',
  'att-noscript': '<noscript><p title="</noscript><img src=x onerror=document.title=1>">',
};
const COSTLY_HTML = `<!doctype html><html><head><style>i{display:inline-block;width:6px;height:6px;margin:1px;border-radius:3px;background:#c87533;filter:blur(1px);box-shadow:0 0 8px 2px #0006;animation:p 1s infinite alternate}i:nth-child(3n){animation-delay:.3s}@keyframes p{to{transform:scale(1.6) rotate(45deg);opacity:.3}}</style></head><body><h1>Costly benchmark</h1>${'<i></i>'.repeat(30_000)}</body></html>`;
const THUMB_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const MINUTE = 60_000;

function delivered(
  attachmentId: string,
  fileName: string,
  kind: string,
  minutesAgo: number,
  over: Record<string, unknown> = {},
) {
  return {
    scopeKey: 'todo-export',
    fileName,
    kind,
    attachmentId,
    sizeBytes: 2048,
    versionCount: 1,
    updatedAt: Date.now() - minutesAgo * MINUTE,
    projectId: 'proj-1',
    archived: false,
    source: { type: 'task', todoId: 'todo-export', title: 'Export benchmark page' },
    ...over,
  };
}

const CURRENT = [
  delivered('att-doc', 'export-formats.md', 'document', 30, {
    source: { type: 'task', todoId: 'todo-research', title: 'Research export formats' },
  }),
  delivered('att-page', 'benchmark.html', 'page', 20, { versionCount: 3 }),
  delivered('att-scripted', 'board.html', 'page', 40, { sizeBytes: 900 }),
  delivered('att-handler', 'chart.html', 'page', 50, { sizeBytes: 600 }),
  delivered('att-jsurl', 'links.html', 'page', 60, { sizeBytes: 600 }),
  delivered('att-noscript', 'fallback.html', 'page', 70, { sizeBytes: 600 }),
  delivered('att-large', 'table.html', 'page', 80, { sizeBytes: 300 * 1024 }),
  delivered('att-costly', 'costly.html', 'page', 90, { sizeBytes: COSTLY_HTML.length }),
  delivered('att-chat', 'speed-explained.html', 'page', 100, {
    scopeKey: `thread:${THREAD.id}`,
    projectId: null,
    source: { type: 'chat', threadId: THREAD.id, title: 'Coordinator' },
  }),
  delivered('att-flow', 'export-flow.mmd', 'diagram', 110),
];

const ARCHIVED = [
  delivered('att-old', 'retired-report.html', 'page', 4000, {
    archived: true,
    source: { type: 'task', todoId: 'todo-old', title: 'Retired export check' },
  }),
];

async function openMade(page: Page, captured: readonly string[] = ['att-page', 'att-costly']) {
  const tracker: string[] = [];
  const fetched: string[] = [];
  const thumbs: string[] = [];
  await page.route('https://tracker.example/**', (route) => {
    tracker.push(route.request().url());
    return route.fulfill({ status: 204 });
  });
  await mockLive(page, { threads: [THREAD], messages: [], todos: [] }, (path, route, json) => {
    if (path === '/api/artifacts') {
      const archived = new URL(route.request().url()).searchParams.get('archived') === '1';
      return json({ entries: archived ? ARCHIVED : CURRENT });
    }
    const thumb = /^\/api\/attachments\/(att-[a-z]+)\/thumbnail$/.exec(path)?.[1];
    if (thumb !== undefined) {
      thumbs.push(thumb);
      return captured.includes(thumb)
        ? route.fulfill({ status: 200, contentType: 'image/png', body: THUMB_PNG })
        : json({ error: 'no thumbnail' }, 404);
    }
    const attachment = /^\/api\/attachments\/(att-[a-z]+)$/.exec(path)?.[1];
    if (attachment === undefined) return undefined;
    fetched.push(attachment);
    const body =
      attachment === 'att-scripted'
        ? SCRIPTED_HTML
        : attachment === 'att-costly'
          ? COSTLY_HTML
          : (HIDDEN_SCRIPTS[attachment] ?? PAGE_HTML);
    return route.fulfill({ status: 200, contentType: 'text/html', body });
  });
  await page.goto('/app?pane=made');
  return { made: page.getByRole('complementary', { name: '成果' }), tracker, fetched, thumbs };
}

test('成果 groups delivered files by kind, previews a script-free page and never a scripted one', async ({
  page,
}) => {
  const { made, tracker, fetched, thumbs } = await openMade(page);
  await expect(made.getByTestId('made-group').locator('h3')).toHaveText(['文档1', '网页8', '图表1']);

  const pageCard = made.getByTestId('made-row').filter({ hasText: 'benchmark.html' });
  await expect(pageCard.getByTestId('made-row-thumb').locator('img')).toHaveAttribute(
    'src',
    '/api/attachments/att-page/thumbnail',
  );
  await expect(pageCard.getByTestId('made-row-meta')).toHaveText(/^3 个版本 · .+ · Export benchmark page/);

  const chatCard = made.getByTestId('made-row').filter({ hasText: 'speed-explained.html' });
  await expect(chatCard.getByTestId('made-row-meta')).toHaveText(/ · Coordinator$/);

  const scriptedCard = made.getByTestId('made-row').filter({ hasText: 'board.html' });
  await expect(scriptedCard.getByTestId('made-row-thumb')).toHaveCount(0);

  const largeCard = made.getByTestId('made-row').filter({ hasText: 'table.html' });
  await largeCard.scrollIntoViewIfNeeded();
  await expect(largeCard.getByTestId('made-row-thumb')).toHaveCount(0);
  expect(fetched).not.toContain('att-large');

  const diagramCard = made.getByTestId('made-row').filter({ hasText: 'export-flow.mmd' });
  await expect(diagramCard.getByTestId('made-row-icon')).toHaveAttribute('data-kind', 'diagram');
  await expect(made.locator('iframe')).toHaveCount(0);
  expect(thumbs).not.toContain('att-scripted');
  expect(tracker).toEqual([]);
});

test('a page that is costly to render shows its captured image on the card, never a live frame', async ({
  page,
}) => {
  const { made } = await openMade(page);
  const card = made.getByTestId('made-row').filter({ hasText: 'costly.html' });
  await card.scrollIntoViewIfNeeded();
  const image = card.getByTestId('made-row-thumb').locator('img');
  await expect(image).toHaveAttribute('src', '/api/attachments/att-costly/thumbnail');
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  await expect(made.locator('iframe')).toHaveCount(0);
});

test('a page with no captured image shows a file-type icon instead of a thumb on its card', async ({ page }) => {
  const { made, thumbs } = await openMade(page, []);
  const card = made.getByTestId('made-row').filter({ hasText: 'benchmark.html' });
  await expect(card.getByTestId('made-row-icon')).toHaveAttribute('data-kind', 'page');
  await expect(card.getByTestId('made-row-thumb')).toHaveCount(0);
  await expect.poll(() => thumbs.includes('att-page')).toBe(true);
  await expect(made.locator('iframe')).toHaveCount(0);
});

test('a delivered file opens in the artifact panel with download, never loads trackers, and closes back to 成果', async ({
  page,
}) => {
  const { made, tracker } = await openMade(page);

  await made.getByRole('button', { name: 'benchmark.html' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const panel = page.getByTestId('artifact-panel');
  await expect(panel.getByTestId('artifact-name')).toHaveAttribute('data-name', 'benchmark.html');
  await expect(panel.getByRole('link', { name: '下载' })).toHaveAttribute(
    'href',
    '/api/attachments/att-page?download=1',
  );
  await expect(panel.locator('iframe')).toBeVisible();
  expect(tracker).toEqual([]);
  await panel.getByTestId('artifact-close').click();
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL(/[?&]pane=made/);
  await expect(made.getByRole('button', { name: 'benchmark.html' })).toBeFocused();

  await made.getByRole('button', { name: 'speed-explained.html' }).click();
  await expect(panel.getByTestId('artifact-name')).toHaveAttribute('data-name', 'speed-explained.html');
  await panel.getByTestId('artifact-close').click();

  await made.getByTestId('made-tab-archived').click();
  await expect(made.getByTestId('made-row')).toHaveText([/retired-report\.html/]);
  expect(tracker).toEqual([]);
});

test('a page with a script tag, handler, script URL or noscript gets no preview on its card', async ({
  page,
}) => {
  const { made } = await openMade(page);

  for (const name of ['board.html', 'chart.html', 'links.html', 'fallback.html']) {
    const card = made.getByTestId('made-row').filter({ hasText: name });
    await card.scrollIntoViewIfNeeded();
    await expect(card.getByTestId('made-row-thumb')).toHaveCount(0);
  }
});
