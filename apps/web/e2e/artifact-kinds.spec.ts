import { expect, type Page, test } from '@playwright/test';
import { mockLive, TASK, THREAD } from './chief-home-mock';

const BOARD_TASK = { ...TASK, id: 'todo-b', title: '画一张流程图', phase: 'done', seqNum: 14 };

function pdf(lines: readonly string[], box: readonly [number, number]): Buffer {
  return pdfPages(
    lines.map((line) => `BT /F1 24 Tf 72 ${box[1] - 72} Td (${line}) Tj ET`),
    box,
  );
}

function pdfPages(streams: readonly string[], box: readonly [number, number]): Buffer {
  const font = 3 + streams.length * 2;
  const kids = streams.map((_, index) => `${3 + index * 2} 0 R`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${streams.length} >>`,
    ...streams.flatMap((stream, index) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${box[0]} ${box[1]}] /Contents ${4 + index * 2} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    ]),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

const PNG_1200_1200_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1200" viewBox="0 0 1200 1200"><rect width="1200" height="1200" fill="#ecebe6"/><circle cx="600" cy="600" r="400" fill="#9a6500"/></svg>`;

const SMALL_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160"><rect width="240" height="160" fill="#ecebe6"/><circle cx="120" cy="80" r="50" fill="#9a6500"/></svg>`;

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

const FILES: Record<string, { type: string; body: string | Buffer }> = {
  'att-sheet': { type: 'text/csv', body: '姓名,城市,分数\nAda,London,98\nGrace,"New York, NY",95\n' },
  'att-notes3': { type: 'application/pdf', body: pdf(['Offer A', 'Offer B', 'Offer C'], [612, 792]) },
  'att-resume': { type: 'application/pdf', body: pdf(['Ada Lovelace, analyst'], [612, 792]) },
  'att-ledger': {
    type: 'application/pdf',
    body: pdfPages(
      Array.from({ length: 12 }, (_, page) =>
        Array.from(
          { length: 48 },
          (_, row) => `BT /F1 10 Tf 72 ${760 - row * 14} Td (Ledger ${page + 1}.${row + 1} settled) Tj ET`,
        ).join('\n'),
      ),
      [612, 792],
    ),
  },
  'att-deck': {
    type: 'application/pdf',
    body: pdf(['Q3 review', 'Numbers', 'Next steps'], [960, 540]),
  },
  'att-flow': { type: 'text/plain', body: 'flowchart LR\n  A[需求] --> B[设计] --> C[上线]\n' },
  'att-photo': { type: 'image/svg+xml', body: PNG_1200_1200_SVG },
  'att-small': { type: 'image/svg+xml', body: SMALL_SVG },
  'att-pic': { type: 'image/png', body: PNG_1X1 },
  'att-icon': { type: 'image/svg+xml', body: PNG_1200_1200_SVG },
  'att-page': {
    type: 'text/html',
    body: '<!doctype html><html><body><main style="height:1400px"><h1>Design Spec</h1><input aria-label="frame-input" /></main></body></html>',
  },
  'att-code': { type: 'text/plain', body: 'const x = 1;\nconst y = 2;\n' },
};

async function openArtifact(page: Page, key: string, name: string, messages: unknown[] = []) {
  const base = `/api/todos/${BOARD_TASK.id}/design`;
  const pageCurrent = {
    id: 'ver-p1',
    todoId: BOARD_TASK.id,
    fileName: 'page.html',
    seq: 1,
    attachmentId: 'att-page',
    sizeBytes: 120,
    source: 'agent',
    restoredFromSeq: null,
    createdAt: Date.now() - 60_000,
  };
  await mockLive(page, { threads: [THREAD], messages, todos: [BOARD_TASK] } as Parameters<typeof mockLive>[1], (path, route, json) => {
    if (path === '/api/attachments/att-page/artifact')
      return json({
        todoId: BOARD_TASK.id,
        fileName: 'page.html',
        kind: 'page',
        versionId: 'ver-p1',
        versionSeq: 1,
        versionCount: 1,
        openComments: 0,
      });
    if (path === `/api/todos/${BOARD_TASK.id}`) return json(BOARD_TASK);
    if (path === base)
      return json({
        pages: [
          { fileName: 'page.html', current: pageCurrent, versionCount: 1, openComments: 0, shareToken: null },
        ],
        shareOrigin: null,
      });
    if (path === `${base}/page.html/versions`) return json([pageCurrent]);
    if (path === `${base}/page.html/comments`) return json([]);
    if (path === '/api/design/versions/ver-p1/page') {
      return route.fulfill({ status: 200, contentType: 'text/html', body: FILES['att-page']!.body });
    }
    const id = /^\/api\/attachments\/([^/]+)$/.exec(path)?.[1];
    const file = id === undefined ? undefined : FILES[id];
    if (file !== undefined) return route.fulfill({ status: 200, contentType: file.type, body: file.body });
    return undefined;
  });
  await page.goto(`/app?artifact=${encodeURIComponent(key)}&artifactName=${encodeURIComponent(name)}`);
  return { panel: page.getByTestId('artifact-panel') };
}

test('a PDF in a Coordinator reply shows its first page and page count, and opens in the panel', async ({ page }) => {
  await openArtifact(page, 'att-deck.pdf', 'q3-review.pdf', [
    { id: 'm1', role: 'user', content: '把季度复盘导出成 PDF', createdAt: 10 },
    { id: 'm2', role: 'assistant', content: '导出好了。\n\n![Q3 复盘](attachment:team-1/att-deck.pdf)', createdAt: 20 },
  ]);
  await page.goto('/app');
  const card = page.getByTestId('chat-artifact-card');
  await expect(card.getByTestId('chat-artifact-meta')).toHaveText('PDF · 3 页');
  const edge = await card.evaluate((el) => {
    const style = getComputedStyle(el);
    const border = parseFloat(style.borderTopWidth) > 0 && !/rgba\(.*, 0\)$|transparent/.test(style.borderTopColor);
    return border || style.boxShadow !== 'none';
  });
  expect(edge).toBe(true);
  const bodySize = await page.getByText('导出好了。').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const titleSize = await card.getByTestId('chat-artifact-title').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const metaSize = await card.getByTestId('chat-artifact-meta').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(titleSize).toBe(bodySize);
  expect(metaSize).toBeLessThan(bodySize);
  const slack = await card.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const text = el.querySelector('[data-testid="chat-artifact-title"]')?.parentElement;
    const arrow = el.querySelector('[data-slot="attachment-card-arrow"]');
    const words = [...(text?.children ?? [])].map((child) => {
      const range = document.createRange();
      range.selectNodeContents(child);
      return range.getBoundingClientRect().right;
    });
    const textRight = Math.max(...words);
    const arrowBox = arrow?.getBoundingClientRect();
    return {
      textToArrow: arrowBox ? arrowBox.left - textRight : box.right - textRight,
      arrowToEdge: arrowBox ? box.right - arrowBox.right : box.right - textRight,
    };
  });
  expect(slack.textToArrow, 'a short title leaves no empty half before the arrow').toBeLessThanOrEqual(20);
  expect(slack.arrowToEdge, 'the arrow sits close to the card trailing edge').toBeLessThanOrEqual(20);
  await expect
    .poll(() => card.getByTestId('chat-artifact-cover').evaluate((c: HTMLCanvasElement) => c.width))
    .toBeGreaterThan(0);
  await card.click();
  await expect(page.getByTestId('artifact-name')).toHaveAttribute('data-name', 'Q3 复盘');
});

