import { expect, type Locator, type Page, test } from '@playwright/test';
import { mockLive, THREAD, type MockState } from './chief-home-mock';

const failure = (id: string, createdAt: number, facts: Record<string, unknown>) => ({
  id,
  role: 'system',
  content: JSON.stringify({ kind: 'chief_turn_error', ...facts }),
  createdAt,
});

const TIMEOUT = {
  message: 'Coordinator turn ended: model_error "Request timed out."',
  providerId: 'prov-wb',
  provider: 'WorkBuddy',
  model: 'DeepSeek V4.1 Flash',
  elapsedMs: 199_000,
};

async function open(
  page: Page,
  messages: unknown[],
  sent: string[] = [],
  rewound: string[] = [],
) {
  await mockLive(page, { threads: [THREAD], messages }, (path, route, json) => {
    if (path === `/api/conversations/${THREAD.id}/messages` && route.request().method() === 'POST') {
      sent.push((route.request().postDataJSON() as { content: string }).content);
      return json({ thread: THREAD }, 201);
    }
    if (path === `/api/teams/t1/chief/threads/${THREAD.id}/rewind`) {
      rewound.push((route.request().postDataJSON() as { messageId: string }).messageId);
      return json({ deletedCount: 1, thread: THREAD });
    }
    return undefined;
  });
  await page.goto('/app');
}

const favorite = (provider: string, modelId: string) => ({
  provider,
  modelId,
  thinkingLevel: null,
  name: modelId,
  wireModelId: modelId,
});

const firstLineMiddle = (text: Locator) =>
  text.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const line = range.getClientRects()[0]!;
    return line.top + line.height / 2;
  });

async function expectRowsEndAtColumnEdge(buttons: Locator[], sentence: Locator) {
  const column = (await sentence.boundingBox())!;
  const rows: { middle: number; right: number }[] = [];
  for (const button of buttons) {
    const box = (await button.boundingBox())!;
    const middle = box.y + box.height / 2;
    const row = rows.find((candidate) => Math.abs(candidate.middle - middle) <= 4);
    if (row === undefined) rows.push({ middle, right: box.x + box.width });
    else row.right = Math.max(row.right, box.x + box.width);
  }
  for (const row of rows) {
    expect(
      Math.abs(row.right - (column.x + column.width)),
      'each row of buttons ends at the right edge of the text column',
    ).toBeLessThanOrEqual(1);
  }
  return rows.length;
}

async function expectButtonsUnderOneLineTitle(page: Page, card: Locator, buttons: Locator[]) {
  const title = card.locator('p').first();
  const sentence = card.locator('p').nth(1);
  await page.evaluate(() => document.fonts.ready);
  const titleBox = (await title.boundingBox())!;
  const sentenceBox = (await sentence.boundingBox())!;
  const frame = (await card.boundingBox())!;
  expect(
    await title.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
    }),
    'the title keeps one line instead of wrapping beside its buttons',
  ).toBe(1);
  for (const button of buttons) {
    const box = (await button.boundingBox())!;
    expect(box.y, 'the buttons drop under the title').toBeGreaterThanOrEqual(
      titleBox.y + titleBox.height,
    );
    expect(box.y + box.height, 'and stay above the sentence').toBeLessThanOrEqual(sentenceBox.y);
    expect(box.x).toBeGreaterThanOrEqual(frame.x);
    expect(box.x + box.width).toBeLessThanOrEqual(frame.x + frame.width);
  }
  await expectRowsEndAtColumnEdge(buttons, sentence);
  expect(
    Math.abs(sentenceBox.x - titleBox.x),
    'the sentence starts under the title',
  ).toBeLessThanOrEqual(1);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'zh'));
});

