import assert from 'node:assert/strict';
import { join } from 'node:path';
import { startStubProvider, useAsCoordinatorModel } from '../release/coordinator-journey-model.mjs';

// Real in the packaged app: the Coordinator turn (stub model provider -> real
// Coordinator -> real persisted reply), the Coordinator transcript UI, the
// click on the real `message-file-link` button and the file panel it opens.
//
// MOCK BOUNDARY (nothing else is faked):
//  1. GET /api/conversations/<thread>/messages: the page's own fetch is wrapped
//     so the real response, sent with the app's real credentials, comes back
//     with `workspaceFileLinks: true` on the real reply row. The server only
//     stamps that flag when the row has a Runner file source, and a packaged
//     walk has no Runner with a step workspace. Re-issuing the request from
//     Playwright would drop the owner token the desktop shell adds in local
//     server mode.
//  2. POST /api/conversations/<thread>/messages/<row>/file: answered by this
//     script in place of the Runner-backed workspace read, with the same wire
//     shapes routes-message-files.ts returns. Server-side behaviour is covered
//     by apps/server/test/message-file-open.test.ts.
const FILE = 'report.md';
const FILE_TEXT = '# Quarterly report\n\nAdoption grew **12%** this quarter.\n';
const REPLY = `Saved the write-up as ${FILE} in the step workspace.`;
const MESSAGES = /^\/api\/conversations\/[^/]+\/messages$/;
const FILE_ROUTE = /^\/api\/conversations\/([^/]+)\/messages\/([^/]+)\/file$/;
const FILE_ROUTE_URL = (url) => FILE_ROUTE.test(url.pathname);

function replyChunks(request) {
  const isTurn = (request.tools?.length ?? 0) > 0;
  const text = {
    choices: [{ index: 0, delta: { role: 'assistant', content: isTurn ? REPLY : '' } }],
  };
  const stop = { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
  const usage = { prompt_tokens: 12_000, completion_tokens: 12, total_tokens: 12_012 };
  return isTurn ? [text, stop, { choices: [], usage }] : [text, stop];
}

function stampWorkspaceFileLinks({ file, messages }) {
  const pattern = new RegExp(messages);
  const original = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const response = await original(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    if (method !== 'GET' || !response.ok || !pattern.test(url.pathname)) return response;
    const json = await response.clone().json();
    if (!Array.isArray(json?.messages)) return response;
    const mentions = (row) =>
      typeof row.content === 'string'
        ? row.content.includes(file)
        : Array.isArray(row.content) &&
          row.content.some((block) => block?.type === 'text' && block.text?.includes(file));
    const stamped = json.messages.map((row) =>
      row.role === 'assistant' && mentions(row)
        ? { ...row, workspaceFileLinks: true, workspaceFilePaths: [file] }
        : row,
    );
    return new Response(JSON.stringify({ ...json, messages: stamped }), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

async function interceptWorkspaceFiles(window, answer, calls) {
  await window.addInitScript(stampWorkspaceFileLinks, { file: FILE, messages: MESSAGES.source });
  await window.route(FILE_ROUTE_URL, async (route) => {
    const request = route.request();
    if (request.method() !== 'POST') return route.fallback();
    const file = FILE_ROUTE.exec(new URL(request.url()).pathname);
    calls.push({ conversation: file[1], message: file[2], body: request.postDataJSON() });
    const { status, body } = answer.current;
    return route.fulfill({
      status,
      contentType: 'application/json',
      headers: { 'cache-control': 'no-store' },
      body: JSON.stringify(body),
    });
  });
}

export default async function messageWorkspaceFiles({ window, mode, evidenceDir }) {
  const provider = await startStubProvider(replyChunks);
  const calls = [];
  const answer = { current: { status: 200, body: { status: 'ok', text: FILE_TEXT } } };
  try {
    await useAsCoordinatorModel(window, provider.url);
    await interceptWorkspaceFiles(window, answer, calls);
    const message = `packaged files ${mode} ${Date.now() % 100000}`;
    await window.goto(new URL('/app', window.url()).toString());
    await window.getByTestId('chief-composer-block').click({ timeout: 30_000 });
    await window.getByTestId('chief-composer-input').first().click();
    await window.keyboard.type(message);
    await window.keyboard.press('Enter');
    await window.getByText(message, { exact: true }).first().waitFor({ timeout: 30_000 });
    await window.getByText(REPLY).first().waitFor({ timeout: 60_000 });

    // Reload so the stamped history row, not the live stream, renders the reply.
    await window.reload();
    const home = window.getByTestId('home-c');
    const link = home.getByTestId('message-file-link');
    await link.first().waitFor({ timeout: 60_000 });
    assert.equal(await link.count(), 1, 'only the one file named in the reply is a link');
    assert.equal((await link.first().innerText()).trim(), FILE);
    assert.deepEqual(calls, [], 'rendering the reply must not read the file');

    const panel = window.getByTestId('artifact-panel');
    await window.getByTestId('message-file-link').click();
    const rendered = panel.getByTestId('file-preview-markdown');
    await rendered
      .getByRole('heading', { name: 'Quarterly report', level: 1 })
      .waitFor({ timeout: 30_000 });
    assert.equal(
      await rendered.locator('strong').innerText(),
      '12%',
      'the Markdown file opens rendered',
    );
    assert.equal(calls.length, 1, 'one click makes one file read');
    assert.equal(calls[0].body.path, FILE);
    await window.screenshot({ path: join(evidenceDir, `${mode}-message-file-preview.png`) });
    await panel.getByTestId('artifact-mode-source').click();
    const source = panel.getByTestId('file-preview-text');
    await source.waitFor({ timeout: 15_000 });
    assert.match(await source.innerText(), /# Quarterly report/, 'Source shows the Markdown');
    assert.equal(calls.length, 1, 'switching to the source reads nothing again');

    await window.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached', timeout: 15_000 });

    // The Runner no longer has the file: the panel says so and shows no text.
    answer.current = { status: 404, body: { status: 'gone' } };
    await window.getByTestId('message-file-link').click();
    await panel.getByTestId('workspace-file-notice').waitFor({ timeout: 30_000 });
    assert.equal(
      await panel
        .locator('[data-testid="file-preview-markdown"], [data-testid="file-preview-text"]')
        .count(),
      0,
      'gone file shows text',
    );
    assert.equal(calls.length, 2, 'reopening reads the file again');
    await window.screenshot({ path: join(evidenceDir, `${mode}-message-file-gone.png`) });
    await window.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached', timeout: 15_000 });
  } finally {
    provider.close();
  }
}