test('a CSV opens as a table with lettered cells and its source one toggle away', async ({ page }) => {
  const { panel } = await openArtifact(page, 'att-sheet.csv', 'scores.csv');
  const sheet = panel.getByTestId('artifact-sheet');
  await expect(sheet.locator('th')).toHaveText(['姓名', '城市', '分数']);
  await expect(sheet.locator('[data-cell="B3"]')).toHaveText('New York, NY');
  await expect(sheet.locator('tbody tr')).toHaveCount(2);
  await panel.getByTestId('artifact-mode-source').click();
  await expect(panel.getByTestId('file-preview-text')).toContainText('Grace,"New York, NY",95');
  await expect(sheet).toHaveCount(0);
});

test('a PDF renders its pages with selectable text and zooms from fit to a set percentage', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { panel } = await openArtifact(page, 'att-resume.pdf', 'resume.pdf');
  const pages = panel.getByTestId('artifact-pdf-page');
  await expect(pages).toHaveCount(1);
  await expect(pages.first().locator('.textLayer')).toContainText('Ada Lovelace, analyst');
  const fit = panel.getByTestId('artifact-zoom-fit');
  await expect(fit).toHaveText('适应');
  const fitWidth = (await pages.first().boundingBox())?.width ?? 0;
  await panel.getByTestId('artifact-zoom-in').click();
  await expect(fit).toHaveText(/^\d+%$/);
  await expect.poll(async () => (await pages.first().boundingBox())?.width ?? 0).toBeGreaterThan(fitWidth);
  await fit.click();
  await expect(fit).toHaveText('适应');
});

