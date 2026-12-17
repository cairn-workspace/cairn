import { expect, type Locator, type Page, test } from '@playwright/test';
import { mockLive, type Row, TASK, THREAD } from './chief-home-mock.js';
import { expectDraft } from './plain-field';

type Reply = { status: number; body: unknown };
interface FileCall {
  conversation: string;
  message: string;
  method: string;
  body: unknown;
}

const NOW = Date.UTC(2026, 10, 28, 8);
const BUILD = 'build-1';
const FILE_ROUTE = /^\/api\/conversations\/([^/]+)\/messages\/([^/]+)\/file$/;
const REPORT_TEXT = '# Quarterly report\n\nAdoption grew **12%** this quarter. <img src="x" alt="raw">\n';

const TASK_DONE = {
  ...TASK,
  phase: 'done',
  phaseAt: NOW,
  lastRunAt: NOW,
  hasPlan: false,
  buildHistory: [],
};
const BUILD_RECORD = {
  id: BUILD,
  todoId: TASK.id,
  withPlan: false,
  prevPhase: null,
  triggerSource: 'user',
  planDocId: null,
  errorMessage: null,
  prUrl: null,
  prNumber: null,
  diffHash: null,
  createdAt: NOW - 100_000,
};

const MAIN_TEXT = [
  'Saved the write-up as report.md and the figures in notes/summary.md.',
  'Numbers are in [Q3 numbers](docs/q3\\_report.md), the log is `build.log`, and the vendor copy is [report.md](https://example.com/report.md).',
  'Not files: /etc/hosts.md and ../outside.md and %2e%2e/x.md and C:\\temp\\y.md.',
  '',
  '- notes/list.md',
  '',
  '```sh',
  'cat deliverable.md',
  '```',
].join('\n');

type FlaggedRow = Row & { workspaceFileLinks?: true; workspaceFilePaths?: string[] };
const reply = (id: string, text: string, at: number, flagged = true): FlaggedRow => ({
  id,
  role: 'assistant',
  content: text,
  createdAt: at,
  ...(flagged ? { workspaceFileLinks: true as const, workspaceFilePaths: text === MAIN_TEXT ? ['report.md', 'notes/summary.md', 'docs/q3_report.md', 'build.log', 'notes/list.md'] : [...text.matchAll(/[\w-]+(?:\/[\w.-]+)*\.[\w-]+/g)].map((match) => match[0]) } : {}),
});

function gate<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
const ok = (text: string): Reply => ({ status: 200, body: { status: 'ok', text } });

async function world(page: Page, options: { coordinator?: Row[]; task?: Row[]; locale?: 'en' | 'zh' } = {}) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript((locale) => {
    if (locale === 'en') localStorage.setItem('cairn.locale', 'en');
    localStorage.setItem('cairn-theme', 'dark');
  }, options.locale ?? 'en');
  const calls: FileCall[] = [];
  const state = { threads: [THREAD], messages: options.coordinator ?? [], todos: [TASK_DONE] };
  const task = { rows: options.task ?? [] };
  const answer: { current: (call: FileCall) => Promise<Reply> | Reply } = { current: () => ok(REPORT_TEXT) };
  await mockLive(page, state, (path, route, json) => {
    const file = FILE_ROUTE.exec(path);
    if (file !== null) {
      const call: FileCall = {
        conversation: file[1] ?? '',
        message: file[2] ?? '',
        method: route.request().method(),
        body: route.request().postDataJSON(),
      };
      calls.push(call);
      return (async () => {
        const { status, body } = await answer.current(call);
        await json(body, status);
      })();
    }
    if (path === `/api/todos/${TASK.id}`) return json(TASK_DONE);
    return undefined;
  });
  return { calls, state, task, answer };
}

interface Surface {
  name: 'Coordinator';
  url: string;
  conversation: string;
  root: (page: Page) => Locator;
  message: (root: Locator) => Locator;
  seed: (rows: Row[]) => { coordinator?: Row[]; task?: Row[] };
}

const SURFACES: Surface[] = [
  {
    name: 'Coordinator',
    url: '/app',
    conversation: THREAD.id,
    root: (page) => page.getByTestId('home-c'),
    message: (root) => root.getByTestId('chief-msg').filter({ hasText: 'Saved the write-up' }),
    seed: (rows) => ({ coordinator: rows }),
  },
];

