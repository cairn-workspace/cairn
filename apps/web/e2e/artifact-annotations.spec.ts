import { expect, type Page, type Route, test } from '@playwright/test';
import { mockLive, TASK, THREAD } from './chief-home-mock';

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const PROTO_TASK = { ...TASK, id: 'todo-glass', title: '主输入框玻璃方案', latestBuildId: 'build-glass' };
const PROTOTYPES = `<!doctype html><html><body style="font:16px sans-serif;padding:40px">
<h1>主输入框玻璃方案</h1>
<div role="tablist" aria-label="方案"><button role="tab" aria-selected="true">方案 A</button><button role="tab" aria-selected="false">方案 B</button></div>
<div style="margin-top:40px;padding:16px;border-radius:24px;background:#eef">
  <input aria-label="输入框" placeholder="问点什么" />
  <button style="padding:6px 12px">发送</button>
</div>
</body></html>`;
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
    '1f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const SHOT = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800"><rect width="1200" height="800" fill="#ecebe6"/><rect x="200" y="560" width="800" height="120" rx="60" fill="#9a6500"/></svg>`;
const OPTION_A = '方案 A：液态悬浮胶囊';

type Note = Record<string, unknown> & { id: string; token: string; status: string };

function glassQuestion() {
  return {
    id: 'req-glass',
    role: 'assistant',
    createdAt: 30,
    content: JSON.stringify({
      kind: 'ask_user_question',
      requestId: 'req-glass',
      status: 'pending',
      questions: [
        {
          header: '主输入框玻璃方案',
          question: '选哪一版？',
          options: [{ label: OPTION_A }, { label: '方案 B：磨砂底栏' }],
        },
      ],
      answers: null,
      provenance: `watch:${PROTO_TASK.id}`,
      askedFor: [`oar-question-session:${PROTO_TASK.latestBuildId}`],
    }),
  };
}

function version(id: string, fileName: string, attachmentId: string) {
  return {
    id,
    todoId: PROTO_TASK.id,
    fileName,
    seq: 1,
    attachmentId,
    sizeBytes: 512,
    source: 'agent',
    restoredFromSeq: null,
    createdAt: Date.now() - 60_000,
  };
}

async function openWorkspace(page: Page, opts: { question: boolean; image?: boolean }) {
  const notes: Note[] = [];
  const posted: Record<string, unknown>[] = [];
  const answers: unknown[] = [];
  const deleted: string[] = [];
  const proto = version('ver-glass-1', 'prototypes.html', 'att-proto');
  const shot = version('ver-shot-1', 'composer.png', 'att-shot');
  let uploads = 0;
  const messages = [
    { id: 'ask', role: 'user', content: '做两版主输入框玻璃方案', createdAt: 10 },
    ...(opts.image === true
      ? [
          {
            id: 'shot',
            role: 'assistant',
            content: '截图在这里\n\n![composer.png](attachment:t1/att-shot.png)',
            createdAt: 20,
          },
        ]
      : []),
    ...(opts.question ? [glassQuestion()] : []),
  ];
  await mockLive(page, { threads: [THREAD], messages, todos: [PROTO_TASK] } as Parameters<typeof mockLive>[1], (path, route: Route, json) => {
    const method = route.request().method();
    if (path === '/api/attachments/att-proto/artifact')
      return json({ todoId: PROTO_TASK.id, fileName: 'prototypes.html', kind: 'page', versionId: proto.id, versionSeq: 1, versionCount: 1 });
    if (path === '/api/attachments/att-shot/artifact')
      return json({ todoId: PROTO_TASK.id, fileName: 'composer.png', kind: 'image', versionId: shot.id, versionSeq: 1, versionCount: 1 });
    if (path === `/api/todos/${PROTO_TASK.id}`) return json(PROTO_TASK);
    if (path === `/api/todos/${PROTO_TASK.id}/design`)
      return json({
        pages: [
          { fileName: 'prototypes.html', kind: 'page', current: proto, versionCount: 1, shareToken: null },
          { fileName: 'composer.png', kind: 'image', current: shot, versionCount: 1, shareToken: null },
        ],
        shareOrigin: null,
      });
    if (path === `/api/todos/${PROTO_TASK.id}/design/prototypes.html/versions`) return json([proto]);
    if (path === `/api/design/versions/${proto.id}/page`)
      return route.fulfill({ status: 200, contentType: 'text/html', body: PROTOTYPES });
    if (path === '/api/uploads/grant' && method === 'POST') {
      uploads += 1;
      return json({
        uploadUrl: '/api/uploads',
        grant: `grant-note-${uploads}`,
        key: `t1/note-${uploads}.png`,
        attachmentId: `note-${uploads}`,
        fileName: `批注-${uploads}.png`,
      });
    }
    if (path === '/api/uploads/upload' && method === 'POST')
      return json({ id: `note-${uploads}`, key: `t1/note-${uploads}.png`, sizeBytes: PNG.length });
    if (path === '/api/attachments/att-shot')
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: SHOT });
    if (/^\/api\/attachments\/note-\d+$/.test(path))
      return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
    if (path === '/api/teams/t1/artifact-notes' && method === 'GET') return json(notes);
    if (path === '/api/teams/t1/artifact-notes' && method === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      posted.push(body);
      const note = { ...body, id: `note-row-${posted.length}`, createdAt: Date.now(), sentAt: null, status: 'draft' } as Note;
      notes.push(note);
      return json(note, 201);
    }
    const removed = /^\/api\/teams\/t1\/artifact-notes\/([^/]+)$/.exec(path)?.[1];
    if (removed !== undefined && method === 'DELETE') {
      deleted.push(removed);
      notes.splice(notes.findIndex((note) => note.id === removed), 1);
      return route.fulfill({ status: 204 });
    }
    if (path === '/api/teams/t1/chief/threads/chief-home/questions/req-glass/answer' && method === 'POST') {
      const body = route.request().postDataJSON() as { answers: { attachments?: string[] }[] };
      answers.push(body);
      const sent = new Set(body.answers.flatMap((answer) => answer.attachments ?? []));
      for (const note of notes) if (sent.has(note.token)) Object.assign(note, { sentAt: Date.now(), status: 'sent' });
      return json({ ...JSON.parse(glassQuestion().content), status: 'answered', answers: body.answers });
    }
    return undefined;
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  return { notes, posted, answers, deleted };
}