test('the card carries the latest failure alone; older failures stay expandable in the stream', async ({
  page,
}) => {
  const sent: string[] = [];
  const rewound: string[] = [];
  await open(
    page,
    [
      { id: 'm1', role: 'user', content: '帮我测一下中文输入', createdAt: 10 },
      failure('m2', 11, { message: 'Coordinator turn ended: interrupted "generation, 3 times"' }),
      { id: 'm3', role: 'user', content: '再试一次', createdAt: 12 },
      failure('m4', 13, TIMEOUT),
    ],
    sent,
    rewound,
  );
  const stream = page.getByTestId('chief-stream');
  const markers = page.getByTestId('chief-turn-error');
  await expect(markers).toHaveText(['未完成详情']);
  const olderDetail = markers.getByRole('button', { name: '详情', exact: true });
  await expect(olderDetail).toHaveCount(1);
  await expect(stream).not.toContainText('Request timed out');
  await expect(stream).not.toContainText('被打断');
  await olderDetail.click();
  await expect(page.getByTestId('chief-turn-error-raw')).toContainText('generation, 3 times');
  await expect(page.getByTestId('chief-turn-error-raw')).toContainText('这一轮被打断了');
  await olderDetail.click();
  await expect(page.getByTestId('chief-turn-error-raw')).toHaveCount(0);
  const card = page.getByTestId('chief-turn-error-card');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('模型响应超时');
  await expect(card.getByTestId('chief-turn-error-why')).toContainText(/DeepSeek V4\.1 Flash（WorkBuddy）3 分钟没有响应/);
  await expect(card.getByRole('link', { name: '换 Coordinator 模型' })).toHaveAttribute(
    'href',
    /\/app\/settings\/routing#route-coordinator/,
  );
  await card.getByRole('button', { name: '详情', exact: true }).click();
  await expect(card.getByTestId('chief-turn-error-raw')).toContainText('Request timed out.');
  await card.getByTestId('chief-turn-retry').click();
  await expect.poll(() => rewound).toEqual(['m3']);
  expect(sent).toEqual([]);
});

test('pressing Retry shows its pending state and the new working row before the server answers', async ({
  page,
}) => {
  let answer: (() => void) | undefined;
  const state: MockState = {
    threads: [THREAD],
    messages: [
      { id: 'm1', role: 'user', content: '再试一次', createdAt: 10 },
      failure('m2', 11, { message: 'an unexpected problem' }),
    ],
  };
  await mockLive(page, state, (path, route, json) => {
    if (path === `/api/teams/t1/chief/threads/${THREAD.id}/rewind`) {
      return (async () => {
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
        state.messages = state.messages.slice(0, 1);
        json({ deletedCount: 1, thread: THREAD });
      })();
    }
    return undefined;
  });
  await page.goto('/app');
  const card = page.getByTestId('chief-turn-error-card');
  const retry = card.getByTestId('chief-turn-retry');
  await retry.click();
  await expect(retry).toHaveAttribute('data-pending', 'true');
  await expect(retry).toBeDisabled();
  await expect(page.getByTestId('typing-dots')).toHaveAttribute(
    'aria-label',
    '已重新发送，正在等 Coordinator 开始…',
  );
  await expect.poll(() => answer !== undefined).toBe(true);
  answer?.();
  await expect(card).toHaveCount(0);
});

test('a failed turn is one card whose Details opens the run log at that turn', async ({
  page,
}) => {
  const run = {
    id: 'step9',
    kind: 'coordinator',
    threadId: THREAD.id,
    at: 10,
    status: 'failed',
    firstLine: '你好',
    woke: false,
    source: null,
    toolCount: 0,
    durationMs: 1_000,
  };
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [
        { id: 'm1', role: 'user', content: '你好', createdAt: 10 },
        failure('chief-err-step9', 11, { message: 'an unexpected problem' }),
      ],
    },
    (path, _route, json) => {
      if (path === '/api/teams/t1/runs') return json({ runs: [run], nextCursor: null });
      if (path === '/api/teams/t1/runs/step9')
        return json({
          kind: 'coordinator',
          id: 'step9',
          title: '你好',
          threadId: THREAD.id,
          todoId: null,
          status: 'failed',
          startedAt: 10,
          finishedAt: 11,
          models: [],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          failure: { text: 'an unexpected problem', itemId: 'err-step9' },
          items: [
            { kind: 'user', id: 'user-step9', at: 10, text: '你好' },
            { kind: 'error', id: 'err-step9', at: 11, text: 'an unexpected problem' },
          ],
        });
      return undefined;
    },
  );
  await page.goto('/app');
  const card = page.getByTestId('chief-turn-error-card');
  await expect(card.getByTestId('chief-turn-error-title')).toHaveText('这一轮没有完成');
  await expect(card.getByRole('button', { name: '重试', exact: true })).toBeVisible();
  const details = card.getByRole('link', { name: '详情' });
  await expect(details).toHaveAttribute('href', /trace=1.*run=step9|run=step9.*trace=1/);
  await expect(card.getByTestId('failure-marker-detail')).toHaveCount(0);
  const label = await card.getByTestId('chief-turn-error-title').boundingBox();
  const dismiss = await card.getByTestId('chief-turn-error-card-dismiss').boundingBox();
  expect(Math.abs((label?.y ?? 0) + (label?.height ?? 0) / 2 - ((dismiss?.y ?? 0) + (dismiss?.height ?? 0) / 2))).toBeLessThan(4);
  await details.click();
  await expect(page).toHaveURL(/run=step9/);
  const dialog = page.getByRole('dialog', { name: '运行记录' });
  await expect(dialog.locator('[data-run-row="step9"]')).toBeVisible();
  await expect(dialog.getByTestId('run-trace-inspector')).toContainText('an unexpected problem');
});