const links = (scope: Locator) => scope.getByTestId('message-file-link');
// The file panel's viewer: the rendered Markdown document or the numbered line view.
const fileView = (scope: Locator) =>
  scope.locator('[data-testid="file-preview-markdown"], [data-testid="file-preview-text"]');
const link = (scope: Locator, name: string) => scope.getByRole('button', { name, exact: true });
// The file panel, showing the file named `name`.
const preview = (page: Page, name: string) =>
  page.getByTestId('artifact-panel').filter({ has: page.locator(`[data-testid="artifact-name"][data-name="${name}"]`) });
const notice = (scope: Locator) => scope.getByTestId('workspace-file-notice').getByRole('heading');
const rectOf = (locator: Locator) =>
  locator.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)];
  });

for (const surface of SURFACES) {
  test.describe(`${surface.name}: a file named in a reply opens in the file panel`, () => {
    test('links the relative file mentions of the stamped reply, in text, inline code and Markdown targets, and nothing else', async ({ page }) => {
      const owner: FlaggedRow = { id: 'owner', role: 'user', content: 'Please keep report.md', createdAt: 5, workspaceFileLinks: true };
      const w = await world(page, surface.seed([owner, reply('reply', MAIN_TEXT, 10)]));
      await page.goto(surface.url);
      const root = surface.root(page);
      const message = surface.message(root);
      await expect(message).toBeVisible();

      await expect(links(message)).toHaveText(['report.md', 'notes/summary.md', 'Q3 numbers', 'build.log', 'notes/list.md']);
      await expect(link(message, 'build.log').locator('code')).toHaveText('build.log');
      const external = message.locator('a[href="https://example.com/report.md"]');
      await expect(external).toHaveText('report.md');
      await expect(links(external)).toHaveCount(0);
      await expect(links(message.locator('pre'))).toHaveCount(0);
      await expect(message.locator('pre')).toContainText('cat deliverable.md');
      await expect(message).toContainText('/etc/hosts.md and ../outside.md and %2e%2e/x.md');
      await expect(links(root)).toHaveCount(5);
      expect(w.calls).toEqual([]);
    });

    test('only this row’s authoritative paths become buttons, and an absent list stays plain', async ({ page }) => {
      const partial = { ...reply('partial', 'Saved the write-up as first.md and second.md', 10), workspaceFilePaths: ['second.md'] };
      const old = { ...reply('old', 'Saved the write-up as old.md', 11), workspaceFilePaths: undefined };
      await world(page, surface.seed([partial, old]));
      await page.goto(surface.url);
      const root = surface.root(page);
      await expect(links(root)).toHaveText(['second.md']);
      await expect(root).toContainText('first.md');
      await expect(root).toContainText('old.md');
    });

    test('does not turn Chinese/English slash prose or version numbers into workspace file links', async ({ page }) => {
      const text =
        '「排查并修复“需要你回答”里误出现不该出现的卡片/跳过问题」已修好：图片/原型会先出现在主对话，已补自动化测试并做了浅色/深色实测截图。也核对了 light/dark、origin/main 和 v1.2，详见 report.md。';
      const row: FlaggedRow = {
        id: 'slash-prose',
        role: 'assistant',
        content: text,
        createdAt: 12,
        workspaceFileLinks: true,
        workspaceFilePaths: [
          '里误出现不该出现的卡片/跳过问题',
          '图片/原型会先出现在主对话',
          '已补自动化测试并做了浅色/深色实测截图',
          'light/dark',
          'origin/main',
          'v1.2',
          'report.md',
        ],
      };
      await world(page, surface.seed([row]));
      await page.goto(surface.url);
      const root = surface.root(page);
      const message = root.getByTestId('chief-msg').filter({ hasText: '图片/原型会先出现在主对话' });
      await expect(message).toBeVisible();
      await expect(links(message)).toHaveText(['report.md']);
    });

    test('a reply without the flag never links, even beside a flagged one', async ({ page }) => {
      const w = await world(page, surface.seed([reply('plain', 'Saved the write-up as report.md', 10, false)]));
      await page.goto(surface.url);
      const root = surface.root(page);
      await expect(surface.message(root)).toContainText('report.md');
      await expect(links(root)).toHaveCount(0);
      expect(w.calls).toEqual([]);
    });

    test('a click posts the conversation, the exact row and the relative path, and opens the file in the panel beside the chat', async ({ page }) => {
      const w = await world(page, surface.seed([reply('reply', MAIN_TEXT, 10)]));
      const pending = gate<Reply>();
      w.answer.current = () => pending.promise;
      await page.goto(surface.url);
      const message = surface.message(surface.root(page));
      const trigger = link(message, 'report.md');
      await expect(trigger).toBeVisible();

      await trigger.click();
      const panel = preview(page, 'report.md');
      await expect(panel).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page).toHaveURL(/artifact=workspace%3A/);
      await expect(fileView(panel)).toHaveCount(0);
      await expect.poll(() => w.calls).toEqual([
        { conversation: surface.conversation, message: 'reply', method: 'POST', body: { path: 'report.md' } },
      ]);
      await expect(page.getByTestId('chief-composer-input')).toBeVisible();
      await expect(message).toBeVisible();

      pending.release(ok(REPORT_TEXT));
      await expect(fileView(panel)).toContainText('Quarterly report');

      await page.keyboard.press('Escape');
      await expect(page.getByTestId('artifact-panel')).toHaveCount(0);
      await expect(page).not.toHaveURL(/artifact=/);
      expect(w.calls).toHaveLength(1);
    });

    test('C57: a Markdown file opens rendered, Source shows the Markdown and Preview brings the document back', async ({ page }) => {
      await world(page, surface.seed([reply('reply', MAIN_TEXT, 10)]));
      await page.goto(surface.url);
      const message = surface.message(surface.root(page));
      await link(message, 'report.md').click();
      const panel = preview(page, 'report.md');
      const rendered = panel.getByTestId('file-preview-markdown');
      const source = panel.getByTestId('file-preview-text');

      await expect(rendered.getByRole('heading', { name: 'Quarterly report', level: 1 })).toBeVisible();
      await expect(rendered.locator('strong')).toHaveText('12%');
      await expect(rendered).not.toContainText('#');
      await expect(rendered).not.toContainText('**');
      await expect(rendered.locator('img')).toHaveCount(0);
      await expect(source).toHaveCount(0);

      await panel.getByTestId('artifact-mode-source').click();
      await expect(rendered).toHaveCount(0);
      await expect(source).toContainText('# Quarterly report');
      await expect(source).toContainText('Adoption grew **12%** this quarter.');
      await panel.getByTestId('artifact-mode-preview').click();
      await expect(rendered.getByRole('heading', { name: 'Quarterly report', level: 1 })).toBeVisible();
      await expect(source).toHaveCount(0);

      await panel.getByTestId('artifact-mode-source').click();
      await page.keyboard.press('Escape');
      await expect(panel).toHaveCount(0);
      await link(message, 'report.md').click();
      await expect(rendered.getByRole('heading', { name: 'Quarterly report', level: 1 })).toBeVisible();
      await page.keyboard.press('Escape');

      await link(message, 'build.log').click();
      const log = preview(page, 'build.log');
      await expect(log.getByTestId('file-preview-text')).toContainText('Adoption grew **12%** this quarter.');
      await expect(log.getByTestId('file-preview-markdown')).toHaveCount(0);
      await expect(log.getByTestId('artifact-mode-source')).toHaveCount(0);
    });

    test('a Markdown target and an inline-code name open their own paths, and reopening reads the current file', async ({ page }) => {
      const w = await world(page, surface.seed([reply('reply', MAIN_TEXT, 10)]));
      let version = 1;
      w.answer.current = () => ok(`version ${version}\n`);
      await page.goto(surface.url);
      const message = surface.message(surface.root(page));

      await link(message, 'Q3 numbers').click();
      await expect(fileView(preview(page, 'docs/q3_report.md'))).toHaveText('version 1');
      await page.keyboard.press('Escape');
      await expect(preview(page, 'docs/q3_report.md')).toHaveCount(0);
      version = 2;
      await link(message, 'Q3 numbers').click();
      await expect(fileView(preview(page, 'docs/q3_report.md'))).toHaveText('version 2');
      version = 3;
      await link(message, 'Q3 numbers').click();
      await expect(fileView(preview(page, 'docs/q3_report.md'))).toHaveText('version 3');
      // The file left the workspace: opening it again never shows the text read before.
      const pending = gate<Reply>();
      w.answer.current = () => pending.promise;
      await link(message, 'Q3 numbers').click();
      await expect(fileView(preview(page, 'docs/q3_report.md'))).toHaveCount(0);
      pending.release({ status: 410, body: { status: 'gone' } });
      await expect(notice(preview(page, 'docs/q3_report.md'))).toHaveText('This file is no longer in the step’s workspace');
      w.answer.current = () => ok('log\n');
      await link(message, 'build.log').click();
      await expect(preview(page, 'build.log')).toBeVisible();
      await expect
        .poll(() => w.calls.map((call) => call.body))
        .toEqual([...Array.from({ length: 4 }, () => ({ path: 'docs/q3_report.md' })), { path: 'build.log' }]);
    });

    test('the latest click wins: a slow earlier answer never replaces the file last opened', async ({ page }) => {
      const w = await world(page, surface.seed([reply('reply', MAIN_TEXT, 10)]));
      const slow = gate<Reply>();
      w.answer.current = (call) => ((call.body as { path: string }).path === 'report.md' ? slow.promise : ok('SUMMARY TEXT\n'));
      await page.goto(surface.url);
      const message = surface.message(surface.root(page));

      await link(message, 'report.md').click();
      await expect(preview(page, 'report.md')).toBeVisible();
      await link(message, 'notes/summary.md').click();
      const summary = preview(page, 'notes/summary.md');
      await expect(fileView(summary)).toHaveText('SUMMARY TEXT');

      slow.release(ok('STALE REPORT\n'));
      await page.waitForTimeout(150);
      await expect(fileView(summary)).toHaveText('SUMMARY TEXT');
      await expect(page.getByText('STALE REPORT')).toHaveCount(0);
    });

    for (const entry of [
      { status: 'gone', http: 410, copy: 'This file is no longer in the step’s workspace', action: [] },
      { status: 'offline', http: 503, copy: 'The runner is offline', action: ['Retry'] },
      { status: 'unsupported', http: 422, copy: 'This file cannot be previewed', action: ['Download'] },
      { status: 'unavailable', http: 404, copy: 'This file is unavailable right now', action: ['Retry'] },
    ] as const) {
      test(`${entry.status} shows its own notice and no file text, and opening it again reads it again`, async ({ page }) => {
        const w = await world(page, surface.seed([reply('reply', MAIN_TEXT, 10)]));
        w.answer.current = () => ({ status: entry.http, body: { status: entry.status } });
        await page.goto(surface.url);
        const message = surface.message(surface.root(page));
        await link(message, 'report.md').click();
        const panel = preview(page, 'report.md');
        await expect(notice(panel)).toHaveText(entry.copy);
        await expect(panel.getByTestId('workspace-file-notice').getByRole('button')).toHaveText([...entry.action]);
        await expect(fileView(panel)).toHaveCount(0);

        w.answer.current = () => ok('back online\n');
        await link(message, 'report.md').click();
        await expect(fileView(preview(page, 'report.md'))).toHaveText('back online');
      });
    }

    test('Retry on an offline runner reads the file again in place', async ({ page }) => {
      const w = await world(page, surface.seed([reply('reply', MAIN_TEXT, 10)]));
      w.answer.current = () => ({ status: 503, body: { status: 'offline' } });
      await page.goto(surface.url);
      await link(surface.message(surface.root(page)), 'report.md').click();
      const panel = preview(page, 'report.md');
      await expect(notice(panel)).toHaveText('The runner is offline');
      w.answer.current = () => ok('back online\n');
      await panel.getByRole('button', { name: 'Retry', exact: true }).click();
      await expect(fileView(panel)).toHaveText('back online');
      expect(w.calls).toHaveLength(2);
    });

    test('a failed request or an invalid file answer reads as unavailable without leaking raw errors', async ({ page }) => {
      const w = await world(page, surface.seed([reply('reply', MAIN_TEXT, 10)]));
      w.answer.current = () => ({ status: 500, body: { error: 'ECONNRESET stack trace' } });
      await page.goto(surface.url);
      const message = surface.message(surface.root(page));
      await link(message, 'report.md').click();
      await expect(notice(preview(page, 'report.md'))).toHaveText('This file is unavailable right now');
      await expect(page.getByText('ECONNRESET')).toHaveCount(0);

      w.answer.current = () => ok('a\u0000b');
      await page.keyboard.press('Escape');
      await link(message, 'report.md').click();
      await expect(notice(preview(page, 'report.md'))).toHaveText('This file is unavailable right now');
    });

    test('a web page, a CSV and a PDF named in a reply open in the file panel', async ({ page }) => {
      const w = await world(page, surface.seed([reply('reply', 'Built site/index.html, data/q3.csv and docs/brief.pdf', 10)]));
      w.answer.current = (call) =>
        (call.body as { path: string }).path === 'site/index.html'
          ? ok('<!doctype html><h1>Launch page</h1>')
          : ok('region,growth\nnorth,12\nsouth,8\n');
      const raw: string[] = [];
      await page.route((url) => url.pathname.endsWith('/file/raw'), (route) => {
        raw.push(new URL(route.request().url()).search);
        return route.fulfill({ status: 404, body: '' });
      });
      await page.goto(surface.url);
      const message = surface.root(page).getByTestId('chief-msg').filter({ hasText: 'Built site' });

      await link(message, 'site/index.html').click();
      const site = preview(page, 'site/index.html');
      await expect(site.getByTestId('artifact-html-preview')).toBeVisible();
      await expect(site.getByTestId('design-frame').contentFrame().getByRole('heading', { name: 'Launch page' })).toBeVisible();
      await site.getByTestId('artifact-mode-source').click();
      await expect(site.getByTestId('file-preview-text')).toContainText('<h1>Launch page</h1>');

      await link(message, 'data/q3.csv').click();
      await expect(preview(page, 'data/q3.csv').getByTestId('artifact-sheet')).toContainText('north');

      await link(message, 'docs/brief.pdf').click();
      const pdf = preview(page, 'docs/brief.pdf');
      await expect(pdf.getByTestId('artifact-body')).toHaveAttribute('data-kind', 'pdf');
      await expect.poll(() => raw).toContain('?path=docs%2Fbrief.pdf');
      await expect(page.getByTestId('media-lightbox')).toHaveCount(0);
      expect(w.calls.map((call) => (call.body as { path: string }).path)).toEqual(['site/index.html', 'data/q3.csv']);
    });

    test('a file with no preview, such as a zip, says so and offers its download without asking the runner', async ({ page }) => {
      const w = await world(page, surface.seed([reply('reply', 'Packed the build as dist/app.zip', 10)]));
      await page.goto(surface.url);
      await link(surface.root(page).getByTestId('chief-msg').filter({ hasText: 'Packed the build' }), 'dist/app.zip').click();
      const panel = preview(page, 'dist/app.zip');
      const unsupported = panel.getByTestId('file-preview-unsupported');
      await expect(unsupported).toContainText('No preview. Download to view');
      await expect(unsupported.getByRole('button', { name: 'Download', exact: true })).toBeVisible();
      await panel.getByTestId('artifact-name').click();
      await expect(page.getByTestId('artifact-download')).toHaveAttribute(
        'href',
        `/api/conversations/${surface.conversation}/messages/reply/file/raw?path=dist%2Fapp.zip`,
      );
      await expect(page.getByTestId('artifact-download')).toHaveAttribute('download', 'app.zip');
      expect(w.calls).toEqual([]);
    });

    test('adjacent replies link only their own genuine row', async ({ page }) => {
      const rows = [
        reply('c-first', 'Saved the write-up as first.md', 10),
        reply('c-plain', 'Saved the write-up as shared.md', 11, false),
        reply('c-second', 'Saved the write-up as shared.md and second.md', 12),
      ];
      const w = await world(page, surface.seed(rows));
      await page.goto(surface.url);
      const root = surface.root(page);
      const holder = (text: string) => root.getByTestId('chief-reply').filter({ hasText: text });

      await link(holder('as first.md').first(), 'first.md').click();
      await expect.poll(() => w.calls.at(-1)).toMatchObject({ conversation: surface.conversation, message: 'c-first', body: { path: 'first.md' } });

      const plain = holder('as shared.md').filter({ hasNotText: 'second.md' });
      await expect(plain).toContainText('shared.md');
      await expect(links(plain)).toHaveCount(0);

      const second = holder('second.md');
      await expect(links(second)).toHaveText(['shared.md', 'second.md']);
      await link(second, 'shared.md').click();
      await expect.poll(() => w.calls.at(-1)).toMatchObject({ message: 'c-second', body: { path: 'shared.md' } });
      await link(second, 'second.md').click();
      await expect.poll(() => w.calls.at(-1)).toMatchObject({ message: 'c-second', body: { path: 'second.md' } });
      expect(w.calls.every((call) => call.conversation === surface.conversation)).toBe(true);
    });

    test('at 390px the file fills the screen as the panel does there, and long lines stay inside it', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 800 });
      const longName = 'docs/quarterly-adoption-report-for-new-installations-2026-11-28-final-final.md';
      const w = await world(page, surface.seed([reply('reply', `Saved the write-up as ${longName}`, 10)]));
      w.answer.current = () => ok(`${'x'.repeat(400)}\n${Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n')}\n`);
      await page.goto(surface.url);
      await link(page, longName).click();
      const panel = preview(page, longName);
      await expect(fileView(panel)).toContainText('line 79');
      await expect.poll(async () => Math.round((await panel.boundingBox())?.width ?? 0)).toBe(390);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.getByTestId('artifact-focus-chat').click();
      await expect(panel).toBeHidden();
      await expect(page.getByTestId('chief-composer-input')).toBeVisible();
    });
  });
}