async function openPrototypes(page: Page) {
  await page.goto('/app?artifact=att-proto.html&artifactName=prototypes.html');
  const panel = page.getByTestId('artifact-panel');
  const frame = panel.getByTestId('design-frame').contentFrame();
  await expect(frame.getByRole('button', { name: '发送' })).toBeVisible();
  return { panel, frame };
}

async function pinOnSend(page: Page, body: string) {
  const { panel, frame } = await openPrototypes(page);
  await panel.getByTestId('artifact-comment-toggle').click();
  await expect(panel.getByTestId('artifact-comment-toggle')).toHaveAttribute('aria-pressed', 'true');
  await frame.getByRole('button', { name: '发送' }).click();
  await page.getByTestId('annotation-input').fill(body);
  await page.getByTestId('annotation-save').click();
  return panel;
}

test('a note pinned on a prototype element rides the 方案 A answer with its screenshot and words', async ({ page }) => {
  const { posted, answers } = await openWorkspace(page, { question: true });
  const panel = await pinOnSend(page, '发送按钮再大一点');

  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]).toMatchObject({
    scopeKey: PROTO_TASK.id,
    fileName: 'prototypes.html',
    n: 1,
    body: '发送按钮再大一点',
    anchor: { kind: 'element', label: 'button' },
    route: { kind: 'question', requestId: 'req-glass', step: 0 },
  });
  await expect(panel.getByTestId('annotation-pin')).toHaveAttribute('data-state', 'draft');
  await expect(panel.getByTestId('artifact-comment-count')).toHaveText('1');

  const card = page.locator('[data-testid="chief-question"][data-request-id="req-glass"]');
  await expect(card.getByTestId('chief-question-attachments').locator('img')).toHaveCount(1);
  await card.getByRole('button', { name: new RegExp(OPTION_A) }).click();

  await expect.poll(() => answers.length).toBe(1);
  const [answer] = (answers[0] as { answers: { choices?: string[]; attachments?: string[] }[] }).answers;
  expect(answer?.choices).toEqual([OPTION_A]);
  expect(answer?.attachments).toHaveLength(1);
  expect(answer?.attachments?.[0]).toContain('发送按钮再大一点');
  expect(answer?.attachments?.[0]).toContain('prototypes.html 第 1 版');
  expect(answer?.attachments?.[0]).toContain('(attachment:t1/note-1.png)');
});

