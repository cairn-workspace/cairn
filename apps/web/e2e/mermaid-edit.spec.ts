import { expect, type Page, test } from '@playwright/test';
import { mockLive, sessionRecordsBody, TASK, THREAD } from './chief-home-mock.js';

const SOURCE = [
  'flowchart TD',
  '  C[Coordinator 收到需求] --> M1[Mac mini 执行机]',
  '  C --> M2[tw-dev 执行机]',
  '  M1 --> W1[准备工作区]',
  '  M2 --> W2[运行全部测试]',
  '  W2 --> H[健康检查]',
].join('\n');
const FENCE = `\`\`\`mermaid\n${SOURCE}\n\`\`\``;
const FILE = 'diagram-4c2a76d3.mmd';
const BASE = `/api/threads/${THREAD.id}/design`;
const AT = Date.now() - 60_000;

interface Version {
  id: string;
  todoId: string;
  fileName: string;
  seq: number;
  attachmentId: string;
  sizeBytes: number;
  source: 'agent' | 'user' | 'restore';
  restoredFromSeq: number | null;
  createdAt: number;
}

interface Save {
  content?: string;
  sessionVersionId?: string;
}

type Extra = NonNullable<Parameters<typeof mockLive>[2]>;

function diagramFile(scope: { base: string; todoId: string; scopeKey: string }) {
  const files = new Map<string, string>([['att-diagram', `${SOURCE}\n`]]);
  const versions: Version[] = [
    {
      id: 'ver-d1',
      todoId: scope.todoId,
      fileName: FILE,
      seq: 1,
      attachmentId: 'att-diagram',
      sizeBytes: SOURCE.length + 1,
      source: 'agent',
      restoredFromSeq: null,
      createdAt: AT + 2,
    },
  ];
  const saves: Save[] = [];
  const current = () => versions[versions.length - 1] as Version;
  const versionsPath = `${scope.base}/${encodeURIComponent(FILE)}/versions`;
  const routes: Extra = (path, route, json) => {
    if (path === scope.base)
      return json({
        pages: [
          {
            fileName: FILE,
            kind: 'diagram',
            current: current(),
            versionCount: versions.length,
            openComments: 0,
            shareToken: null,
          },
        ],
        shareOrigin: null,
      });
    if (path === versionsPath && route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Save;
      saves.push(body);
      const attachmentId = `att-diagram-save${saves.length}`;
      files.set(attachmentId, body.content ?? '');
      const latest = current();
      if (body.sessionVersionId === latest.id && latest.source === 'user') {
        Object.assign(latest, { attachmentId, createdAt: Date.now() });
        return json(latest, 201);
      }
      const next: Version = {
        ...latest,
        id: `ver-d${latest.seq + 1}`,
        seq: latest.seq + 1,
        attachmentId,
        source: 'user',
        createdAt: Date.now(),
      };
      versions.push(next);
      return json(next, 201);
    }
    if (path === versionsPath) return json([...versions].reverse());
    if (path === `${scope.base}/${encodeURIComponent(FILE)}/comments`) return json([]);
    const file = /^\/api\/attachments\/(att-diagram[\w-]*)(\/artifact)?$/.exec(path);
    if (file?.[2] === '/artifact')
      return json({
        todoId: scope.todoId,
        scopeKey: scope.scopeKey,
        fileName: FILE,
        kind: 'diagram',
        versionId: current().id,
        versionSeq: current().seq,
        versionCount: versions.length,
        openComments: 0,
      });
    if (file !== null)
      return route.fulfill({
        status: 200,
        contentType: 'text/plain',
        body: files.get(file[1] ?? '') ?? '',
      });
    return undefined;
  };
  return { routes, saves, versions };
}

async function openReplyDiagramFile(page: Page) {
  const file = diagramFile({ base: BASE, todoId: '', scopeKey: `thread:${THREAD.id}` });
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [
        { id: 'u1', role: 'user', content: '画一张发布流程图', createdAt: AT },
        { id: 'a1', role: 'assistant', content: `发布流程如下：\n\n${FENCE}`, createdAt: AT + 1 },
      ],
    },
    file.routes,
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/app');
  const reply = page.getByTestId('chief-stream').getByTestId('md-mermaid');
  await expect(reply).toHaveAttribute('data-state', 'drawn');
  await reply.hover();
  return { reply, saves: file.saves, versions: file.versions, panel: page.locator('aside[data-maximized]') };
}

async function openEditor(page: Page) {
  const opened = await openReplyDiagramFile(page);
  await opened.reply.getByRole('button', { name: '打开' }).click();
  await opened.panel.getByTestId('artifact-mode-source').click();
  const editor = opened.panel.getByTestId('diagram-editor-source');
  await expect(editor).toHaveValue(`${SOURCE}\n`);
  const diagram = opened.panel.getByTestId('artifact-diagram');
  await expect(diagram).toHaveAttribute('data-state', 'drawn');
  return { ...opened, editor, diagram };
}

test('a diagram in a Coordinator reply is a file: its one entry opens that file with its history', async ({
  page,
}) => {
  const { reply, panel } = await openReplyDiagramFile(page);

  await expect(reply.getByRole('button', { name: '全屏' })).toHaveCount(0);
  await reply.getByRole('button', { name: '打开' }).click();

  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('artifact-name')).toHaveAttribute('data-name', FILE);
  await expect(panel.getByTestId('artifact-diagram')).toHaveAttribute('data-state', 'drawn');
  await expect(panel.getByTestId('artifact-diagram')).toContainText('运行全部测试');
  await expect(panel.getByTestId('artifact-history-toggle')).toBeVisible();
});