test('a Coordinator reply that arrives live links once its row carries the flag', async ({ page }) => {
  const w = await world(page, { coordinator: [reply('early', 'Nothing to open yet', 5)] });
  await page.goto('/app');
  const home = page.getByTestId('home-c');
  await expect(home).toContainText('Nothing to open yet');
  const stream = `/api/conversations/${THREAD.id}/stream`;
  await page.waitForFunction((u) => window.__es.some((es) => es.url.includes(u)), stream);

  const live = reply('live-reply', 'Saved the write-up as live.md', 20);
  w.state.messages = [...w.state.messages, live];
  await page.evaluate(([u, ev]) => window.__es.find((es) => es.url.includes(u as string))?.emit(ev), [stream, { type: 'message', message: live }] as const);
  await link(home, 'live.md').click();
  await expect(preview(page, 'live.md')).toBeVisible();
  await expect.poll(() => w.calls.at(-1)).toMatchObject({ conversation: THREAD.id, message: 'live-reply', body: { path: 'live.md' } });
});

test('the Coordinator keeps its composer draft and pending question while a file opens and closes', async ({ page }) => {
  const question: Row = {
    id: 'row-ask-0000000a',
    role: 'assistant',
    createdAt: 20,
    content: JSON.stringify({
      kind: 'ask_user_question',
      requestId: 'ask-0000000a',
      status: 'pending',
      questions: [{ header: 'Publish', question: 'Publish the report now?', options: [{ label: 'Publish' }, { label: 'Hold', recommended: true }] }],
      answers: null,
      provenance: 'watch:todo-1',
    }),
  };
  const w = await world(page, { coordinator: [reply('reply', MAIN_TEXT, 10), question] });
  await page.goto('/app');
  const home = page.getByTestId('home-c');
  const message = SURFACES[0]?.message(home) ?? home;
  const asked = home.getByText('Publish the report now?');
  await expect(asked).toBeVisible();
  const input = home.getByTestId('chief-composer-input');
  await input.fill('half-written follow-up');
  const before = [await rectOf(message), await rectOf(asked)];

  await link(message, 'report.md').click();
  await expect(fileView(preview(page, 'report.md'))).toBeVisible();
  await expect(asked).toBeVisible();
  await expectDraft(input).toBe('half-written follow-up');
  await preview(page, 'report.md').getByTestId('artifact-close').click();
  await expect(page.getByTestId('artifact-panel')).toHaveCount(0);
  await expectDraft(input).toBe('half-written follow-up');
  expect([await rectOf(message), await rectOf(asked)]).toEqual(before);
  expect(w.calls).toHaveLength(1);
});

test('the notices are localized in Chinese', async ({ page }) => {
  const w = await world(page, { locale: 'zh', coordinator: [reply('reply', MAIN_TEXT, 10)] });
  await page.goto('/app');
  const message = page.getByTestId('home-c').getByTestId('chief-msg').filter({ hasText: 'Saved the write-up' });
  const seen = new Set<string>();
  for (const entry of [
    { status: 'offline', http: 503, copy: '这台执行机已离线' },
    { status: 'gone', http: 410, copy: '这个文件已不在该步骤的工作区中' },
    { status: 'unsupported', http: 422, copy: '这个文件无法预览' },
    { status: 'unavailable', http: 404, copy: '暂时无法打开这个文件' },
  ]) {
    w.answer.current = () => ({ status: entry.http, body: { status: entry.status } });
    await link(message, 'report.md').click();
    await expect(notice(preview(page, 'report.md'))).toHaveText(entry.copy);
    seen.add(entry.copy);
  }
  expect(seen.size).toBe(4);
});