test('a ctrl+wheel pinch burst on a PDF re-rasters each page once after the gesture settles', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { panel } = await openArtifact(page, 'att-resume.pdf', 'resume.pdf');
  const pdfPage = panel.getByTestId('artifact-pdf-page').first();
  await expect(pdfPage.locator('.textLayer')).toContainText('Ada Lovelace, analyst');
  const fitWidth = (await pdfPage.boundingBox())?.width ?? 0;
  const rasters = await panel.getByTestId('artifact-pdf').evaluate(async (stage) => {
    const sheet = stage.querySelector('[data-testid="artifact-pdf-page"]');
    if (sheet === null) throw new Error('no page');
    let count = 0;
    new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes') count++;
        else count += [...record.addedNodes].filter((node) => node.nodeName === 'CANVAS').length;
      }
    }).observe(sheet, { subtree: true, childList: true, attributes: true, attributeFilter: ['width'] });
    const box = stage.getBoundingClientRect();
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    for (let step = 0; step < 8; step++) {
      stage.dispatchEvent(
        new WheelEvent('wheel', {
          ctrlKey: true,
          deltaY: -20,
          clientX: box.left + box.width / 2,
          clientY: box.top + box.height / 2,
          bubbles: true,
          cancelable: true,
        }),
      );
      await frame();
      await frame();
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
    return count;
  });
  expect(rasters).toBe(1);
  await expect.poll(async () => (await pdfPage.boundingBox())?.width ?? 0).toBeGreaterThan(fitWidth * 1.5);
  await expect(pdfPage.locator('.textLayer')).toContainText('Ada Lovelace, analyst');
});

test('a PDF page takes its text layer in one insertion, never line by line into the live page', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    const counter = window as unknown as { lineInserts: number };
    counter.lineInserts = 0;
    new MutationObserver((records) => {
      for (const record of records) {
        if (!(record.target instanceof Element) || record.target.closest('.textLayer') === null) continue;
        counter.lineInserts += [...record.addedNodes].filter((node) => node.nodeName === 'SPAN').length;
      }
    }).observe(document, { childList: true, subtree: true });
  });
  const { panel } = await openArtifact(page, 'att-ledger.pdf', 'ledger.pdf');
  const first = panel.getByTestId('artifact-pdf-page').first();
  await expect(first.locator('.textLayer')).toContainText('Ledger 1.48 settled');
  await expect(first.locator('.textLayer span')).toHaveCount(48);
  expect(await page.evaluate(() => (window as unknown as { lineInserts: number }).lineInserts)).toBe(0);
});

test('zooming a long PDF redraws only the pages near the view and draws the rest as they scroll in', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { panel } = await openArtifact(page, 'att-ledger.pdf', 'ledger.pdf');
  const pages = panel.getByTestId('artifact-pdf-page');
  await expect(pages).toHaveCount(12);
  await expect(pages.first().locator('.textLayer')).toContainText('Ledger 1.48 settled', { timeout: 30_000 });
  const firstWidth = () => pages.first().locator('canvas').evaluate((canvas: HTMLCanvasElement) => canvas.width);
  const before = await firstWidth();
  await panel.getByTestId('artifact-pdf').evaluate((stage) => {
    const counter = window as unknown as { redraws: number };
    counter.redraws = 0;
    new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes') counter.redraws++;
        else counter.redraws += [...record.addedNodes].filter((node) => node.nodeName === 'CANVAS').length;
      }
    }).observe(stage, { subtree: true, childList: true, attributes: true, attributeFilter: ['width'] });
  });
  await panel.getByTestId('artifact-zoom-in').click();
  await expect.poll(firstWidth, { timeout: 30_000 }).toBeGreaterThan(before);
  await page.waitForTimeout(1000);
  const redraws = await page.evaluate(() => (window as unknown as { redraws: number }).redraws);
  expect(redraws).toBeGreaterThan(0);
  expect(redraws).toBeLessThanOrEqual(4);
  const last = pages.last();
  await last.scrollIntoViewIfNeeded();
  await expect(last.locator('.textLayer')).toContainText('Ledger 12.1 settled');
  await expect
    .poll(() => last.locator('canvas').evaluate((canvas: HTMLCanvasElement) => canvas.width))
    .toBe(await firstWidth());
});