test('after the rework delivery an earlier note shows 已处理', async ({ page }) => {
  const { notes } = await openWorkspace(page, { question: false });
  notes.push({
    id: 'note-row-old',
    scopeKey: PROTO_TASK.id,
    fileName: 'prototypes.html',
    versionLabel: '第 1 版',
    n: 1,
    anchor: { kind: 'point', x: 0.5, y: 0.3 },
    body: '标题太挤',
    token: '![批注 1](attachment:t1/note-old.png)',
    route: { kind: 'question', requestId: 'req-old', step: 0 },
    createdAt: Date.now() - 120_000,
    sentAt: Date.now() - 90_000,
    status: 'handled',
  });
  const { panel } = await openPrototypes(page);
  const pin = panel.getByTestId('annotation-pin');
  await expect(pin).toHaveAttribute('data-state', 'handled');
  await pin.click();
  await expect(page.getByTestId('annotation-note-status')).toHaveText('已处理');
  await expect(page.getByTestId('annotation-delete')).toHaveCount(0);
  await expect(panel.getByTestId('artifact-comment-count')).toHaveCount(0);
});

test('with no open question the note goes into the main composer', async ({ page }) => {
  const { posted } = await openWorkspace(page, { question: false });
  await pinOnSend(page, '标题太挤');
  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]).toMatchObject({ route: { kind: 'composer' }, body: '标题太挤' });
  const composer = page.getByTestId('chief-composer-block');
  await expect(composer.locator('img')).toHaveCount(1);
});

test('a pin on a delivered PNG works the same way', async ({ page }) => {
  const { posted, answers } = await openWorkspace(page, { question: true, image: true });
  await page.goto('/app');
  await page.getByTestId('chief-stream').locator('button:has(img)').first().click();
  const lightbox = page.getByTestId('media-lightbox');
  await expect(lightbox.getByTestId('media-lightbox-image')).toBeVisible();
  await lightbox.getByTestId('artifact-comment-toggle').click();
  await lightbox.getByTestId('annotation-point-target').click({ position: { x: 200, y: 150 } });
  await page.getByTestId('annotation-input').fill('这里的阴影太重');
  await page.getByTestId('annotation-save').click();

  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]).toMatchObject({
    fileName: 'composer.png',
    anchor: { kind: 'point' },
    route: { kind: 'question', requestId: 'req-glass' },
  });
  await expect(lightbox.getByTestId('annotation-pin')).toHaveAttribute('data-state', 'draft');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(lightbox).toHaveCount(0);

  const card = page.locator('[data-testid="chief-question"][data-request-id="req-glass"]');
  await expect(card.getByTestId('chief-question-attachments').locator('img')).toHaveCount(1);
  await card.getByRole('button', { name: new RegExp(OPTION_A) }).click();
  await expect.poll(() => answers.length).toBe(1);
  const [answer] = (answers[0] as { answers: { attachments?: string[] }[] }).answers;
  expect(answer?.attachments?.[0]).toContain('这里的阴影太重');
  expect(answer?.attachments?.[0]).toContain('composer.png 第 1 版');
});

test('a note pinned on another device shows in the open question, and removing its tile deletes it', async ({ page }) => {
  const { notes, deleted, answers } = await openWorkspace(page, { question: true });
  const draft = (id: string, n: number, body: string) => ({
    id,
    scopeKey: PROTO_TASK.id,
    fileName: 'prototypes.html',
    versionLabel: '第 1 版',
    n,
    anchor: { kind: 'point', x: 0.2 * n, y: 0.4 },
    body,
    token: `![批注 ${n} · prototypes.html 第 1 版：${body}](attachment:t1/note-${n}.png)`,
    route: { kind: 'question', requestId: 'req-glass', step: 0 },
    createdAt: Date.now() - 30_000,
    sentAt: null,
    status: 'draft',
  });
  notes.push(draft('note-row-mac-1', 1, '换成更浅的玻璃'), draft('note-row-mac-2', 2, '去掉描边'));
  await page.goto('/app');
  const card = page.locator('[data-testid="chief-question"][data-request-id="req-glass"]');
  const strip = card.getByTestId('chief-question-attachments');
  await expect(strip.locator('img')).toHaveCount(2);
  await strip.locator('[data-slot="attachment-remove"]').nth(1).click();
  await expect.poll(() => deleted).toEqual(['note-row-mac-2']);
  await expect(strip.locator('img')).toHaveCount(1);
  await card.getByRole('button', { name: new RegExp(OPTION_A) }).click();
  await expect.poll(() => answers.length).toBe(1);
  const [answer] = (answers[0] as { answers: { attachments?: string[] }[] }).answers;
  expect(answer?.attachments).toEqual([notes[0]?.token]);
});
