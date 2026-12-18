import { expect, type Locator, type Page, type Route, test } from '@playwright/test';
import { AGENT, HISTORY, mockLive, PROJECT, sessionRecordsBody, TASK, teamProvider, THREAD } from './chief-home-mock';
import { expectDraft } from './plain-field';

const SESSION = TASK.latestBuildId;
const MODEL = { provider: 'r3-gw', modelId: 'claude-sonnet-5' };
const SESSION_RECORDS = [
  {
    sessionId: SESSION,
    runEpoch: 1,
    oarSeq: 1,
    globalSeq: 1,
    at: Date.now() - 30_000,
    kind: 'lifecycle',
    payload: { agentPath: [], event: 'model', model: `${MODEL.provider}/${MODEL.modelId}` },
  },
  {
    sessionId: SESSION,
    runEpoch: 1,
    oarSeq: 2,
    globalSeq: 2,
    at: Date.now() - 20_000,
    kind: 'user',
    payload: { agentPath: [], text: '修复看板拖拽后计数不刷新' },
  },
  {
    sessionId: SESSION,
    runEpoch: 1,
    oarSeq: 3,
    globalSeq: 3,
    at: Date.now() - 10_000,
    kind: 'assistant',
    payload: { agentPath: [], text: '在看计数逻辑。', messageId: 'reply-1' },
  },
];

async function beginComposition(locator: Locator, prefix: string, latin: string) {
  await locator.click();
  await locator.evaluate(
    (el, { prefixText, latinText }) => {
      const full = `${prefixText}${latinText}`;
      const setText = (val: string) => {
        if (el instanceof HTMLTextAreaElement) {
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
          setter?.call(el, val);
        } else if (el instanceof HTMLInputElement) {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          setter?.call(el, val);
        } else {
          el.textContent = val;
          const range = document.createRange();
          const sel = document.getSelection();
          range.selectNodeContents(el);
          range.collapse(false);
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
      };

      setText(prefixText);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', isComposing: false, data: prefixText }));
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      el.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: latinText }));
      setText(full);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', isComposing: true, data: latinText }));
    },
    { prefixText: prefix, latinText: latin },
  );
}

async function finishMacWebKitEnterCommit(locator: Locator, latin: string, keyCode: number) {
  await locator.evaluate(
    (el, { latinText, kc }) => {
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: latinText }));
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromComposition', isComposing: false, data: latinText }));
      el.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          keyCode: kc,
          which: kc,
          isComposing: false,
          bubbles: true,
          cancelable: true,
        }),
      );
    },
    { latinText: latin, kc: keyCode },
  );
}

async function finishChromeEnterCommit(locator: Locator, latin: string) {
  await locator.evaluate((el, latinText) => {
    el.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 229,
        which: 229,
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: latinText }));
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromComposition', isComposing: false, data: latinText }));
  }, latin);
}

async function finishFastSpaceCommit(locator: Locator, latin: string) {
  await locator.evaluate((el, latinText) => {
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: latinText }));
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromComposition', isComposing: false, data: latinText }));
    el.dispatchEvent(
      new KeyboardEvent('keyup', {
        key: ' ',
        code: 'Space',
        keyCode: 32,
        which: 32,
        isComposing: false,
        bubbles: true,
      }),
    );
  }, latin);
}

test('main composer blocks IME Enter across WebKit keyCode 229, WebKit keyCode 13, and Chrome order while preserving fast Space commit', async ({
  page,
}) => {
  const sent = await mockLive(page, { threads: [THREAD], messages: [...HISTORY] });
  await page.goto('/app');
  const input = page.getByTestId('home-c').getByTestId('chief-composer-input');
  await expect(input).toBeVisible();

  await beginComposition(input, '还有 ', 'ni hao');
  await expectDraft(input).toBe('还有 ni hao');
  await finishMacWebKitEnterCommit(input, 'ni hao', 229);
  await page.waitForTimeout(100);
  expect(sent).toEqual([]);
  await expectDraft(input).toBe('还有 ni hao');

  await input.press('Enter');
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toBe('还有 ni hao');
  await expectDraft(input).toBe('');

  await beginComposition(input, '还有 ', 'ni hao');
  await expectDraft(input).toBe('还有 ni hao');
  await finishMacWebKitEnterCommit(input, 'ni hao', 13);
  await page.waitForTimeout(100);
  expect(sent.length).toBe(1);
  await expectDraft(input).toBe('还有 ni hao');

  await input.press('Enter');
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toBe('还有 ni hao');

  await beginComposition(input, '测试 ', 'chrome');
  await expectDraft(input).toBe('测试 chrome');
  await finishChromeEnterCommit(input, 'chrome');
  expect(sent.length).toBe(2);
  await input.press('Enter');
  await expect.poll(() => sent.length).toBe(3);
  expect(sent[2]).toBe('测试 chrome');

  await beginComposition(input, '你好', '');
  await finishFastSpaceCommit(input, '你好');
  await input.press('Enter');
  await expect.poll(() => sent.length).toBe(4);
  expect(sent[3]).toBe('你好');
});