test('the card tells the user what to do inside Details when the cause is unrecognized', async ({
  page,
}) => {
  await open(page, [
    { id: 'm1', role: 'user', content: '帮我查一下这个任务的进度', createdAt: 10 },
    failure('m2', 11, { message: 'an unexpected problem' }),
  ]);
  const card = page.getByTestId('chief-turn-error-card');
  await expect(card).toHaveAttribute('data-kind', 'unknown');
  await card.getByRole('button', { name: '详情', exact: true }).click();
  const detail = card.getByTestId('chief-turn-error-raw');
  await expect(detail).toContainText('an unexpected problem');
  await expect(detail).toContainText('请重试');
  await expect(detail).not.toContainText('点击「详情」');
});

test('closing the card leaves an expandable marker', async ({ page }) => {
  await open(page, [
    { id: 'm1', role: 'user', content: '你好', createdAt: 10 },
    failure('m2', 11, TIMEOUT),
  ]);
  const card = page.getByTestId('chief-turn-error-card');
  await expect(card).toBeVisible();
  await expect(page.getByTestId('chief-turn-error')).toHaveCount(0);
  await page.getByTestId('chief-turn-error-card-dismiss').click();
  await expect(card).toHaveCount(0);
  const marker = page.getByTestId('chief-turn-error');
  await expect(marker).toHaveText('未完成详情');
  await marker.getByRole('button', { name: '详情', exact: true }).click();
  await expect(page.getByTestId('chief-turn-error-raw')).toContainText('Request timed out.');
});

test('Escape inside the card hides it like its X', async ({ page }) => {
  await open(page, [
    { id: 'm1', role: 'user', content: '你好', createdAt: 10 },
    failure('m2', 11, TIMEOUT),
  ]);
  const card = page.getByTestId('chief-turn-error-card');
  await card.getByTestId('chief-turn-retry').focus();
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('chief-turn-error')).toHaveText('未完成详情');
});

test('a stored raw API error reply renders as the marker, never as a chat bubble', async ({
  page,
}) => {
  const raw =
    "API Error: 400 Claude Code 2.1.278 does not support this model; version 2.1.280 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.";
  await open(page, [
    { id: 'm1', role: 'user', content: '#5393 现在进展到哪了？', createdAt: 10 },
    { id: 'm2', role: 'assistant', content: raw, createdAt: 11 },
    failure('m3', 12, { message: raw }),
    { id: 'm4', role: 'user', content: '再看一下', createdAt: 13 },
    failure('m5', 14, { message: raw }),
  ]);
  const stream = page.getByTestId('chief-stream');
  await expect(page.getByTestId('chief-turn-error-card')).toHaveAttribute('data-kind', 'runtime-update');
  await expect(page.getByTestId('chief-turn-error')).toHaveText(['未完成详情']);
  await expect(stream).not.toContainText('API Error');
  await expect(stream.getByTestId('chief-reply')).toHaveCount(0);
});

test('a turn that failed shows only its marker: no thinking and no second failure notice', async ({
  page,
}) => {
  const raw =
    "API Error: 400 Claude Code 2.1.278 does not support this model; version 2.1.280 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.";
  await open(page, [
    { id: 'm1', role: 'user', content: '#5393 现在进展到哪了？', createdAt: 10 },
    {
      id: 'm2',
      role: 'assistant',
      content: [{ type: 'thinking', thinking: '先查 #5393 的最近一步和它卡住的原因。' }],
      createdAt: 11,
    },
    failure('m3', 12, { message: raw }),
    { id: 'm4', role: 'user', content: '再试一次', createdAt: 13 },
    {
      id: 'm5',
      role: 'assistant',
      content: [{ type: 'thinking', thinking: '逐条核对它的执行机、模型和最后一次输出。' }],
      createdAt: 14,
    },
    failure('m6', 15, { message: raw }),
  ]);
  const stream = page.getByTestId('chief-stream');
  await expect(page.getByTestId('chief-turn-error-card')).toHaveCount(1);
  await expect(page.getByTestId('chief-turn-error')).toHaveText(['未完成详情']);
  await expect(page.getByRole('button', { name: '展开思考' })).toHaveCount(0);
  await expect(stream).not.toContainText('先查 #5393');
  await expect(stream).not.toContainText('逐条核对');
  await expect(page.getByText('出错了', { exact: true })).toHaveCount(0);
  // The channel glyph in the header reads idle at every width: the failed turn's marker is the only failure notice.
  const glyph = page.getByTestId('channel-glyph').locator('[data-chief-mark]');
  await expect(glyph).toHaveAttribute('data-chief-mark', 'idle');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(glyph).toHaveAttribute('data-chief-mark', 'idle');
});