test.describe('at retina density', () => {
  test.use({ deviceScaleFactor: 2 });

  test('a settle at maximum zoom paints only the visible region, never the whole page', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { panel } = await openArtifact(page, 'att-resume.pdf', 'resume.pdf');
    const pdfPage = panel.getByTestId('artifact-pdf-page').first();
    await expect(pdfPage.locator('.textLayer')).toContainText('Ada Lovelace, analyst');
    const box = await panel.getByTestId('artifact-pdf').boundingBox();
    if (box === null) throw new Error('no stage');
    await panel.getByTestId('artifact-pdf').evaluate(async (stage, center) => {
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      for (let step = 0; step < 12; step++) {
        stage.dispatchEvent(
          new WheelEvent('wheel', {
            ctrlKey: true,
            deltaY: -30,
            clientX: center.x,
            clientY: center.y,
            bubbles: true,
            cancelable: true,
          }),
        );
        await frame();
        await frame();
      }
    }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    await expect
      .poll(async () => (await pdfPage.boundingBox())?.width ?? 0, { timeout: 15_000 })
      .toBeGreaterThan(box.width * 2);
    await expect
      .poll(() => pdfPage.locator('canvas').count(), { timeout: 15_000 })
      .toBe(2);
    const areas = await pdfPage.locator('canvas').evaluateAll((canvases) =>
      canvases.map((canvas) => (canvas as HTMLCanvasElement).width * (canvas as HTMLCanvasElement).height),
    );
    for (const area of areas) {
      expect(area).toBeLessThanOrEqual(2 ** 23);
    }
    await expect(pdfPage.locator('.textLayer')).toContainText('Ada Lovelace, analyst');
  });
});

test('a Mermaid file draws its diagram and keeps the source one toggle away', async ({ page }) => {
  const { panel } = await openArtifact(page, 'att-flow.mmd', 'flow.mmd');
  const diagram = panel.getByTestId('artifact-diagram');
  await expect(diagram).toHaveAttribute('data-state', 'drawn');
  await expect(diagram.locator('svg').first()).toBeVisible();
  await expect(diagram).toContainText('设计');
  await panel.getByTestId('artifact-mode-source').click();
  await expect(panel.getByTestId('file-preview-text')).toContainText('flowchart LR');
});

test('a landscape PDF opens as a deck with a slide rail, paging and arrow keys', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { panel } = await openArtifact(page, 'att-deck.pdf', 'q3-review.pdf');
  const stage = panel.getByTestId('artifact-deck-stage');
  await expect(panel.getByTestId('artifact-deck-thumb')).toHaveCount(3);
  await expect(panel.getByTestId('artifact-deck-position')).toHaveText('1 / 3');
  await expect(stage.locator('.textLayer')).toContainText('Q3 review');
  await panel.getByTestId('artifact-deck-next').click();
  await expect(stage.locator('.textLayer')).toContainText('Numbers');
  await page.keyboard.press('ArrowRight');
  await expect(panel.getByTestId('artifact-deck-position')).toHaveText('3 / 3');
  await expect(panel.getByTestId('artifact-deck-next')).toBeDisabled();
  await panel.getByTestId('artifact-deck-thumb').first().click();
  await expect(stage).toHaveAttribute('data-current', '1');
  await expect(panel.getByTestId('artifact-deck-thumb').first()).toHaveAttribute('aria-current', 'true');
  await panel.getByTestId('artifact-deck-present').click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
  await expect(panel.getByTestId('artifact-deck-present')).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await expect(stage).toHaveAttribute('data-current', '2');
});