test('task drawer composer blocks WebKit IME Enter (229 and 13) until real Enter', async ({ page }) => {
  const inputs: string[] = [];
  await mockLive(
    page,
    { threads: [THREAD], messages: [], todos: [TASK] },
    (path, route, json) => {
      const method = route.request().method();
      if (path === `/api/oar/sessions/${SESSION}/records`) return json(sessionRecordsBody(SESSION, SESSION_RECORDS, route));
      if (path === `/api/oar/sessions/${SESSION}/input` && method === 'POST') {
        inputs.push((route.request().postDataJSON() as { text: string }).text);
        return json({ ok: true });
      }
      if (path === `/api/oar/sessions/${SESSION}`) {
        return json({
          session: {
            id: SESSION,
            teamId: 't1',
            kind: 'worker',
            status: 'active',
            runtime: 'pi',
            runtimeSessionId: 'rt-1',
            machineId: 'm-ready',
            runEpoch: 1,
            nextGlobalSeq: 5,
            epochCursors: {},
            checkpointEveryRecords: 50,
            disposeAfterIdleMs: null,
            createdAt: 1,
            updatedAt: 1,
            closedAt: null,
          },
        });
      }
      if (path === '/api/teams/t1/model-sources') {
        return json({
          sources: [{ runtime: 'pi', provider: MODEL.provider, providerLabel: 'r3-gw', installed: true, models: [{ id: MODEL.modelId, name: 'Claude Sonnet 5' }] }],
        });
      }
      if (path === '/api/teams/t1/top-models') return json({ models: [{ ...MODEL, thinkingLevel: null }], updatedAt: 1 });
      if (path === '/api/teams/t1/providers') return json({ presets: [], providers: [teamProvider(MODEL.provider, 'r3-gw')] });
      if (path === '/api/teams/t1/chief') {
        return json({
          chief: { id: 'chief-u1-t1', userId: 'u1', teamId: 't1', agent: { agentId: AGENT.id }, lastTurnAt: null, createdAt: 0, tz: null },
          agentActor: AGENT,
          context: null,
          watches: [],
          wakes: [],
        });
      }
      return undefined;
    },
  );

  await page.goto(`/app?pane=tasks&task=${TASK.id}`);
  const input = page.getByTestId('task-stream-panel').getByTestId('chief-composer-input');
  await expect(input).toBeVisible();

  await beginComposition(input, '还有 ', 'ni hao');
  await expectDraft(input).toBe('还有 ni hao');
  await finishMacWebKitEnterCommit(input, 'ni hao', 229);
  await page.waitForTimeout(100);
  expect(inputs).toEqual([]);
  await expectDraft(input).toBe('还有 ni hao');

  await input.press('Enter');
  await expect.poll(() => inputs.length).toBe(1);
  expect(inputs[0]).toBe('还有 ni hao');

  await beginComposition(input, '还有 ', 'ni hao');
  await expectDraft(input).toBe('还有 ni hao');
  await finishMacWebKitEnterCommit(input, 'ni hao', 13);
  await page.waitForTimeout(100);
  expect(inputs.length).toBe(1);
  await input.press('Enter');
  await expect.poll(() => inputs.length).toBe(2);
  expect(inputs[1]).toBe('还有 ni hao');
});