test('expanding a row in the history keeps it where it was and opens below it', async ({ page }) => {
  const filler = '这一段是之前的回复，用来把对话撑到需要滚动的长度。'.repeat(6);
  const messages: unknown[] = [];
  for (let n = 0; n < 8; n++) {
    messages.push({ id: `u${n}`, role: 'user', content: `第 ${n} 个问题`, createdAt: 10 + n * 2 });
    messages.push({ id: `a${n}`, role: 'assistant', content: filler, createdAt: 11 + n * 2 });
  }
  messages.push({ id: 'u-last', role: 'user', content: '最后看一下凭证面', createdAt: 40 });
  messages.push({
    id: 'appr',
    role: 'assistant',
    content: JSON.stringify({
      kind: 'ask_user_question',
      requestId: 'approval-shell-1',
      status: 'answered',
      questions: [
        {
          header: '运行命令',
          question: JSON.stringify({
            kind: 'shell',
            computer: 'MacBook Pro',
            command: ['echo check-1', ...Array(8).fill('echo check-line')].join('\n'),
            cwd: '/tmp/cairn',
          }),
          options: [
            { label: '批准', description: '只运行这一次' },
            { label: '拒绝', description: '不运行' },
          ],
        },
      ],
      answers: [{ header: '运行命令', choices: ['批准'] }],
    }),
    createdAt: 41,
  });
  messages.push({ id: 'a-last', role: 'assistant', content: '凭证面没有问题。', createdAt: 42 });
  await open(page, messages);
  const body = page.getByTestId('chief-body');
  await expect(page.getByText('凭证面没有问题。')).toBeVisible();
  await expect
    .poll(() => body.evaluate((n) => n.scrollHeight - n.scrollTop - n.clientHeight))
    .toBeLessThan(2);
  const trigger = page.getByTestId('approval-history-toggle');
  const before = await trigger.evaluate((n) => n.getBoundingClientRect().top);
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  await page.waitForTimeout(300);
  const after = await trigger.evaluate((n) => n.getBoundingClientRect());
  expect(Math.abs(after.top - before), 'C23: the clicked header stays put').toBeLessThanOrEqual(1);
  const detail = await page
    .getByTestId('approval-history')
    .locator('[data-slot="approval-card"]')
    .evaluate((n) => n.getBoundingClientRect().top);
  expect(detail).toBeGreaterThanOrEqual(after.bottom - 1);
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  const gap = () => body.evaluate((n) => n.scrollHeight - n.scrollTop - n.clientHeight);
  await expect.poll(gap).toBeLessThan(2);
  await page.evaluate(
    () =>
      new Promise((done) => {
        let left = 6;
        const tick = () => (--left === 0 ? done(null) : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }),
  );
  await page.setViewportSize({ width: 1440, height: 632 });
  await expect.poll(gap, 'collapsing at the bottom follows the bottom again').toBeLessThan(2);
});

test('a failure followed by an owner message has no card', async ({ page }) => {
  await open(page, [
    { id: 'm1', role: 'user', content: '你好', createdAt: 10 },
    failure('m2', 11, TIMEOUT),
    { id: 'm3', role: 'user', content: '算了', createdAt: 12 },
  ]);
  await expect(page.getByTestId('chief-turn-error')).toHaveCount(1);
  await expect(page.getByTestId('chief-turn-error-card')).toHaveCount(0);
});

test('a rejected key names the provider and links to that provider', async ({ page }) => {
  await open(page, [
    { id: 'm1', role: 'user', content: '你好', createdAt: 10 },
    failure('m2', 11, {
      message: 'Coordinator turn ended: model_error "401: {\\"message\\":\\"Invalid API key\\"}"',
      providerId: 'prov-wb',
      provider: 'WorkBuddy',
    }),
  ]);
  const card = page.getByTestId('chief-turn-error-card');
  await expect(card).toContainText('WorkBuddy 不接受这个 API key');
  await expect(card.getByRole('link', { name: '重新填写 API key' })).toHaveAttribute(
    'href',
    /\/app\/settings\/routing\?item=provider:prov-wb/,
  );
  await expect(card.getByTestId('chief-turn-retry')).toBeVisible();
});

test('a missing model offers no retry', async ({ page }) => {
  await open(page, [
    { id: 'm1', role: 'user', content: '你好', createdAt: 10 },
    failure('m2', 11, {
      message:
        '404: {"message":"Model \\"glm-5.3\\" is not supported by any configured account in this group","type":"model_not_found"}',
      model: 'GLM-5.3',
    }),
  ]);
  const card = page.getByTestId('chief-turn-error-card');
  await expect(card).toContainText('GLM-5.3 不可用');
  await expect(card.getByTestId('chief-turn-retry')).toHaveCount(0);
});

test.describe('on a Mac', () => {
  test.use({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  });

  test('an unreachable model also names the macOS Local Network setting', async ({ page }) => {
    await open(page, [
      { id: 'm1', role: 'user', content: '你好', createdAt: 10 },
      failure('m2', 11, {
        message: 'Coordinator turn ended: model_error "connect EHOSTUNREACH 192.0.2.10:8080"',
      }),
    ]);
    const card = page.getByTestId('chief-turn-error-card');
    await expect(card.getByTestId('chief-turn-error-why')).toContainText(/系统设置 → 隐私与安全性 → 本地网络/);
    await expect(card.getByTestId('chief-turn-retry')).toBeVisible();
  });
});

test('a turn waiting for a computer or an offline Runner shows the card and leaves no line once it runs', async ({
  page,
}) => {
  const waiting = (kind: string, name: string | null) => ({
    ...THREAD,
    activeRun: { phase: 'chief' },
    turnQueue: {
      position: 1,
      waitingFor:
        name === null ? null : { machineId: 'mx', name, running: 0, capacity: 1 },
      blocked: { kind, missing: [] },
    },
  });
  const state = {
    threads: [waiting('machine-offline', 'studio-mbp')] as unknown[],
    messages: [{ id: 'm1', role: 'user', content: '你好', createdAt: 10 }],
  };
  await mockLive(page, state as Parameters<typeof mockLive>[1]);
  await page.goto('/app');
  const card = page.getByTestId('chief-queue-wait-card');
  await expect(card).toContainText('执行机 studio-mbp 离线');
  await expect(card.getByRole('link', { name: '查看执行机' })).toHaveAttribute(
    'href',
    /\/app\/settings\/machines/,
  );
  state.threads = [waiting('no-computer', null)];
  await page.reload();
  await expect(card).toContainText('Coordinator 的电脑尚未就绪');
  await expect(card.getByRole('link', { name: '打开电脑' })).toHaveAttribute('href', /pane=machines/);
  await page.getByTestId('chief-queue-wait-card-dismiss').click();
  await expect(card).toHaveCount(0);
  state.threads = [THREAD];
  await page.reload();
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('chief-turn-error')).toHaveCount(0);
});

