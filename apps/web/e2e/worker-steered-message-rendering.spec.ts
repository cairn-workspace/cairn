import { deflateSync } from 'node:zlib';
import { expect, type Page, test } from '@playwright/test';
import { mockLive, sessionRecordsBody, TASK, THREAD } from './chief-home-mock';

const SESSION = TASK.latestBuildId;
const LINKED_TODO_ID = 'WsGWbL4zXMM99uxLmfCvj';
const LINKED_SESSION = 'build-2';
const at = Date.now() - 120_000;

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i] ?? 0;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeTestPng(accent: [number, number, number]): Buffer {
  const width = 48;
  const height = 48;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      raw[px] = accent[0];
      raw[px + 1] = accent[1];
      raw[px + 2] = accent[2];
      raw[px + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const IMG1 = makeTestPng([6, 103, 216]);
const IMG2 = makeTestPng([17, 99, 41]);

const MAIN_TASK = {
  ...TASK,
  title: '复用结构化任务悬停浮卡组件，统一任务列表与对话浮卡',
  phase: 'building',
};

const LINKED_TASK = {
  ...TASK,
  id: LINKED_TODO_ID,
  seqNum: 12,
  title: '排查并修复派发通知状态图标不一致',
  phase: 'building',
  latestBuildId: LINKED_SESSION,
  oarSessionId: LINKED_SESSION,
};

const record = (sessionId: string, globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: at + globalSeq * 1000,
  kind,
  payload: { agentPath: [], ...payload },
});

const RECORDS = [
  record(SESSION, 1, 'user', {
    text:
      '[Forwarded verbatim from the owner]\n' +
      '![pasted-image-1.png](attachment:t1/img1.png)\n' +
      '![pasted-image-2.png](attachment:t1/img2.png)\n' +
      '> 这两个组件我希望能复用。\n' +
      '[End of forwarded owner message]',
  }),
  record(SESSION, 2, 'thinking', { delta: { text: '检查悬停浮卡与任务列表的状态图标映射' } }),
  record(SESSION, 3, 'user', {
    text:
      '同时指出「在派发通知的过程中，图标不一致」。具体派发过程图标不一致的主修复已由 todo:WsGWbL4zXMM99uxLmfCvj 同步排查，注意接口复用一致即可。\n\n' +
      '[Owner attachments from this message]\n' +
      '![pasted-image-1.png](attachment:t1/img1.png)\n' +
      '![pasted-image-2.png](attachment:t1/img2.png)',
  }),
  record(SESSION, 4, 'user', {
    text: '代码里的 `todo:WsGWbL4zXMM99uxLmfCvj` 保持代码样式，正文里的 todo:WsGWbL4zXMM99uxLmfCvj 渲染成任务胶囊。',
  }),
];

const LINKED_RECORDS = [
  record(LINKED_SESSION, 1, 'user', { text: '排查派发过程图标不一致' }),
  record(LINKED_SESSION, 2, 'assistant', { text: '正在统一状态图标映射。', messageId: 'linked-reply-1' }),
];

async function mountWorkerApp(page: Page) {
  await mockLive(
    page,
    { threads: [THREAD], messages: [], todos: [MAIN_TASK, LINKED_TASK] },
    (path, route, json) => {
      if (path === `/api/oar/sessions/${SESSION}/records`) {
        return json(sessionRecordsBody(SESSION, RECORDS, route));
      }
      if (path === `/api/oar/sessions/${LINKED_SESSION}/records`) {
        return json(sessionRecordsBody(LINKED_SESSION, LINKED_RECORDS, route));
      }
      if (path === `/api/oar/sessions/${SESSION}` || path === `/api/oar/sessions/${LINKED_SESSION}`) {
        return json({
          session: {
            id: path.endsWith(LINKED_SESSION) ? LINKED_SESSION : SESSION,
            teamId: 't1',
            kind: 'worker',
            status: 'active',
            runtime: 'pi',
            runtimeSessionId: 'rt-1',
            machineId: 'm-ready',
            runEpoch: 1,
            nextGlobalSeq: 10,
            epochCursors: {},
            checkpointEveryRecords: 50,
            disposeAfterIdleMs: null,
            createdAt: at,
            updatedAt: at,
            closedAt: null,
          },
        });
      }
      if (path === '/api/attachments/img1') {
        return route.fulfill({ status: 200, contentType: 'image/png', body: IMG1 });
      }
      if (path === '/api/attachments/img2') {
        return route.fulfill({ status: 200, contentType: 'image/png', body: IMG2 });
      }
      return undefined;
    },
  );
  await page.goto(`/app?pane=tasks&task=${MAIN_TASK.id}`);
  const view = page.getByTestId('task-stream-view');
  await expect(view).toBeVisible();
  await expect(view.getByText(/同时指出「在派发通知的过程中/)).toBeVisible();
  return view;
}

test('steered worker messages hide internal attachment markers, keep inline code literal, and render bare todo:<id> as interactive task chips', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const view = await mountWorkerApp(page);

  await expect(view.getByText('[Owner attachments from this message]')).toHaveCount(0);
  await expect(view.locator('[data-testid="chief-sent-attachment"]')).toHaveCount(4);

  const mentions = view.locator('[data-slot="task-mention"]');
  await expect(mentions).toHaveCount(2);
  await expect(mentions.first()).toContainText('排查并修复派发通知状态图标不一致');
  await expect(mentions.first()).toContainText('运行中');
  await expect(view.locator('code', { hasText: `todo:${LINKED_TODO_ID}` })).toHaveCount(1);

  await mentions.first().hover();
  const hoverCard = page.getByTestId('task-mention-tip');
  await expect(hoverCard).toBeVisible();
  await expect(hoverCard).toContainText('排查并修复派发通知状态图标不一致');

  await mentions.first().click();
  await expect(page).toHaveURL(new RegExp(`[?&](?:task|thread)=${LINKED_TODO_ID}\\b`));
  await expect(page.getByTestId('task-stream-title')).toContainText('排查并修复派发通知状态图标不一致');
});

test('steered worker messages wrap cleanly with zero horizontal overflow at 390px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const view = await mountWorkerApp(page);

  await expect(view.getByText('[Owner attachments from this message]')).toHaveCount(0);
  await expect(view.locator('[data-slot="task-mention"]')).toHaveCount(2);
  const noOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
  expect(noOverflow).toBe(true);
});