test('image preview supports ctrl+wheel cursor-centered pinch zoom, Cmd +/-/0 shortcuts, and Esc close', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { panel } = await openArtifact(page, 'att-photo.png', 'diagram.png');
  const stage = panel.getByTestId('artifact-image-stage');
  const img = panel.getByTestId('file-preview-image');
  await expect(img).toBeVisible();
  const fitBtn = panel.getByTestId('artifact-zoom-fit');
  await expect(fitBtn).toHaveText('适应');

  const stageBox = await stage.boundingBox();
  const imgBox = await img.boundingBox();
  if (stageBox === null || imgBox === null) throw new Error('image not laid out');
  const cursorX = imgBox.x + imgBox.width * 0.75;
  const cursorY = imgBox.y + imgBox.height * 0.25;

  await page.mouse.move(cursorX, cursorY);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');

  await expect(fitBtn).toHaveText(/^\d+%$/);
  const zoomedBox = await img.boundingBox();
  expect(zoomedBox?.width ?? 0).toBeGreaterThan(imgBox.width * 1.4);
  const scroll = await stage.evaluate((el) => ({ left: el.scrollLeft, top: el.scrollTop }));
  expect(scroll.left).toBeGreaterThan(0);

  await page.keyboard.press(`${MOD}+0`);
  await expect(fitBtn).toHaveText('适应');

  await page.keyboard.press(`${MOD}+Equal`);
  await expect(fitBtn).not.toHaveText('适应');
  const pctAfterIn = Number((await fitBtn.innerText()).replace('%', ''));

  await page.keyboard.press(`${MOD}+Minus`);
  const pctAfterOut = Number((await fitBtn.innerText()).replace('%', ''));
  expect(pctAfterOut).toBeLessThan(pctAfterIn);

  await page.keyboard.press(`${MOD}+0`);
  await expect(fitBtn).toHaveText('适应');

  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(page).not.toHaveURL(/artifact=/);
});

test('SVG, PDF, PDF deck, and HTML design viewers support zoom shortcuts and ctrl+wheel', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const svg = await openArtifact(page, 'att-icon.svg', 'icon.svg');
  await expect(svg.panel.getByTestId('artifact-zoom-fit')).toHaveText('适应');
  await page.keyboard.press(`${MOD}+Equal`);
  await expect(svg.panel.getByTestId('artifact-zoom-fit')).toHaveText(/^\d+%$/);
  await page.keyboard.press(`${MOD}+0`);
  await expect(svg.panel.getByTestId('artifact-zoom-fit')).toHaveText('适应');
  await page.keyboard.press('Escape');
  await expect(svg.panel).toHaveCount(0);

  const pdfDoc = await openArtifact(page, 'att-resume.pdf', 'resume.pdf');
  const pdfBox = await pdfDoc.panel.getByTestId('artifact-pdf').boundingBox();
  if (pdfBox === null) throw new Error('pdf not laid out');
  await page.mouse.move(pdfBox.x + pdfBox.width / 2, pdfBox.y + pdfBox.height / 2);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -60);
  await page.keyboard.up('Control');
  await expect(pdfDoc.panel.getByTestId('artifact-zoom-fit')).toHaveText(/^\d+%$/);
  await page.keyboard.press(`${MOD}+0`);
  await expect(pdfDoc.panel.getByTestId('artifact-zoom-fit')).toHaveText('适应');
  await page.keyboard.press('Escape');
  await expect(pdfDoc.panel).toHaveCount(0);

  const deckDoc = await openArtifact(page, 'att-deck.pdf', 'q3-review.pdf');
  await expect(deckDoc.panel.getByTestId('artifact-deck-stage')).toBeVisible();
  await expect(deckDoc.panel.getByTestId('artifact-zoom-fit')).toHaveText('适应');
  await page.keyboard.press(`${MOD}+Equal`);
  await expect(deckDoc.panel.getByTestId('artifact-zoom-fit')).toHaveText(/^\d+%$/);
  await page.keyboard.press(`${MOD}+0`);
  await expect(deckDoc.panel.getByTestId('artifact-zoom-fit')).toHaveText('适应');
  await page.keyboard.press('Escape');
  await expect(deckDoc.panel).toHaveCount(0);
});