test('a turn on an online Runner whose Claude Code has no login says so and links to adding one, never offline', async ({
  page,
}) => {
  await mockLive(page, {
    threads: [
      {
        ...THREAD,
        activeRun: { phase: 'chief' },
        turnQueue: {
          position: 1,
          waitingFor: { machineId: 'mx', name: 'studio-mbp', running: 0, capacity: 1 },
          blocked: { kind: 'claude-logged-out', missing: [] },
        },
      },
    ],
    messages: [{ id: 'm1', role: 'user', content: '你好', createdAt: 10 }],
  } as Parameters<typeof mockLive>[1]);
  await page.goto('/app');
  await expect(page.getByText('团队暂无可用的 Claude 订阅', { exact: false })).toBeVisible();
  await expect(page.getByRole('link', { name: '添加 Claude 订阅' })).toHaveAttribute(
    'href',
    /\/app\/settings\/routing/,
  );
  await expect(page.getByTestId('chief-queue-wait-card')).toHaveCount(0);
  await expect(page.getByText('离线')).toHaveCount(0);
  await expect(page.getByText('等待执行机上线')).toHaveCount(0);
});

test('an outdated built-in Claude Code says so in English, offers only Update Cairn, and updates in place', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem('cairn.locale', 'en');
    const calls: string[] = [];
    let status = 'idle';
    Object.assign(window, {
      updateCalls: calls,
      cairnDesktop: {
        update: {
          state: async () => ({ status, version: '0.1.600' }),
          check: async () => {
            calls.push('check');
            status = 'available';
          },
          install: async () => {
            calls.push('install');
          },
          subscribe: () => () => {},
        },
      },
    });
  });
  const raw =
    'API Error: 400 Claude Code 2.1.278 does not support this model; version 2.1.280 or newer is required';
  await open(page, [
    { id: 'm1', role: 'user', content: 'hello', createdAt: 10 },
    { id: 'm2', role: 'assistant', content: 'Done.', createdAt: 11 },
    { id: 'm3', role: 'user', content: 'again', createdAt: 12 },
    failure('m4', 13, { message: raw }),
  ]);
  const card = page.getByTestId('chief-turn-error-card');
  await expect(card).toHaveAttribute('data-kind', 'runtime-update');
  await expect(card).toContainText(
    "Cairn's built-in Claude Code 2.1.278 is too old: this model needs 2.1.280 or newer",
  );
  await expect(card.getByTestId('chief-turn-error-why')).toContainText(/Update Cairn, then try again\./);
  await expect(page.getByTestId('chief-stream')).not.toContainText('API Error');
  await expect(card.getByTestId('chief-turn-retry')).toHaveCount(0);
  await card.getByTestId('chief-turn-update').click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { updateCalls: string[] }).updateCalls))
    .toEqual(['check', 'install']);
});

