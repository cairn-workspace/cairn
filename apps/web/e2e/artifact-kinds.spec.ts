import { crc32 } from 'node:zlib';
import {
  ARTIFACT_KIND_BY_EXT,
  ARTIFACT_KINDS,
  type ArtifactKind,
  artifactKindOf,
} from '@cairn/shared';
import { expect, type Page, test } from '@playwright/test';
import { mockLive, TASK, taskEntry, THREAD } from './chief-home-mock';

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

const SCENE = JSON.stringify({
  type: 'excalidraw',
  version: 2,
  source: 'https://excalidraw.com',
  elements: [
    {
      id: 'box-1',
      type: 'rectangle',
      x: 100,
      y: 100,
      width: 240,
      height: 120,
      angle: 0,
      strokeColor: '#1e1e1e',
      backgroundColor: 'transparent',
      fillStyle: 'solid',
      strokeWidth: 2,
      strokeStyle: 'solid',
      roughness: 1,
      opacity: 100,
      groupIds: [],
      frameId: null,
      roundness: null,
      seed: 1,
      version: 1,
      versionNonce: 1,
      isDeleted: false,
      boundElements: null,
      updated: 1,
      link: null,
      locked: false,
    },
  ],
  appState: { viewBackgroundColor: '#ffffff' },
  files: {},
});

function storedZip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.from(text, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length / 2, 8);
  end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const DOCX = storedZip({
  '[Content_Types].xml':
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  '_rels/.rels':
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${WORD}"><w:body><w:p><w:r><w:t>Offer letter</w:t></w:r></w:p></w:body></w:document>`,
});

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
  'att-board': { type: 'application/json', body: SCENE },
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

interface BoardSave {
  content?: string;
  sessionVersionId?: string;
  restoredFromVersionId?: string;
}

async function openArtifact(page: Page, key: string, name: string, messages: unknown[] = []) {
  const base = `/api/todos/${BOARD_TASK.id}/design`;
  const saves: BoardSave[] = [];
  const boardFiles = new Map<string, string>([['att-board', SCENE]]);
  const boardVersions = [
    {
      id: 'ver-b1',
      todoId: BOARD_TASK.id,
      fileName: 'flow.excalidraw',
      seq: 1,
      attachmentId: 'att-board',
      sizeBytes: SCENE.length,
      source: 'agent',
      restoredFromSeq: null as number | null,
      createdAt: Date.now() - 60_000,
    },
  ];
  const boardCurrent = () => boardVersions[boardVersions.length - 1]!;
  const addBoardVersion = (fields: { attachmentId: string; source: string; restoredFromSeq?: number }) => {
    const seq = boardVersions.length + 1;
    boardVersions.push({
      ...boardCurrent(),
      id: `ver-b${seq}`,
      seq,
      restoredFromSeq: null,
      createdAt: Date.now(),
      ...fields,
    });
    return boardCurrent();
  };
  const agentDelivers = async (content: string) => {
    const attachmentId = `att-board-agent${boardVersions.length + 1}`;
    boardFiles.set(attachmentId, content);
    addBoardVersion({ attachmentId, source: 'agent' });
    await page.evaluate((doc) => {
      const stream = window.__es.find((entry) => entry.url.includes('/api/teams/t1/stream'));
      if (stream === undefined) throw new Error('team stream did not connect');
      stream.emit({ type: 'todo', v: doc.v, doc });
    }, taskEntry({ ...BOARD_TASK, v: 2 }) as Record<string, unknown> & { v: number });
  };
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
    const boardFile = /^\/api\/attachments\/(att-board[\w-]*)(\/artifact)?$/.exec(path);
    if (boardFile !== null && boardFile[2] === '/artifact')
      return json({
        todoId: BOARD_TASK.id,
        fileName: 'flow.excalidraw',
        kind: 'whiteboard',
        versionId: boardCurrent().id,
        versionSeq: boardCurrent().seq,
        versionCount: boardVersions.length,
        openComments: 0,
      });
    if (boardFile !== null) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: boardFiles.get(boardFile[1]!) ?? SCENE });
    }
    if (path === `${base}/flow.excalidraw/versions` && route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as BoardSave;
      saves.push(body);
      const current = boardCurrent();
      if (body.restoredFromVersionId !== undefined) {
        const from = boardVersions.find((version) => version.id === body.restoredFromVersionId)!;
        return json(addBoardVersion({ attachmentId: from.attachmentId, source: 'restore', restoredFromSeq: from.seq }), 201);
      }
      const attachmentId = `att-board-save${saves.length}`;
      boardFiles.set(attachmentId, body.content ?? '');
      if (body.sessionVersionId === current.id && current.source === 'user') {
        Object.assign(current, { attachmentId, createdAt: Date.now() });
        return json(current, 201);
      }
      return json(addBoardVersion({ attachmentId, source: 'user' }), 201);
    }
    if (path === `${base}/flow.excalidraw/versions`) return json([...boardVersions].reverse());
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
          {
            fileName: 'flow.excalidraw',
            current: boardCurrent(),
            versionCount: boardVersions.length,
            openComments: 0,
            shareToken: null,
          },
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
  return { panel: page.getByTestId('artifact-panel'), saves, boardVersions, agentDelivers };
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