test('memory edit composer blocks WebKit IME Enter (229 and 13) until real Enter', async ({ page }) => {
  const editPosts: string[] = [];
  let currentEdit: Record<string, unknown> | null = null;
  await mockLive(
    page,
    { threads: [THREAD], messages: [], projects: [PROJECT] },
    (path, route: Route, json) => {
      if (path === '/api/teams/t1/memories') {
        return json([
          {
            id: 'm-verify',
            agentId: 't1',
            teamId: 't1',
            title: '验证命令',
            content: '推送代码前先跑受影响的测试。',
            projectId: null,
            sourceTodoId: null,
            sourceBuildId: null,
            layer: 'core',
            createdAt: 1,
            updatedAt: 1,
          },
        ]);
      }
      if (path === '/api/teams/t1/memory-edits' && route.request().method() === 'POST') {
        const body = route.request().postDataJSON() as { text: string };
        editPosts.push(body.text);
        currentEdit = {
          id: 'me-1',
          teamId: 't1',
          status: 'done',
          attempt: 1,
          instruction: body.text,
          file: null,
          projectId: null,
          reply: null,
          receipts: [],
          createdAt: 1,
          updatedAt: 1,
        };
        return json(currentEdit, 201);
      }
      if (path === '/api/teams/t1/memory-edits/current') return json(currentEdit);
      return undefined;
    },
  );

  await page.goto('/app');
  await expect(page.getByTestId('drawer-toggle')).toBeVisible();
  if ((await page.locator('aside.side-panel').count()) === 0) {
    await page.getByTestId('drawer-toggle').click();
  }
  await page.locator('aside.side-panel').getByTestId('drawer-tab-memory').click();
  const input = page.getByTestId('memory-edit-input');
  await expect(input).toBeVisible();

  await beginComposition(input, '还有 ', 'ni hao');
  await expect(input).toHaveValue('还有 ni hao');
  await finishMacWebKitEnterCommit(input, 'ni hao', 229);
  await page.waitForTimeout(100);
  expect(editPosts).toEqual([]);
  await expect(input).toHaveValue('还有 ni hao');

  await input.press('Enter');
  await expect.poll(() => editPosts.length).toBe(1);
  expect(editPosts[0]).toBe('还有 ni hao');

  await beginComposition(input, '还有 ', 'ni hao');
  await expect(input).toHaveValue('还有 ni hao');
  await finishMacWebKitEnterCommit(input, 'ni hao', 13);
  await page.waitForTimeout(100);
  expect(editPosts.length).toBe(1);
  await input.press('Enter');
  await expect.poll(() => editPosts.length).toBe(2);
  expect(editPosts[1]).toBe('还有 ni hao');
});

test('selection reply box blocks WebKit IME Enter (229 and 13) until real Enter', async ({ page }) => {
  await mockLive(
    page,
    { threads: [THREAD], messages: [...HISTORY] },
    (path, _route, json) => (path === '/api/todos/todo-1' ? json(TASK) : undefined),
  );
  await page.goto('/app');
  const source = page.locator('[data-reply-source="m6"]');
  await expect(source).toBeVisible();
  const bubble = source.locator('[data-slot="reply-bubble"]').first();
  const target = (await bubble.count()) > 0 ? bubble : source;
  const bounds = await target.boundingBox();
  if (bounds === null) throw new Error('missing selection bounds');
  await page.mouse.move(bounds.x + 4, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width - 4, bounds.y + bounds.height / 2, { steps: 6 });
  await page.mouse.up();

  const quoteBox = page.getByTestId('selection-quote-box');
  await expect(quoteBox).toBeVisible();
  const quoteInput = quoteBox.getByTestId('selection-quote-input');

  await beginComposition(quoteInput, '还有 ', 'ni hao');
  await expect(quoteInput).toHaveValue('还有 ni hao');
  await finishMacWebKitEnterCommit(quoteInput, 'ni hao', 229);
  await page.waitForTimeout(100);
  await expect(quoteBox).toBeVisible();
  await expect(quoteInput).toHaveValue('还有 ni hao');
  await expect(page.getByTestId('composer-quote')).toHaveCount(0);

  await beginComposition(quoteInput, '还有 ', 'ni hao');
  await finishMacWebKitEnterCommit(quoteInput, 'ni hao', 13);
  await page.waitForTimeout(100);
  await expect(quoteBox).toBeVisible();
  await expect(page.getByTestId('composer-quote')).toHaveCount(0);

  await quoteInput.press('Enter');
  await expect(quoteBox).toHaveCount(0);
  await expect(page.getByTestId('composer-quote')).toHaveCount(1);
  await expect(page.getByTestId('composer-quote-reply')).toHaveText('还有 ni hao');
});