for (const width of [1440, 390]) {
  test(`the docked failure card reads left to right, never cuts its reason and keeps its actions inside it at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await open(page, [
      { id: 'm1', role: 'user', content: '你好', createdAt: 10 },
      failure('m2', 11, TIMEOUT),
    ]);
    const card = page.getByTestId('chief-turn-error-card');
    await expect(card).toBeVisible();
    await expect(card).toHaveAttribute('data-variant', 'card');
    const label = card.getByTestId('chief-turn-error-why');
    expect(
      await label.evaluate((el) => getComputedStyle(el).textAlign),
      'the card reads left to right',
    ).toBe('left');
    const controls = [
      card.getByTestId('chief-turn-retry'),
      card.getByRole('link', { name: '换 Coordinator 模型' }),
    ];
    const boxes = await Promise.all(controls.map(async (c) => (await c.boundingBox())!));
    const frame = (await card.boundingBox())!;
    const whyBox = (await label.boundingBox())!;
    const titleBox = (await card.getByTestId('chief-turn-error-title').boundingBox())!;
    const titleMiddle = titleBox.y + titleBox.height / 2;
    expect(
      Math.abs(whyBox.x - titleBox.x),
      'the reason starts under the title',
    ).toBeLessThanOrEqual(1);
    expect(
      await expectRowsEndAtColumnEdge([...controls, card.getByTestId('failure-marker-detail')], label),
      'the actions and Details share one row',
    ).toBe(1);
    if (width === 1440) {
      for (const box of boxes) {
        expect(
          Math.abs(box.y + box.height / 2 - titleMiddle),
          'at desktop width each action shares the title row',
        ).toBeLessThanOrEqual(1);
        expect(box.x, 'the actions sit right of the title').toBeGreaterThanOrEqual(
          titleBox.x + titleBox.width,
        );
      }
      expect(
        whyBox.width,
        'the reason spans the full text column under the title row',
      ).toBeGreaterThanOrEqual(titleBox.width);
    } else {
      for (const box of boxes) {
        expect(box.y, 'at phone width the actions drop under the title').toBeGreaterThanOrEqual(
          titleBox.y + titleBox.height,
        );
        expect(box.y + box.height, 'and stay above the reason').toBeLessThanOrEqual(whyBox.y);
      }
    }
    const glyphs = {
      'the tone icon': card.locator('svg').first(),
      'the dismiss X': card.getByTestId('chief-turn-error-card-dismiss'),
    };
    for (const [name, glyph] of Object.entries(glyphs)) {
      const box = (await glyph.boundingBox())!;
      expect(
        Math.abs(box.y + box.height / 2 - titleMiddle),
        `${name} centres on the title line`,
      ).toBeLessThanOrEqual(1);
    }
    for (const box of boxes) {
      expect(box.x).toBeGreaterThanOrEqual(frame.x);
      expect(box.x + box.width).toBeLessThanOrEqual(frame.x + frame.width);
    }
    expect(
      await label.evaluate((el) => el.scrollWidth <= el.clientWidth),
      'the reason is never cut',
    ).toBe(true);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await card.getByRole('button', { name: '详情', exact: true }).click();
    const raw = card.getByTestId('chief-turn-error-raw');
    await expect(raw).toBeVisible();
    await expect
      .poll(async () => (await raw.boundingBox())!.width, {
        message: 'raw error spans the card text column',
      })
      .toBeGreaterThanOrEqual((await label.boundingBox())!.width * 0.95);
  });
}

test('buttons too wide for one row wrap onto right-aligned rows under the title at 390px in English', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
  await page.setViewportSize({ width: 390, height: 800 });
  await open(page, [
    { id: 'm1', role: 'user', content: 'hello', createdAt: 10 },
    failure('m2', 11, TIMEOUT),
  ]);
  const card = page.getByTestId('chief-turn-error-card');
  await expect(card).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const buttons = [
    card.getByTestId('chief-turn-retry'),
    card.getByRole('link'),
    card.getByTestId('failure-marker-detail'),
  ];
  const titleBox = (await card.getByTestId('chief-turn-error-title').boundingBox())!;
  const why = card.getByTestId('chief-turn-error-why');
  for (const button of buttons) {
    const box = (await button.boundingBox())!;
    expect(box.y, 'the buttons sit under the title').toBeGreaterThanOrEqual(
      titleBox.y + titleBox.height,
    );
    expect(box.y + box.height, 'and above the reason').toBeLessThanOrEqual(
      (await why.boundingBox())!.y,
    );
  }
  expect(
    await expectRowsEndAtColumnEdge(buttons, why),
    'the buttons need more than one row here',
  ).toBeGreaterThan(1);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);
});

test('the outage notice keeps its title on one line and drops three model buttons under it at 1440px', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await mockLive(
    page,
    {
      threads: [{ ...THREAD, activeRun: { phase: 'chief' } }],
      messages: [{ id: 'm1', role: 'user', content: '你好', createdAt: 10 }],
    } as MockState,
    (path, _route, json) => {
      if (path === `/api/teams/t1/chief/threads/${THREAD.id}/model-choices`)
        return json({
          models: [
            favorite('prov-cog', 'SWE-2.1'),
            favorite('prov-anth', 'claude-opus-5-5'),
            favorite('prov-ocg', 'GLM-5 Turbo'),
          ],
        });
      if (path === '/api/teams/t1/chief')
        return json({
          chief: {
            id: 'chief-u1-t1',
            userId: 'u1',
            teamId: 't1',
            agent: { agentId: 'agent-1' },
            lastTurnAt: null,
            createdAt: 0,
            tz: null,
          },
          agentActor: { id: 'agent-1', kind: 'agent', displayName: 'Coordinator' },
          context: null,
          watches: [],
          wakes: [],
          outage: {
            reason: 'quota',
            model: 'relay-a/claude-opus',
            retryAt: new Date(2026, 10, 1, 9, 0).getTime(),
          },
        });
      return undefined;
    },
  );
  await page.goto('/app');
  const card = page.getByTestId('chief-outage');
  await expect(card).toContainText('Coordinator 暂时不可用');
  const choices = card.getByTestId('model-choice');
  await expect(choices).toHaveCount(3);
  await expectButtonsUnderOneLineTitle(page, card, await choices.all());
});

test('the queue-wait notice keeps its title on one line and drops its button under it at 390px', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await mockLive(page, {
    threads: [
      {
        ...THREAD,
        activeRun: { phase: 'chief' },
        turnQueue: { position: 1, waitingFor: null, blocked: { kind: 'no-computer', missing: [] } },
      },
    ],
    messages: [{ id: 'm1', role: 'user', content: '你好', createdAt: 10 }],
  } as Parameters<typeof mockLive>[1]);
  await page.goto('/app');
  const card = page.getByTestId('chief-queue-wait-card');
  await expect(card).toContainText('Coordinator 的电脑尚未就绪');
  await expectButtonsUnderOneLineTitle(page, card, [card.getByRole('link', { name: '打开电脑' })]);
});

for (const width of [1024, 390]) {
  test.describe(`on a ${width}px touch screen`, () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width, height: 800 } });

    test('the failure card keeps 44px controls inside it, the icon on the title line and the X clear of the buttons', async ({
      page,
    }) => {
      await open(page, [
        { id: 'm1', role: 'user', content: '你好', createdAt: 10 },
        failure('m2', 11, TIMEOUT),
      ]);
      const card = page.getByTestId('chief-turn-error-card');
      await expect(card).toBeVisible();
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
      await page.evaluate(() => document.fonts.ready);
      const frame = (await card.boundingBox())!;
      const dismiss = (await card.getByTestId('chief-turn-error-card-dismiss').boundingBox())!;
      const buttons = [
        card.getByTestId('chief-turn-retry'),
        card.getByRole('link', { name: '换 Coordinator 模型' }),
        card.getByTestId('failure-marker-detail'),
      ];
      for (const box of [
        dismiss,
        ...(await Promise.all(buttons.map(async (button) => (await button.boundingBox())!))),
      ]) {
        expect(box.height, 'every control is a 44px touch target').toBeGreaterThanOrEqual(44);
        expect(box.x).toBeGreaterThanOrEqual(frame.x);
        expect(box.x + box.width).toBeLessThanOrEqual(frame.x + frame.width);
        expect(box.y).toBeGreaterThanOrEqual(frame.y);
        expect(box.y + box.height).toBeLessThanOrEqual(frame.y + frame.height);
        if (box !== dismiss)
          expect(box.x + box.width, 'the X never covers a button').toBeLessThanOrEqual(dismiss.x);
      }
      const icon = (await card.locator('svg').first().boundingBox())!;
      expect(
        Math.abs(
          icon.y + icon.height / 2 - (await firstLineMiddle(card.getByTestId('chief-turn-error-title'))),
        ),
        "the tone icon centres on the title's first line",
      ).toBeLessThanOrEqual(1);
      await expectRowsEndAtColumnEdge(buttons, card.getByTestId('chief-turn-error-why'));
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    });
  });
}

test('a busy provider card says one short sentence and offers retry and swap, never model buttons', async ({
  page,
}) => {
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [
        { id: 'm1', role: 'user', content: '帮我把待办列表按优先级重新排一下', createdAt: 10 },
        failure('m2', 11, {
          message: 'Coordinator turn ended: model_error "529 overloaded: the service is busy"',
          providerId: 'prov-ocg',
          provider: 'OpenCode Go',
          model: 'GLM-5 Turbo',
        }),
      ],
    },
    (path, _route, json) =>
      path === `/api/teams/t1/chief/threads/${THREAD.id}/model-choices`
        ? json({ models: [favorite('prov-cog', 'SWE-2.1'), favorite('prov-anth', 'claude-opus-5-5')] })
        : undefined,
  );
  await page.goto('/app');
  const card = page.getByTestId('chief-turn-error-card');
  await expect(card).toHaveAttribute('data-kind', 'busy');
  await expect(card.getByTestId('chief-turn-error-title')).toHaveText('OpenCode Go 当前繁忙');
  await expect(card.getByTestId('chief-turn-retry')).toHaveText('重试');
  await expect(card.getByRole('link', { name: '换 Coordinator 模型' })).toHaveAttribute(
    'href',
    /\/app\/settings\/routing#route-coordinator/,
  );
  await card.getByRole('button', { name: '详情', exact: true }).click();
  await expect(card.getByTestId('chief-turn-error-raw')).toContainText('529 overloaded');
  await expect(card.getByTestId('model-choice')).toHaveCount(0);
  await expect(card.getByTestId('chief-turn-error-why')).toHaveText(
    '这与你的设置无关。稍后重试，或为 Coordinator 更换模型。',
  );
});

test('an MCP server startup failure renders the dedicated mcp-startup card in zh and en and retries cleanly', async ({
  page,
}) => {
  const sent: string[] = [];
  const rewound: string[] = [];
  const raw =
    'ACP initialize failed (protocolVersion client=1, agent=1): Internal error: MCP server startup failed.';
  await open(
    page,
    [
      { id: 'm1', role: 'user', content: '帮我看一下今天待办', createdAt: 10 },
      failure('m2', 11, { message: raw, provider: 'Antigravity', model: 'Gemini 4 Carbon' }),
    ],
    sent,
    rewound,
  );
  const card = page.getByTestId('chief-turn-error-card');
  await expect(card).toHaveAttribute('data-kind', 'mcp-startup');
  await expect(card).toContainText('MCP 工具没有加载');
  await expect(card).not.toContainText('这一轮没有完成');
  await expect(card.getByTestId('chief-turn-error-why')).toContainText(/检查 MCP 服务和连接器后重试/);
  await card.getByRole('button', { name: '详情', exact: true }).click();
  await expect(card.getByTestId('chief-turn-error-raw')).toContainText(
    'MCP server startup failed.',
  );
  await card.getByTestId('chief-turn-retry').click();
  await expect.poll(() => rewound).toEqual(['m1']);
  expect(sent).toEqual([]);

  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
  await page.reload();
  await expect(card).toHaveAttribute('data-kind', 'mcp-startup');
  await expect(card).toContainText('The MCP tools did not load');
  await expect(card.getByTestId('chief-turn-error-why')).toContainText(/An MCP server in this runtime did not start/);
});
