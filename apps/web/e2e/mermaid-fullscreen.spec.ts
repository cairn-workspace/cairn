import { expect, type Locator, type Page, test } from '@playwright/test';
import { mockLive, sessionRecordsBody, TASK, THREAD } from './chief-home-mock.js';

const FENCE = [
  '```mermaid',
  'flowchart TD',
  '  C[Coordinator 收到需求] --> M1[Mac mini 执行机]',
  '  C --> M2[tw-dev 执行机]',
  '  C --> M3[MacBook 执行机]',
  '  C --> M4[Windows 执行机]',
  '  C --> M5[云主机执行机]',
  '  M1 --> W1[准备工作区]',
  '  M2 --> W2[运行全部测试]',
  '  M3 --> W3[操作浏览器]',
  '  M4 --> W4[打包桌面版]',
  '  M5 --> W5[部署生产]',
  '  W5 --> H[健康检查]',
  '```',
].join('\n');
const LABEL = '运行全部测试';
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const AT = Date.now() - 60_000;

const record = (globalSeq: number, kind: string, payload: unknown) => ({
  sessionId: TASK.latestBuildId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: AT + globalSeq,
  kind,
  payload,
});

async function openTaskStream(page: Page, records: ReturnType<typeof record>[]): Promise<Locator> {
  await mockLive(page, { threads: [THREAD], messages: [], todos: [TASK] }, (path, route, json) =>
    path === `/api/oar/sessions/${TASK.latestBuildId}/records`
      ? json(sessionRecordsBody(TASK.latestBuildId, records, route))
      : undefined,
  );
  await page.goto(`/app?pane=tasks&task=${TASK.id}`);
  return page.locator('aside.side-panel:has([data-testid="task-stream-view"])');
}

async function openChat(page: Page, messages: Parameters<typeof mockLive>[1]['messages']) {
  await mockLive(page, { threads: [THREAD], messages });
  await page.goto('/app');
  return page.getByTestId('chief-stream');
}

interface Surface {
  name: string;
  open: (page: Page) => Promise<Locator>;
  shownAfterClose?: (page: Page) => Locator;
}

const SURFACES: Surface[] = [
  {
    name: 'a Coordinator reply',
    open: (page) =>
      openChat(page, [
        { id: 'u1', role: 'user', content: '画一张发布流程图', createdAt: AT },
        { id: 'a1', role: 'assistant', content: `发布流程如下：\n\n${FENCE}`, createdAt: AT + 1 },
      ]),
  },
  {
    name: 'an owner message',
    open: (page) =>
      openChat(page, [{ id: 'u1', role: 'user', content: `照这张图来：\n\n${FENCE}`, createdAt: AT }]),
  },
  {
    name: 'a task reply',
    open: (page) =>
      openTaskStream(page, [
        record(1, 'user', { event: 'user_message', input: '画一张发布流程图' }),
        record(2, 'assistant', { text: `发布流程如下：\n\n${FENCE}`, messageId: 'm-2' }),
      ]),
  },
  {
    name: 'a task question',
    open: (page) =>
      openTaskStream(page, [
        record(1, 'question', {
          requestId: 'q-plain',
          questions: [{ header: '确认', question: `按这张图发布吗？\n\n${FENCE}`, options: [] }],
        }),
      ]),
  },
  {
    name: 'a Markdown file',
    open: async (page) => {
      await mockLive(page, { threads: [THREAD], messages: [] }, (path, route) =>
        path === '/api/attachments/att-plan'
          ? route.fulfill({ status: 200, contentType: 'text/markdown', body: `# 发布计划\n\n${FENCE}\n` })
          : undefined,
      );
      await page.goto('/app?artifact=att-plan.md&artifactName=plan.md');
      return page.getByTestId('artifact-panel');
    },
    shownAfterClose: (page) => page.locator('aside:not([data-maximized])').getByTestId('md-mermaid'),
  },
  {
    name: 'a memory',
    open: async (page) => {
      await mockLive(page, { threads: [THREAD], messages: [] }, (path, _route, json) => {
        if (path === '/api/teams/t1/memories')
          return json([
            {
              id: 'm-flow',
              agentId: 't1',
              teamId: 't1',
              title: '发布流程',
              content: `发布要走的每一步\n\n${FENCE}`,
              projectId: null,
              sourceTodoId: null,
              sourceBuildId: null,
              layer: 'core',
              createdAt: 1,
              updatedAt: 1,
            },
          ]);
        if (path === '/api/teams/t1/memory-edits/current') return json(null);
        if (path === '/api/teams/t1/chief/memory-usage') return json({ usage: null });
        if (path === '/api/teams/t1/chief/memory-corrections') return json({ corrections: [] });
        return undefined;
      });
      await page.goto('/app?pane=memory');
      await page.getByTestId('memory-side-panel').locator('[data-slot="memory-row"]').first().click();
      return page.getByRole('dialog');
    },
    shownAfterClose: (page) => page.getByTestId('memory-side-panel'),
  },
];

const zoomLabel = (full: Locator) => full.getByTestId('artifact-zoom-fit');
const percent = async (full: Locator) => Number.parseInt((await zoomLabel(full).textContent()) ?? '', 10);
const labelHeight = async (scope: Locator) =>
  (await scope.getByText(LABEL, { exact: true }).boundingBox())?.height ?? 0;

for (const surface of SURFACES) {
  test(`a Mermaid diagram in ${surface.name} opens full screen, zooms and closes`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const scope = await surface.open(page);
    const block = scope.getByTestId('md-mermaid').first();
    await expect(block).toHaveAttribute('data-state', 'drawn');
    await block.scrollIntoViewIfNeeded();
    const inlineText = await labelHeight(block);

    await block.hover();
    await block.getByTestId('md-mermaid-fullscreen').click();
    const full = page.locator('aside[data-maximized="true"]');
    await expect(full).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const diagram = full.getByTestId('artifact-diagram');
    await expect(diagram).toHaveAttribute('data-state', 'drawn');
    await expect(diagram.getByText(LABEL, { exact: true })).toBeVisible();
    await expect(zoomLabel(full)).toHaveText('适应');
    expect(await labelHeight(diagram), 'full screen draws the text larger than the chat did').toBeGreaterThan(
      inlineText,
    );

    await full.getByTestId('artifact-zoom-in').click();
    await expect(zoomLabel(full)).toHaveText(/%$/);
    const stepped = await percent(full);
    await full.getByTestId('artifact-zoom-out').click();
    await expect.poll(() => percent(full)).toBeLessThan(stepped);

    await page.keyboard.press(`${MOD}+0`);
    await expect(zoomLabel(full)).toHaveText('适应');
    await page.keyboard.press(`${MOD}+=`);
    await expect(zoomLabel(full)).toHaveText(/%$/);
    const keyed = await percent(full);

    const box = await diagram.boundingBox();
    if (box === null) throw new Error('diagram has no box');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -240);
    await page.keyboard.up('Control');
    await expect.poll(() => percent(full), { message: 'a pinch zooms in' }).toBeGreaterThan(keyed);
    const pinched = await labelHeight(diagram);
    expect(pinched, 'zooming in grows the text').toBeGreaterThan(inlineText * 1.5);

    await page.keyboard.press('Escape');
    await expect(full).toHaveCount(0);
    await expect(page.getByTestId('artifact-diagram')).toHaveCount(0);
    await expect(surface.shownAfterClose?.(page) ?? block).toBeVisible();
  });
}