async function drawRectangle(page: Page, board: ReturnType<Page['getByTestId']>, at: number) {
  const box = await board.locator('canvas.interactive').boundingBox();
  if (box === null) throw new Error('the drawing canvas has no box');
  await page.mouse.click(box.x + box.width - 60, box.y + box.height - 220);
  await page.keyboard.press('r');
  await page.mouse.move(box.x + 60 + at, box.y + box.height - 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 140 + at, box.y + box.height - 130, { steps: 6 });
  await page.mouse.up();
}

const elementsOf = (save: BoardSave | undefined) =>
  (JSON.parse(save?.content ?? '{}') as { elements?: { id: string; type: string }[] }).elements ?? [];

async function markCanvas(board: ReturnType<Page['getByTestId']>) {
  await board.locator('.excalidraw-container').evaluate((el) => el.setAttribute('data-probe', 'first-mount'));
}

test('a whiteboard opens ready to draw in the desktop layout and saves strokes on its own as one version', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { panel, saves, boardVersions } = await openArtifact(page, 'att-board.excalidraw', 'flow.excalidraw');
  const board = panel.getByTestId('artifact-whiteboard');
  const editor = board.locator('.excalidraw-container');
  await expect(board.locator('canvas.interactive')).toBeVisible();
  await expect(panel.getByTestId('file-preview-text')).toHaveCount(0);
  await expect(editor).not.toHaveClass(/excalidraw--view-mode/);
  await expect(editor).not.toHaveClass(/excalidraw--mobile/);
  await expect(board.locator('.App-toolbar')).toBeVisible();
  await expect(board.locator('.App-bottom-bar')).toHaveCount(0);
  await expect(editor).toHaveClass(/theme--dark/);
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(editor).not.toHaveClass(/theme--dark/);
  await markCanvas(board);

  await drawRectangle(page, board, 0);
  await page.keyboard.press('Escape');
  await expect(panel).toBeVisible();
  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0]?.sessionVersionId).toBeUndefined();
  expect(elementsOf(saves[0]).map((element) => element.type)).toEqual(['rectangle', 'rectangle']);
  expect(elementsOf(saves[0])[0]?.id).toBe('box-1');

  await drawRectangle(page, board, 120);
  await expect.poll(() => saves.length).toBe(2);
  expect(saves[1]?.sessionVersionId).toBe('ver-b2');
  expect(elementsOf(saves[1])).toHaveLength(3);
  expect(boardVersions.map((version) => version.seq)).toEqual([1, 2]);
  await expect(editor).toHaveAttribute('data-probe', 'first-mount');

  await drawRectangle(page, board, 240);
  await panel.getByTestId('artifact-close').click();
  await expect.poll(() => saves.length).toBe(3);
  expect(saves[2]?.sessionVersionId).toBe('ver-b2');
  expect(elementsOf(saves[2])).toHaveLength(4);
  expect(boardVersions).toHaveLength(2);
});

test('an agent version that lands mid-drawing keeps the strokes and saves them on top; a calm canvas follows it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { panel, saves, boardVersions, agentDelivers } = await openArtifact(page, 'att-board.excalidraw', 'flow.excalidraw');
  const board = panel.getByTestId('artifact-whiteboard');
  await expect(board.locator('canvas.interactive')).toBeVisible();
  await markCanvas(board);

  await drawRectangle(page, board, 0);
  await agentDelivers(SCENE.replace('box-1', 'agent-box'));
  await expect.poll(() => saves.length).toBe(1);
  expect(elementsOf(saves[0]).map((element) => element.id)).toContain('box-1');
  expect(boardVersions.map((version) => [version.seq, version.source])).toEqual([
    [1, 'agent'],
    [2, 'agent'],
    [3, 'user'],
  ]);
  await expect(board.locator('.excalidraw-container')).toHaveAttribute('data-probe', 'first-mount');

  await agentDelivers(SCENE.replace('box-1', 'agent-redraw'));
  await expect(board.locator('.excalidraw-container')).not.toHaveAttribute('data-probe', 'first-mount');
  await panel.getByTestId('artifact-mode-source').click();
  await expect(panel.getByTestId('file-preview-text')).toContainText('agent-redraw');
  expect(saves).toHaveLength(1);
});