test('editing the source redraws beside it and saves the editing session as one new version', async ({
  page,
}) => {
  const { editor, diagram, saves, versions, panel } = await openEditor(page);

  await editor.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End');
  await editor.pressSequentially('  H --> R[回滚演练]');
  await expect(diagram).toContainText('回滚演练');
  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0]).toEqual({ content: `${SOURCE}\n  H --> R[回滚演练]` });

  await editor.pressSequentially('\n  R --> D[完成]');
  await expect(diagram).toContainText('完成');
  await expect.poll(() => saves.length).toBe(2);
  expect(saves[1]?.sessionVersionId).toBe('ver-d2');
  expect(versions.map((version) => [version.seq, version.source])).toEqual([
    [1, 'agent'],
    [2, 'user'],
  ]);

  await panel.getByTestId('artifact-history-toggle').click();
  await expect(panel.getByTestId('artifact-version')).toHaveCount(2);
  await panel.getByTestId('artifact-mode-preview').click();
  await expect(panel.getByTestId('artifact-diagram')).toContainText('完成');
  await expect(panel.getByRole('button', { name: '复制图片' })).toBeVisible();
});

test('an invalid edit keeps the last good drawing, says what is wrong, and is not saved', async ({
  page,
}) => {
  const { editor, diagram, saves, panel } = await openEditor(page);

  await editor.fill(`${SOURCE}\n  H --> R[回滚演练]`);
  await expect(diagram).toContainText('回滚演练');
  await expect.poll(() => saves.length).toBe(1);

  await editor.fill(`${SOURCE}\n  H --> R[回滚演练]\n  R --> [`);
  const problem = panel.getByTestId('diagram-editor-problem');
  await expect(problem).toContainText('改好之前不会保存');
  await expect(editor).toHaveAttribute('aria-invalid', 'true');
  await expect(diagram).toHaveAttribute('data-state', 'drawn');
  await expect(diagram.locator('svg').first()).toBeVisible();
  await expect(diagram).toContainText('回滚演练');
  await page.waitForTimeout(2_500);
  expect(saves).toHaveLength(1);

  await editor.fill(`${SOURCE}\n  H --> R[回滚演练]\n  R --> D[完成]`);
  await expect(problem).toHaveCount(0);
  await expect(diagram).toContainText('完成');
  await expect.poll(() => saves.length).toBe(2);
  expect(saves[1]?.content).toBe(`${SOURCE}\n  H --> R[回滚演练]\n  R --> D[完成]`);
});

const LEFT_TO_RIGHT = [
  'flowchart LR',
  '  A[需求] --> B[执行机准备工作区]',
  '  B --> C[运行测试]',
  '  C --> D[健康检查]',
  '  D --> E[上线]',
].join('\n');

test('a left-to-right source is drawn left to right in the editor preview and in the copied image', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { editor, diagram, panel } = await openEditor(page);

  await editor.fill(LEFT_TO_RIGHT);
  await expect(diagram).toContainText('执行机准备工作区');
  await expect(diagram).not.toContainText('运行全部测试');
  const drawn = await diagram.locator('svg').first().boundingBox();
  expect(drawn?.width, 'flowchart LR is wider than tall').toBeGreaterThan((drawn?.height ?? 0) * 2);

  const copyImage = panel.getByTestId('artifact-copy-image');
  await copyImage.click();
  await expect(copyImage).toHaveAttribute('data-copied', '');
  const png = await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    if (item === undefined) return null;
    const bitmap = await createImageBitmap(await item.getType('image/png'));
    return { width: bitmap.width, height: bitmap.height };
  });
  expect(png?.width, 'the copied image is the same left-to-right drawing').toBeGreaterThan((png?.height ?? 0) * 2);
});

test('a diagram in a task reply opens its file among that task\'s artifacts', async ({ page }) => {
  const file = diagramFile({ base: `/api/todos/${TASK.id}/design`, todoId: TASK.id, scopeKey: TASK.id });
  const record = (globalSeq: number, kind: string, payload: unknown) => ({
    sessionId: TASK.latestBuildId,
    runEpoch: 1,
    oarSeq: globalSeq,
    globalSeq,
    at: AT + globalSeq,
    kind,
    payload,
  });
  const records = [
    record(1, 'user', { event: 'user_message', input: '画一张发布流程图' }),
    record(2, 'assistant', { text: `发布流程如下：\n\n${FENCE}`, messageId: 'm-2' }),
  ];
  await mockLive(page, { threads: [THREAD], messages: [], todos: [TASK] }, (path, route, json) =>
    path === `/api/oar/sessions/${TASK.latestBuildId}/records`
      ? json(sessionRecordsBody(TASK.latestBuildId, records, route))
      : file.routes(path, route, json),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/app?pane=tasks&task=${TASK.id}`);
  const reply = page.getByTestId('task-stream-view').getByTestId('md-mermaid');
  await expect(reply).toHaveAttribute('data-state', 'drawn');
  await reply.hover();
  await reply.getByRole('button', { name: '打开' }).click();

  const panel = page.locator('aside[data-maximized]');
  await expect(panel.getByTestId('artifact-name')).toHaveAttribute('data-name', FILE);
  await expect(panel.getByTestId('artifact-diagram')).toHaveAttribute('data-state', 'drawn');
  await expect(panel.getByTestId('artifact-history-toggle')).toBeVisible();
});