test('Esc respects open menus, dialogs, and text inputs before closing the artifact panel', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { panel } = await openArtifact(page, 'att-code.py', 'main.py');
  await expect(panel.getByTestId('file-preview-text')).toBeVisible();

  await panel.getByTestId('artifact-name').click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(panel).toBeVisible();

  const composer = page.getByTestId('chief-composer-input');
  await composer.fill('keep panel open');
  await composer.focus();
  await page.keyboard.press('Escape');
  await expect(panel).toBeVisible();

  await page.getByTestId('sidebar-settings').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(panel).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
});

test('an image smaller than the panel fills the panel width, and 适应 shows the whole image at its own size', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { panel } = await openArtifact(page, 'att-small.png', 'small.png');
  const stage = panel.getByTestId('artifact-image-stage');
  const img = panel.getByTestId('file-preview-image');
  await expect(img).toBeVisible();
  const fitBtn = panel.getByTestId('artifact-zoom-fit');
  await expect(fitBtn).toHaveText(/^\d+%$/);
  await expect
    .poll(async () => {
      const [stageBox, imgBox] = await Promise.all([stage.boundingBox(), img.boundingBox()]);
      return Math.round((stageBox?.width ?? 0) - (imgBox?.width ?? 0));
    })
    .toBeLessThanOrEqual(18);
  expect((await img.boundingBox())?.width ?? 0).toBeGreaterThan(240);
  await fitBtn.click();
  await expect(fitBtn).toHaveText('适应');
  await expect.poll(async () => Math.round((await img.boundingBox())?.width ?? 0)).toBe(240);
});

test('scrolling within one PDF page leaves the viewer alone until the page position changes', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    const scope = window as unknown as { commits: number; __REACT_DEVTOOLS_GLOBAL_HOOK__: unknown };
    scope.commits = 0;
    scope.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true,
      renderers: new Map(),
      inject: () => 1,
      checkDCE: () => undefined,
      onScheduleFiberRoot: () => undefined,
      onCommitFiberRoot: () => {
        scope.commits++;
      },
      onCommitFiberUnmount: () => undefined,
      onPostCommitFiberRoot: () => undefined,
    };
  });
  const { panel } = await openArtifact(page, 'att-ledger.pdf', 'ledger.pdf');
  const position = panel.getByTestId('artifact-pdf-position');
  await expect(panel.getByTestId('artifact-pdf-page').first().locator('.textLayer')).toContainText('Ledger 1.48 settled');
  await expect(position).toHaveText('1 / 12');
  const commits = await panel.getByTestId('artifact-pdf').evaluate(async (stage) => {
    const scope = window as unknown as { commits: number };
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    let quiet = 0;
    let seen = scope.commits;
    while (quiet < 30) {
      await frame();
      quiet = scope.commits === seen ? quiet + 1 : 0;
      seen = scope.commits;
    }
    for (let step = 1; step <= 10; step++) {
      stage.scrollTop = step * 6;
      await frame();
      await frame();
    }
    return scope.commits - seen;
  });
  expect(commits).toBe(0);
  await expect(position).toHaveText('1 / 12');
});

test('a multi-page PDF shows its page position beside zoom and follows the scroll', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { panel } = await openArtifact(page, 'att-notes3.pdf', 'offers.pdf');
  await expect(panel.getByTestId('artifact-pdf-page')).toHaveCount(3);
  const position = panel.getByTestId('artifact-pdf-position');
  await expect(position).toHaveText('1 / 3');
  await panel.getByTestId('artifact-pdf-page').nth(2).scrollIntoViewIfNeeded();
  await expect(position).toHaveText('3 / 3');
  const [zoomBox, positionBox, panelBox] = await Promise.all([
    panel.getByTestId('artifact-zoom').boundingBox(),
    position.boundingBox(),
    panel.boundingBox(),
  ]);
  expect(positionBox?.x ?? 0).toBeGreaterThanOrEqual((zoomBox?.x ?? 0) + (zoomBox?.width ?? 0) - 1);
  expect((positionBox?.x ?? 0) + (positionBox?.width ?? 0)).toBeLessThanOrEqual((panelBox?.x ?? 0) + (panelBox?.width ?? 0));

  const single = await openArtifact(page, 'att-resume.pdf', 'resume.pdf');
  await expect(single.panel.getByTestId('artifact-pdf-page')).toHaveCount(1);
  await expect(single.panel.getByTestId('artifact-pdf-position')).toHaveCount(0);
});