test('an older whiteboard version opens read-only and comes back as the newest from its banner', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { panel, saves, boardVersions } = await openArtifact(page, 'att-board.excalidraw', 'flow.excalidraw');
  const board = panel.getByTestId('artifact-whiteboard');
  await expect(board.locator('canvas.interactive')).toBeVisible();
  await drawRectangle(page, board, 0);
  await expect.poll(() => saves.length).toBe(1);

  await panel.getByTestId('artifact-history-toggle').click();
  await panel.locator('[data-testid="artifact-version"][data-seq="1"]').click();
  await expect(panel.getByTestId('artifact-version-banner')).toBeVisible();
  await expect(board.locator('.excalidraw-container')).toHaveClass(/excalidraw--view-mode/);
  await panel.getByTestId('artifact-version-restore').click();
  await expect(panel.getByTestId('artifact-version-banner')).toHaveCount(0);
  expect(saves[1]).toEqual({ restoredFromVersionId: 'ver-b1' });
  expect(boardVersions.map((version) => [version.seq, version.source, version.attachmentId])).toEqual([
    [1, 'agent', 'att-board'],
    [2, 'user', 'att-board-save1'],
    [3, 'restore', 'att-board'],
  ]);
  await expect(board.locator('.excalidraw-container')).not.toHaveClass(/excalidraw--view-mode/);
});

const TEXT_ONLY_KINDS: ReadonlySet<ArtifactKind> = new Set(['code', 'other']);

const VIEWER_OF_KIND: Record<ArtifactKind, string> = {
  document: '[data-testid="artifact-markdown"]',
  page: '[data-testid="artifact-html-preview"]',
  design: '[data-testid="artifact-image-stage"], [data-testid="file-preview-broken"]',
  diagram: '[data-testid="artifact-diagram"]',
  whiteboard: '[data-testid="artifact-whiteboard"]',
  code: '[data-testid="file-preview-text"]',
  sheet: '[data-testid="artifact-sheet"]',
  pdf: '[data-testid="artifact-pdf"]',
  docx: '[data-testid="artifact-docx"]',
  image: '[data-testid="artifact-image-stage"], [data-testid="file-preview-broken"]',
  video: '[data-testid="file-preview-video"], [data-testid="file-preview-broken"]',
  other: '[data-testid="file-preview-text"]',
};

const SAMPLE_OF_KIND: Record<ArtifactKind, { type: string; body: string | Buffer }> = {
  document: { type: 'text/markdown', body: '# 方案\n\n第一段。\n' },
  page: { type: 'text/html', body: FILES['att-page']!.body },
  design: { type: 'image/svg+xml', body: SMALL_SVG },
  diagram: { type: 'text/plain', body: 'flowchart LR\n  A --> B\n' },
  whiteboard: { type: 'application/json', body: SCENE },
  code: { type: 'text/plain', body: 'print(1)\n' },
  sheet: { type: 'text/csv', body: 'a,b\n1,2\n' },
  pdf: { type: 'application/pdf', body: pdf(['Offer'], [612, 792]) },
  docx: { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', body: DOCX },
  image: { type: 'image/png', body: PNG_1X1 },
  video: { type: 'video/mp4', body: Buffer.from('not a real video') },
  other: { type: 'text/plain', body: 'Title\n=====\n' },
};

const EXT_WITHOUT_TABLE_ENTRY: Partial<Record<ArtifactKind, string>> = { code: 'py', other: 'rst' };

const KIND_CASES = ARTIFACT_KINDS.flatMap((kind) => {
  const exts = Object.entries(ARTIFACT_KIND_BY_EXT)
    .filter(([, mapped]) => mapped === kind)
    .map(([ext]) => ext);
  const fallback = EXT_WITHOUT_TABLE_ENTRY[kind];
  return (exts.length > 0 ? exts : fallback === undefined ? [] : [fallback]).map((ext) => ({ kind, ext }));
});

for (const { kind, ext } of KIND_CASES) FILES[`att-kind-${ext}`] = SAMPLE_OF_KIND[kind];

test('every artifact kind is reachable from a file name', () => {
  expect(new Set(KIND_CASES.map((item) => item.kind))).toEqual(new Set(ARTIFACT_KINDS));
  for (const { kind, ext } of KIND_CASES) expect(artifactKindOf(`sample.${ext}`), ext).toBe(kind);
});

for (const { kind, ext } of KIND_CASES) {
  const viewer = TEXT_ONLY_KINDS.has(kind) ? 'as text' : `in the ${kind} viewer, not as text`;
  test(`a .${ext} file opens ${viewer}`, async ({ page }) => {
    const { panel } = await openArtifact(page, `att-kind-${ext}.${ext}`, `sample.${ext}`);
    await expect(panel.locator(VIEWER_OF_KIND[kind]).first()).toBeVisible();
    if (!TEXT_ONLY_KINDS.has(kind)) await expect(panel.getByTestId('file-preview-text')).toHaveCount(0);
  });
}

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
