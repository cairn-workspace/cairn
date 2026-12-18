import { AGENT_ASK_CLOSED_BY_MESSAGE_REASON, OAR_TASK_ENDED_REASON } from '@cairn/shared';
import { expect, type Page, type Route, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock';
import { expectDraft } from './plain-field';

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

function question(requestId: string, header: string, text: string, options: unknown[]) {
  return {
    id: `row-${requestId}`,
    role: 'assistant',
    createdAt: requestId === 'ask-0000000a' ? 20 : 21,
    content: JSON.stringify({
      kind: 'ask_user_question',
      requestId,
      status: 'pending',
      questions: [{ header, question: text, options }],
      answers: null,
      provenance: 'watch:todo-1',
    }),
  };
}

const TWO = {
  threads: [THREAD],
  messages: [
    { id: 'request', role: 'user', content: 'Ship the relay fix', createdAt: 10 },
    question('ask-0000000a', 'Model · #74', 'relay-186 cannot run glm-5.3-flash. Which model?', [
      { label: 'wokey · deepseek-v4.1-flash', description: 'Metered' },
      { label: 'Claude subscription', description: 'Verified', recommended: true },
    ]),
    question('ask-0000000b', 'Merge · #2271', 'This touches a protected path. Who merges it?', [
      { label: 'Hold it' },
      { label: 'Send it to ian', recommended: true },
    ]),
  ],
  todos: [],
};

function answerRoute(state: typeof TWO, answered: { path: string; body: unknown }[]) {
  return (
    path: string,
    route: { request: () => { method: () => string; postDataJSON: () => unknown } },
    json: (body: unknown, status?: number) => unknown,
  ) => {
    const match = /\/chief\/threads\/([^/]+)\/questions\/([^/]+)\/answer$/.exec(path);
    if (match === null || route.request().method() !== 'POST') return undefined;
    const requestId = match[2] ?? '';
    const body = route.request().postDataJSON() as { answers: unknown[] };
    answered.push({ path, body });
    state.messages = state.messages.map((row) =>
      row.id === `row-${requestId}`
        ? {
            ...row,
            content: JSON.stringify({
              ...JSON.parse(row.content as string),
              status: 'answered',
              answers: body.answers,
            }),
          }
        : row,
    );
    return json(JSON.parse(state.messages.find((row) => row.id === `row-${requestId}`)!.content as string));
  };
}

const ONE = { ...TWO, messages: TWO.messages.slice(0, 2) };

const A = 'Model · #74';
const B = 'Merge · #2271';
const cardOf = (page: Page, requestId: string) =>
  page.getByTestId('chief-stream').locator(`[data-testid="chief-question"][data-request-id="${requestId}"]`);
const cardA = (page: Page) => cardOf(page, 'ask-0000000a');
const cardB = (page: Page) => cardOf(page, 'ask-0000000b');

async function focusQuestion(page: Page, header: string) {
  const panel = page.getByRole('complementary', { name: '任务' });
  if (!(await panel.isVisible())) await page.getByTestId('drawer-toggle').click();
  await panel.locator('[data-section="needs_input"] [data-slot="task-row"]').filter({ hasText: header }).click();
}
const NONE = { ...TWO, messages: TWO.messages.slice(0, 1) };

const receipts = (page: Page) =>
  page
    .getByTestId('chief-stream')
    .getByTestId('chief-question-receipt')
    .evaluateAll((nodes) =>
      nodes.map((node) =>
        [...node.querySelectorAll('[data-testid^="chief-question-receipt-"]')].map((part) => part.textContent ?? ''),
      ),
    );

function releaseHeld(held: Route[], name: string) {
  return async () => {
    let n = 0;
    for (const route of held.splice(0)) {
      n += 1;
      if (route.request().url().endsWith('/grant'))
        await route.fulfill({
          json: { uploadUrl: '/api/uploads', grant: `grant-${n}`, key: `t1/${name}-${n}.log`, attachmentId: `${name}-${n}` },
        });
      else await route.fulfill({ json: { id: 'x', key: 'x', sizeBytes: 4 } });
    }
  };
}

test('C11: a pending question is a card in the conversation where it was asked: the question in the reply serif, numbered rows with their descriptions, the first tagged 推荐 and none picked, its own text row and 跳过; the composer stays the chat composer', async ({
  page,
}) => {
  const posts: string[] = [];
  await mockLive(page, structuredClone(ONE), (path, route) => {
    if (route.request().method() === 'POST') posts.push(path);
    return undefined;
  });
  await page.goto('/app');
  const question = cardA(page);
  await expect(question).toBeVisible();
  await expect(page.getByTestId('chief-composer-block').getByTestId('chief-question')).toHaveCount(0);
  const text = question.getByTestId('chief-question-text');
  await expect(text).toHaveText('relay-186 cannot run glm-5.3-flash. Which model?');
  await expect(text).toHaveAttribute('title', 'Model · #74');
  await expect(text).not.toHaveCSS('font-family', /Songti|Source Serif|sourceSerif/i);
  await expect(text).toHaveCSS('font-family', /^-apple-system, (?:BlinkMacSystemFont|"system-ui"), system-ui/);
  await expect(text).toHaveCSS('font-size', '16px');
  await expect(question.getByTestId('chief-question-prev')).toHaveCount(0);
  await expect(question.getByTestId('chief-question-pager')).toHaveCount(0);
  const card = (await question.boundingBox())!;
  const asked = (await page.getByTestId('chief-stream').getByText('Ship the relay fix').boundingBox())!;
  const composer = (await page.getByTestId('home-c').locator('.chief-composer').boundingBox())!;
  expect(card.y).toBeGreaterThan(asked.y + asked.height);
  expect(card.y + card.height).toBeLessThanOrEqual(composer.y);
  await expect(question).toHaveCSS('border-top-left-radius', '12px');
  const first = question.getByTestId('chief-question-option-0-0');
  const second = question.getByTestId('chief-question-option-0-1');
  await expect(first).toHaveText('1Claude subscription推荐Verified');
  await expect(second).toHaveText('2wokey · deepseek-v4.1-flashMetered');
  await expect(question.getByTestId('chief-question-recommended')).toHaveCount(1);
  await expect(first).toHaveAttribute('aria-pressed', 'false');
  await expect(second).toHaveAttribute('aria-pressed', 'false');
  expect(Math.round((await first.boundingBox())!.height)).toBeGreaterThanOrEqual(40);
  await expect(question.getByTestId('chief-question-other-0')).toHaveAttribute(
    'placeholder',
    '输入你自己的回答…',
  );
  await expect(question.getByTestId('chief-question-skip')).toHaveText('跳过');
  await expect(question.getByRole('button', { name: '收起' })).toHaveCount(0);
  await expect(page.getByTestId('chief-composer-input')).not.toHaveAttribute(
    'aria-placeholder',
    'relay-186 cannot run glm-5.3-flash. Which model?',
  );
  await expect.poll(() => posts.some((path) => path.includes('/questions/'))).toBe(false);
});

const FREE_ROW = {
  ...question('ask-0000000f', 'Branch · #5', 'What should the branch be called?', []),
  createdAt: 15,
};

const FREE = {
  threads: [THREAD],
  messages: [
    { id: 'request', role: 'user', content: 'Ship the relay fix', createdAt: 10 },
    FREE_ROW,
    ...TWO.messages.slice(1),
  ],
  todos: [],
};

test('a question with no options is a Coordinator message among the choice cards, and the next composer message is an ordinary send that leaves the cards waiting', async ({
  page,
}) => {
  const answered: { path: string; body: unknown }[] = [];
  const state = structuredClone(FREE);
  const sent = await mockLive(page, state, answerRoute(state, answered));
  await page.goto('/app');
  const stream = page.getByTestId('chief-stream');
  const asked = stream.getByTestId('chief-reply').filter({ hasText: 'What should the branch be called?' });
  await expect(asked).toBeVisible();
  await expect(cardOf(page, 'ask-0000000f')).toHaveCount(0);
  await expect(stream.getByTestId('chief-question')).toHaveCount(2);
  const askedBox = (await asked.boundingBox())!;
  const aBox = (await cardA(page).boundingBox())!;
  expect(askedBox.y + askedBox.height).toBeLessThanOrEqual(aBox.y);
  const composer = page.getByTestId('chief-composer-input');
  await composer.fill('relay-fix');
  await composer.press('Enter');
  await expect.poll(() => sent).toContain('relay-fix');
  await expect(stream.getByTestId('chief-bubble').filter({ hasText: 'relay-fix' })).toBeVisible();
  await expectDraft(composer).toBe('');
  await expect(stream.getByTestId('chief-question')).toHaveCount(2);
  expect(answered).toEqual([]);
});

for (const status of ['answered', 'cancelled'] as const) {
  test(`a question with no options stays a Coordinator message once ${status}, with no receipt`, async ({
    page,
  }) => {
    const row = {
      ...FREE_ROW,
      content: JSON.stringify({
        ...JSON.parse(FREE_ROW.content),
        status,
        answers: status === 'answered' ? [{ header: 'Branch · #5', text: 'relay-fix' }] : null,
      }),
    };
    await mockLive(page, {
      threads: [THREAD],
      messages: [{ id: 'request', role: 'user', content: 'Ship the relay fix', createdAt: 10 }, row],
      todos: [],
    });
    await page.goto('/app');
    const stream = page.getByTestId('chief-stream');
    await expect(
      stream.getByTestId('chief-reply').filter({ hasText: 'What should the branch be called?' }),
    ).toBeVisible();
    await expect(stream.getByTestId('chief-question')).toHaveCount(0);
    await expect(stream.getByTestId('chief-question-receipt')).toHaveCount(0);
  });
}

test('no pending question means no chips and no pill', async ({ page }) => {
  await mockLive(page, structuredClone(NONE));
  await page.goto('/app');
  await expect(page.getByTestId('home-c').getByTestId('chief-composer-input')).toBeVisible();
  await expect(page.getByTestId('chief-question')).toHaveCount(0);
  await expect(page.getByTestId('chief-question-entry')).toHaveCount(0);
  await expect(page).toHaveTitle('Cairn');
});

test('the header carries no question pill on any page', async ({ page }) => {
  await mockLive(page, structuredClone(TWO));
  await page.goto('/app/settings/account');
  await expect(page.getByRole('dialog', { name: '设置' })).toBeVisible();
  await expect(page.getByTestId('chief-question-entry')).toHaveCount(0);
});

test('every pending request is its own card in stream order; a row answers at once and the badge drops, the other card stays, and each answer leaves one receipt', async ({
  page,
}) => {
  const answered: { path: string; body: unknown }[] = [];
  const state = structuredClone(TWO);
  await mockLive(page, state, answerRoute(state, answered));
  await page.goto('/app');
  const question = page.getByTestId('chief-question');
  await expect(question).toHaveCount(2);
  await expect(cardA(page).getByTestId('chief-question-text')).toContainText('Which model?');
  await expect(cardB(page).getByTestId('chief-question-text')).toContainText('Who merges it?');
  const [aBox, bBox] = [(await cardA(page).boundingBox())!, (await cardB(page).boundingBox())!];
  expect(aBox.y + aBox.height).toBeLessThanOrEqual(bBox.y);
  await expect(page.getByTestId('chief-question-position')).toHaveCount(0);
  await expect(page.getByTestId('chief-question-pager')).toHaveCount(0);
  await expect(page).toHaveTitle('(2) Cairn');
  await cardA(page).getByTestId('chief-question-option-0-0').click();
  await expect.poll(() => answered.length).toBe(1);
  expect(answered[0]?.path).toContain(`/chief/threads/${THREAD.id}/questions/ask-0000000a/answer`);
  expect(answered[0]?.body).toEqual({ answers: [{ header: 'Model · #74', choices: ['Claude subscription'] }] });
  await expect(cardA(page)).toHaveCount(0);
  await expect(question).toHaveCount(1);
  await expect(cardB(page).getByTestId('chief-question-text')).toContainText('Who merges it?');
  await expect(page).toHaveTitle('(1) Cairn');
  await cardB(page).getByTestId('chief-question-option-0-0').click();
  await expect.poll(() => answered.length).toBe(2);
  await expect(question).toHaveCount(0);
  await expect.poll(() => receipts(page)).toEqual([
    ['Model · #74', 'Claude subscription'],
    ['Merge · #2271', 'Send it to ian'],
  ]);
  await expect(page.getByTestId('chief-question-receipt').last()).toBeInViewport();
  await expect(page).toHaveTitle('Cairn');
});

test('a failed answer keeps the card and says so', async ({ page }) => {
  await mockLive(page, structuredClone(ONE), (path, route, json) => {
    if (!path.endsWith('/answer') || route.request().method() !== 'POST') return undefined;
    return json({ error: 'boom' }, 500);
  });
  await page.goto('/app');
  await page.getByTestId('chief-question-option-0-1').click();
  await expect(page.getByTestId('chief-question-error')).toBeVisible();
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: '提交回答失败' })).toBeVisible();
  await expect(page.getByTestId('chief-question-option-0-1')).toBeEnabled();
  await expect(page.getByTestId('chief-question-option-0-1')).toHaveAttribute('aria-pressed', 'true');
});

test('the card text row answers with what is typed', async ({ page }) => {
  const answered: { path: string; body: unknown }[] = [];
  const state = structuredClone(ONE);
  await mockLive(page, state, answerRoute(state, answered));
  await page.goto('/app');
  const other = cardA(page).getByTestId('chief-question-other-0');
  await other.fill('Use the metered key this once');
  await other.press('Enter');
  await expect
    .poll(() => answered.map((row) => row.body))
    .toEqual([{ answers: [{ header: 'Model · #74', choices: ['Use the metered key this once'] }] }]);
  await expect(cardA(page)).toHaveCount(0);
});

test('the tab title counts pending questions and the Coordinator row opens the question from another page', async ({
  page,
}) => {
  await mockLive(page, structuredClone(TWO));
  await page.goto('/app/usage');
  await expect(page.getByTestId('usage-empty')).toBeVisible();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page).toHaveTitle('(2) Cairn');
  await page.goto('/app?pane=memory');
  await expect(page).toHaveTitle('(2) Cairn');
  await expect(page.getByRole('complementary', { name: '记忆' })).toBeVisible();
  await page.getByRole('complementary').getByRole('button', { name: /Coordinator/ }).first().click();
  await expect(page).toHaveURL(/\/app(\?|$)/);
  await expect(cardB(page)).toBeInViewport();
  await expect(cardB(page).getByTestId('chief-question-text')).toContainText('Who merges it?');
});

test('each card keeps its own written answer while the tasks panel moves between them, the composer stays untouched, and a failed submit keeps the text', async ({
  page,
}) => {
  let fail = true;
  await mockLive(page, structuredClone(TWO), (path, route, json) => {
    if (!path.endsWith('/answer') || route.request().method() !== 'POST') return undefined;
    if (fail) {
      fail = false;
      return json({ error: 'boom' }, 500);
    }
    return json({});
  });
  await page.goto('/app');
  const composer = page.getByTestId('chief-composer-input');
  const otherA = cardA(page).getByTestId('chief-question-other-0');
  const otherB = cardB(page).getByTestId('chief-question-other-0');
  await otherA.fill('draft for A');
  await otherB.fill('draft for B');
  await focusQuestion(page, A);
  await expect(cardA(page)).toBeInViewport();
  await focusQuestion(page, B);
  await expect(cardB(page)).toBeInViewport();
  await focusQuestion(page, A);
  await expect(otherA).toHaveValue('draft for A');
  await expect(otherB).toHaveValue('draft for B');
  await expectDraft(composer).toBe('');
  await otherA.press('Enter');
  await expect(cardA(page).getByTestId('chief-question-error')).toBeVisible();
  await expect(otherA).toHaveValue('draft for A');
  await expect(otherB).toHaveValue('draft for B');
  await expectDraft(composer).toBe('');
});

test('at 375px each card sits in the conversation where it was asked, inside the window, with the composer whole below', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 667 });
  const history = Array.from({ length: 14 }, (_, n) => ({
    id: `hist-${n}`,
    role: n % 2 === 0 ? 'user' : 'assistant',
    content: `History message ${n}`,
    createdAt: 100 + n,
  }));
  const state = structuredClone(TWO);
  state.messages = [
    ...history,
    ...state.messages.map((row, n) => ({ ...row, createdAt: 200 + n })),
    { id: 'tail', role: 'assistant', content: 'The final message', createdAt: 300 },
  ];
  await mockLive(page, state);
  await page.goto('/app');
  const composer = page.getByTestId('home-c').locator('.chief-composer');
  await expect(page.getByText('The final message')).toBeVisible();
  await expect(composer).toBeInViewport({ ratio: 1 });
  for (const card of [cardA(page), cardB(page)]) {
    await card.scrollIntoViewIfNeeded();
    await expect(card.getByTestId('chief-question-option-0-0')).toBeInViewport({ ratio: 1 });
    const box = (await card.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
  }
  const handles = await Promise.all(
    [page.getByText('History message 13'), cardA(page), cardB(page), page.getByText('The final message')].map(
      (locator) => locator.elementHandle(),
    ),
  );
  const [before, aBox, bBox, lastBox] = await page.evaluate(
    (elements) =>
      elements.map((element) => {
        const rect = element!.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom };
      }),
    handles,
  );
  expect(before.bottom).toBeLessThanOrEqual(aBox.top);
  expect(aBox.bottom).toBeLessThanOrEqual(bBox.top);
  expect(bBox.bottom).toBeLessThanOrEqual(lastBox.top);
  await expect(composer).toBeInViewport({ ratio: 1 });
});

const LONG_OPTIONS = Array.from({ length: 6 }, (_, n) => ({
  label: `Option ${n + 1}: a deliberately long label that keeps wrapping across several lines of the chip row`,
  description: `Description ${n + 1}: the reasoning behind this option is spelled out in a full sentence so the row grows`,
}));

const LONG = {
  threads: [THREAD],
  messages: [
    { id: 'request', role: 'user', content: 'Ship the relay fix', createdAt: 10 },
    question(
      'ask-0000000a',
      'Plan · #3138',
      'Which of these six rollouts should the Coordinator pick, given the long explanation that follows here?',
      LONG_OPTIONS,
    ),
  ],
  todos: [],
};

for (const size of [
  { name: '1440 desktop', width: 1440, height: 900 },
  { name: '375px phone', width: 375, height: 667 },
]) {
  test(`six long options with descriptions: every row and the text row are reachable in the conversation while the composer stays in view (${size.name})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    await mockLive(page, structuredClone(LONG));
    await page.goto('/app?chief=chief-home');
    const coordinator = page.getByTestId('home-c');
    await expect(coordinator).toBeVisible();
    const question = coordinator.getByTestId('chief-question');
    await expect(question).toBeVisible();
    expect((await question.boundingBox())!.height).toBeLessThanOrEqual(Math.min(size.height * 0.6, 560) + 1);
    const input = coordinator.getByTestId('chief-composer-input');
    await expect(input).toBeInViewport({ ratio: 1 });
    for (let n = 0; n < 6; n += 1) {
      const chip = question.getByTestId(`chief-question-option-0-${n}`);
      await chip.scrollIntoViewIfNeeded();
      await expect(chip).toBeInViewport({ ratio: 0.95 });
      const box = (await chip.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(size.width);
    }
    const other = question.getByTestId('chief-question-other-0');
    await other.scrollIntoViewIfNeeded();
    await expect(other).toBeInViewport({ ratio: 1 });
    await expect(input).toBeInViewport({ ratio: 1 });
  });
}

for (const size of [
  { name: '1440 desktop', width: 1440, height: 900 },
  { name: '390px phone', width: 390, height: 844 },
]) {
  test(`the option list stops above the card's bottom edge, and scrolled to the end the last option and the answer row sit whole inside it (${size.name})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    await mockLive(page, structuredClone(LONG));
    await page.goto('/app?chief=chief-home');
    const question = page.getByTestId('home-c').getByTestId('chief-question');
    await expect(question).toBeVisible();
    const list = question.locator('[data-slot="question-list"]');
    const inset = () =>
      question.evaluate((dock) =>
        Math.round(dock.getBoundingClientRect().bottom - dock.querySelector('[data-slot="question-list"]')!.getBoundingClientRect().bottom),
      );
    expect(await inset()).toBeGreaterThanOrEqual(8);
    const listBox = (await list.boundingBox())!;
    await page.mouse.move(listBox.x + listBox.width / 2, listBox.y + listBox.height / 2);
    await page.mouse.wheel(0, 200);
    await expect
      .poll(() => list.evaluate((el) => el.scrollHeight <= el.clientHeight || el.scrollTop > 0))
      .toBe(true);
    await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    const geometry = await question.evaluate((dock) => {
      const list = dock.querySelector('[data-slot="question-list"]')!;
      const rows = [...list.querySelectorAll('[data-dock-row]')].map(
        (row) => (row.closest('[data-dock-row], div') as HTMLElement).getBoundingClientRect(),
      );
      const view = list.getBoundingClientRect();
      const card = dock.getBoundingClientRect();
      const last = rows.at(-1)!;
      const lastOption = rows.at(-2)!;
      return {
        atEnd: Math.ceil(list.scrollTop + list.clientHeight) >= list.scrollHeight,
        lastOptionWhole: lastOption.top >= view.top - 0.5 && lastOption.bottom <= view.bottom + 0.5,
        answerRowWhole: last.top >= view.top - 0.5 && last.bottom <= view.bottom + 0.5,
        bottomPadding: Math.round(card.bottom - last.bottom),
      };
    });
    expect(geometry.atEnd).toBe(true);
    expect(geometry.lastOptionWhole).toBe(true);
    expect(geometry.answerRowWhole).toBe(true);
    expect(geometry.bottomPadding).toBeGreaterThanOrEqual(8);
    expect(await inset()).toBeGreaterThanOrEqual(8);
  });
}

const MIXED = {
  threads: [THREAD],
  messages: [
    { id: 'request', role: 'user', content: 'Ship the relay fix', createdAt: 10 },
    {
      id: 'row-ask-0000000a',
      role: 'assistant',
      createdAt: 20,
      content: JSON.stringify({
        kind: 'ask_user_question',
        requestId: 'ask-0000000a',
        status: 'pending',
        questions: [
          { header: 'Theme', question: 'Which theme?', options: [{ label: 'Light' }, { label: 'Dark' }] },
          { header: 'Sections', question: 'Which sections?', multiSelect: true, options: [{ label: 'Intro' }, { label: 'Details' }] },
        ],
        answers: null,
      }),
    },
    question('ask-0000000b', 'Merge · #2271', 'Who merges it?', [{ label: 'Hold it' }, { label: 'Send it to ian' }]),
  ],
  todos: [],
};

test('each request is its own card; the 1/N pager walks only the steps of its own request; a row on an early step moves on; the tasks panel scrolls to the card it names', async ({
  page,
}) => {
  await mockLive(page, structuredClone(MIXED));
  await page.goto('/app');
  const block = cardA(page);
  const other = cardB(page);
  await expect(page.getByTestId('chief-question')).toHaveCount(2);
  await expect(block.getByTestId('chief-question-text')).toHaveCount(1);
  await expect(block.getByTestId('chief-question-text')).toContainText('Which theme?');
  await expect(other.getByTestId('chief-question-text')).toContainText('Who merges it?');
  await expect(other.getByTestId('chief-question-pager')).toHaveCount(0);
  const pager = block.getByTestId('chief-question-pager');
  await expect(pager).toHaveText('1/2');
  await expect(block.getByTestId('chief-question-prev')).toBeDisabled();
  await block.getByTestId('chief-question-next').click();
  await expect(block.getByTestId('chief-question-text')).toContainText('Which sections?');
  await expect(pager).toHaveText('2/2');
  await expect(block.getByTestId('chief-question-next')).toBeDisabled();
  await expect(other.getByTestId('chief-question-text')).toContainText('Who merges it?');
  await block.getByTestId('chief-question-prev').click();
  await expect(block.getByTestId('chief-question-text')).toContainText('Which theme?');
  await block.getByTestId('chief-question-option-0-0').click();
  await expect(block.getByTestId('chief-question-text')).toContainText('Which sections?');
  await focusQuestion(page, 'Merge · #2271');
  await expect(other).toBeInViewport();
  await focusQuestion(page, 'Theme');
  await expect(block).toBeInViewport();
  await expect(block.getByTestId('chief-question-text')).toContainText('Which sections?');
});

test('a multi-question request sends nothing and starts no turn until its last question is answered; one submit carries every answer, shown as the owner\'s own answer bubbles', async ({
  page,
}) => {
  const posts: { path: string; body: unknown }[] = [];
  const answered: { path: string; body: unknown }[] = [];
  const state = structuredClone(MIXED);
  const answer = answerRoute(state, answered);
  await mockLive(page, state, (path, route, json) => {
    if (
      route.request().method() === 'POST' &&
      !path.startsWith('/api/auth/') &&
      !path.endsWith('/presence')
    )
      posts.push({ path, body: route.request().postDataJSON() });
    return answer(path, route, json);
  });
  await page.goto('/app');
  const stream = page.getByTestId('chief-stream');
  const block = cardA(page);
  await expect(block.getByTestId('chief-question-text')).toContainText('Which theme?');
  const bubblesBefore = await stream.getByTestId('chief-bubble').count();
  expect(bubblesBefore).toBe(1);
  await block.getByTestId('chief-question-option-0-1').click();
  await expect(block.getByTestId('chief-question-text')).toContainText('Which sections?');
  await block.getByTestId('chief-question-option-1-1').click();
  await expect(block.getByTestId('chief-question-option-1-1')).toHaveAttribute('aria-pressed', 'true');
  await expect(block.getByTestId('chief-question-count')).toHaveText('已选 1 个');
  await page.waitForTimeout(500);
  expect(posts.map((post) => post.path)).toEqual([]);
  await expect(stream.getByTestId('chief-bubble')).toHaveCount(bubblesBefore);
  await expect(stream.getByTestId('chief-question-receipt')).toHaveCount(0);
  await block.getByTestId('chief-question-submit').click();
  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]?.path).toContain('/questions/ask-0000000a/answer');
  expect(posts[0]?.body).toEqual({
    answers: [
      { header: 'Theme', choices: ['Dark'] },
      { header: 'Sections', choices: ['Details'] },
    ],
  });
  await expect.poll(() => receipts(page)).toEqual([
    ['Theme', 'Dark', 'Sections', 'Details'],
  ]);
  await expect(stream.getByTestId('chief-bubble')).toHaveCount(bubblesBefore);
  expect(posts).toHaveLength(1);
  const receipt = stream.getByTestId('chief-question-receipt');
  await expect(receipt).toHaveAttribute('data-variant', 'answer');
  const answers = receipt.getByTestId('chief-question-receipt-answer');
  await expect(answers).toHaveCount(2);
  await expect(receipt.locator('[data-slot="message-bubble"]')).toHaveCount(1);
  await expect(receipt.locator('[data-slot="message-bubble"]')).toHaveAttribute('data-side', 'owner');
  await expect(receipt.getByText('已回答 2 个问题')).toBeVisible();
  const look = await receipt.evaluate((el) => {
    const owner = document.querySelector('[data-testid="chief-bubble"][data-side="owner"]')!.getBoundingClientRect();
    const bubble = el.querySelector<HTMLElement>('[data-slot="message-bubble"][data-side="owner"]')!;
    const label = el.querySelector<HTMLElement>('[data-testid="chief-question-receipt-question"]')!;
    const answer = el.querySelector<HTMLElement>('[data-testid="chief-question-receipt-answer"]')!;
    return {
      rightAligned: Math.abs(owner.right - bubble.getBoundingClientRect().right) < 1,
      quieter: getComputedStyle(label).color !== getComputedStyle(answer).color,
      bubbles: el.querySelectorAll('[data-slot="message-bubble"]').length,
    };
  });
  expect(look).toEqual({ rightAligned: true, quieter: true, bubbles: 1 });
  await page.screenshot({ path: test.info().outputPath('answered-request.png') });
});

test('the text row send button appears once something is typed and answers with it, and Ctrl+Enter submits it from a focused row', async ({
  page,
}) => {
  const answered: unknown[] = [];
  const state = structuredClone(ONE);
  await mockLive(page, state, (path, route, json) => {
    if (!path.endsWith('/answer') || route.request().method() !== 'POST') return undefined;
    answered.push(route.request().postDataJSON());
    return json({});
  });
  await page.goto('/app');
  const question = cardA(page);
  const submit = question.getByTestId('chief-question-submit');
  await expect(submit).toHaveCount(0);
  await expect(question.getByTestId('chief-question-skip')).toBeVisible();
  await question.getByTestId('chief-question-other-0').fill('the cheaper one');
  await expect(submit).toHaveAttribute('aria-label', '提交回答');
  await expect(submit).toBeEnabled();
  await expect(question.getByTestId('chief-question-skip')).toHaveCount(0);
  await expect(page.locator('.chief-composer').getByRole('button', { name: '提交回答' })).toHaveCount(0);
  await question.getByTestId('chief-question-option-0-1').press('Control+Enter');
  await expect.poll(() => answered.length).toBe(1);
  expect(answered[0]).toEqual({ answers: [{ header: 'Model · #74', choices: ['the cheaper one'] }] });
});

test('a clicked option answers at once, and an empty text row with nothing picked sends nothing', async ({
  page,
}) => {
  const answered: unknown[] = [];
  await mockLive(page, structuredClone(ONE), (path, route, json) => {
    if (!path.endsWith('/answer') || route.request().method() !== 'POST') return undefined;
    answered.push(route.request().postDataJSON());
    return json({});
  });
  await page.goto('/app');
  await cardA(page).getByTestId('chief-question-other-0').press('Enter');
  await page.waitForTimeout(300);
  expect(answered).toEqual([]);
  await cardA(page).getByTestId('chief-question-option-0-0').click();
  await expect.poll(() => answered).toEqual([
    { answers: [{ header: 'Model · #74', choices: ['Claude subscription'] }] },
  ]);
});

test('a multi-step request: a row moves on, multi-select rows check, the text row adds a custom choice, and submit sends every answer', async ({
  page,
}) => {
  const answered: unknown[] = [];
  const state = structuredClone(MIXED);
  await mockLive(page, state, (path, route, json) => {
    if (!path.endsWith('/answer') || route.request().method() !== 'POST') return undefined;
    answered.push(route.request().postDataJSON());
    return json({});
  });
  await page.goto('/app');
  const card = cardA(page);
  await card.getByTestId('chief-question-option-0-0').click();
  await expect(card.getByTestId('chief-question-text')).toContainText('Which sections?');
  const submit = card.getByTestId('chief-question-submit');
  await expect(submit).toBeDisabled();
  const details = card.getByTestId('chief-question-option-1-1');
  await expect(async () => {
    await details.click();
    await expect(details).toHaveAttribute('aria-pressed', 'true', { timeout: 1000 });
  }).toPass();
  await page.mouse.move(0, 0);
  await expect(submit).toBeEnabled();
  await expect(submit).toHaveAttribute('aria-label', '提交回答');
  expect(answered).toEqual([]);
  await card.getByTestId('chief-question-other-1').fill('a custom section');
  await expect(card.getByTestId('chief-question-count')).toHaveText('已选 2 个');
  await submit.click();
  await expect
    .poll(() => answered)
    .toEqual([
      {
        answers: [
          { header: 'Theme', choices: ['Light'] },
          { header: 'Sections', choices: ['Details', 'a custom section'] },
        ],
      },
    ]);
});

for (const locale of ['zh', 'en'] as const) {
  for (const size of [
    { name: '320px phone', width: 320, height: 640 },
    { name: '375px phone', width: 375, height: 667 },
    { name: '1440 desktop', width: 1440, height: 900 },
  ]) {
    test(`nothing in the question or composer overflows or is clipped (${locale}, ${size.name}, 6 long options)`, async ({
      page,
    }) => {
      await page.addInitScript((value) => localStorage.setItem('cairn-locale', value), locale);
      await page.setViewportSize({ width: size.width, height: size.height });
      await mockLive(page, structuredClone(LONG));
      await page.goto('/app?chief=chief-home');
      const coordinator = page.getByTestId('home-c');
      await expect(coordinator.getByTestId('chief-question')).toBeVisible();
      await expect(coordinator.getByTestId('chief-composer-input')).toBeVisible();
      const defects = await coordinator.evaluate((root) => {
        const found: string[] = [];
        const scopes = [
          root.querySelector('[data-testid="chief-question"]'),
          root.querySelector('.chief-composer'),
        ];
        for (const scope of scopes) {
          if (scope === null) continue;
          const frame = scope.getBoundingClientRect();
          for (const el of scope.querySelectorAll('*')) {
            const name = `${el.tagName.toLowerCase()}[${el.getAttribute('data-testid') ?? el.className.toString().slice(0, 40)}]`;
            const style = getComputedStyle(el);
            if (style.display === 'none') continue;
            if (el.classList.contains('sr-only') || el.closest('.sr-only') !== null) continue;
            const toolbar = el.closest('[data-placement]');
            if (toolbar !== null && getComputedStyle(toolbar).opacity === '0') continue;
            const box = el.getBoundingClientRect();
            if (box.width <= 1 && box.height <= 1) continue;
            if (box.left < frame.left - 0.5 || box.right > frame.right + 0.5)
              found.push(`${name} leaves the frame horizontally`);
            const ellipsis =
              style.textOverflow === 'ellipsis' ||
              (el instanceof HTMLTextAreaElement && el.value === '');
            const clips = style.overflowX !== 'visible' || style.overflowY !== 'visible';
            if (clips && !ellipsis && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0)
              found.push(`${name} scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}`);
          }
        }
        const placeholder = root.querySelector('[data-testid="chief-composer-placeholder"]');
        if (placeholder !== null && getComputedStyle(placeholder).textOverflow !== 'ellipsis')
          found.push('composer placeholder does not ellipsize');
        return found;
      });
      expect(defects).toEqual([]);
      const skip = coordinator.getByTestId('chief-question-skip');
      await skip.scrollIntoViewIfNeeded();
      await expect(skip).toBeInViewport({ ratio: 1 });
      await expect(coordinator.getByTestId('chief-composer-input')).toBeInViewport({ ratio: 1 });
    });
  }
}

for (const theme of ['light', 'dark'] as const) {
  test(`the composer floats in Scheme A liquid glass: resting glass edge at rest, soft-glow focus ring on pointer click, typing, and keyboard focus (${theme})`, async ({
    page,
  }) => {
    await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), theme);
    await mockLive(page, structuredClone(ONE));
    await page.goto('/app');
    await expect(page.getByTestId('chief-composer-input')).toBeVisible();
    const composer = page.getByTestId('home-c').locator('.chief-composer');
    await expect(composer).toBeVisible();
    const read = () =>
      composer.evaluate((el) => {
        const visible = (shadow: string) =>
          shadow
            .split(/,(?![^(]*\))/)
            .map((layer) => layer.trim())
            .filter((layer) => !layer.startsWith('rgba(0, 0, 0, 0)'));
        const probe = document.createElement('div');
        probe.style.boxShadow = 'var(--composer-glass-edge)';
        el.parentElement?.append(probe);
        const wantEdge = visible(getComputedStyle(probe).boxShadow).join(', ');
        probe.style.boxShadow = 'var(--focus-glow-composer)';
        const wantFocusEdge = visible(getComputedStyle(probe).boxShadow).join(', ');
        probe.remove();
        const style = getComputedStyle(el);
        const core = el.querySelector('[data-slot="composer-glass-core"]');
        const coreStyle = core === null ? null : getComputedStyle(core);
        const coreBackdrop =
          coreStyle === null
            ? ''
            : coreStyle.backdropFilter || coreStyle.getPropertyValue('-webkit-backdrop-filter');
        const edge = visible(style.boxShadow);
        return {
          edge: edge.join(', '),
          wantFocusEdge,
          restingEdge: edge.join(', ') === wantEdge,
          glassBackdrop: coreBackdrop.includes('blur('),
          pillRadius: Number.parseFloat(style.borderTopLeftRadius) >= 20,
          height: Math.round(el.getBoundingClientRect().height),
        };
      });
    const resting = await read();
    expect({ ...resting, edge: undefined, wantFocusEdge: undefined }).toEqual({
      edge: undefined,
      wantFocusEdge: undefined,
      restingEdge: true,
      glassBackdrop: true,
      pillRadius: true,
      height: 46,
    });
    const target = composer.locator('[data-compose-target]');
    await target.click();
    await expect(target).toBeFocused();
    await expect.poll(async () => (await read()).edge).toBe(resting.wantFocusEdge);
    await page.keyboard.type('hi');
    await expect.poll(async () => (await read()).edge).toBe(resting.wantFocusEdge);
    await target.evaluate((el) => (el as HTMLElement).blur());
    await expect(target).not.toBeFocused();
    await expect.poll(async () => (await read()).edge).toBe(resting.edge);
    await target.focus();
    await expect(target).toBeFocused();
    await expect.poll(async () => (await read()).edge).toBe(resting.wantFocusEdge);
  });
}

test('Skip takes the card away with a five-second undo; undo keeps the question, waiting skips it and leaves 已跳过', async ({
  page,
}) => {
  const cancelled: string[] = [];
  const state = structuredClone(ONE);
  await mockLive(page, state, (path, route, json) => {
    if (!path.endsWith('/cancel') || route.request().method() !== 'POST') return undefined;
    cancelled.push(path);
    state.messages = state.messages.map((row) =>
      row.id === 'row-ask-0000000a'
        ? { ...row, content: JSON.stringify({ ...JSON.parse(row.content as string), status: 'cancelled' }) }
        : row,
    );
    return json({});
  });
  await page.goto('/app');
  const card = cardA(page);
  await card.getByTestId('chief-question-skip').click();
  await expect(card).toHaveCount(0);
  const toast = page.locator('[data-sonner-toast]').filter({ hasText: '已跳过提问' });
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: '撤销' }).click();
  await expect(card).toBeVisible();
  expect(cancelled).toEqual([]);
  await card.getByTestId('chief-question-skip').click();
  await expect(card).toHaveCount(0);
  await expect.poll(() => cancelled.length, { timeout: 8000 }).toBe(1);
  await expect.poll(() => receipts(page), { timeout: 8000 }).toEqual([
    ['已跳过', 'relay-186 cannot run glm-5.3-flash. Which model?'],
  ]);
});

test('a card closed by an ordinary owner message leaves no card and a 因新消息关闭 receipt', async ({ page }) => {
  const asked = JSON.parse(ONE.messages[1]!.content as string);
  await mockLive(page, {
    ...ONE,
    messages: [
      ONE.messages[0]!,
      {
        ...ONE.messages[1]!,
        content: JSON.stringify({
          ...asked,
          status: 'cancelled',
          cancelReason: AGENT_ASK_CLOSED_BY_MESSAGE_REASON,
        }),
      },
      { id: 'own-reply', role: 'user', content: 'Use whichever is already verified', createdAt: 30 },
    ],
  });
  await page.goto('/app');
  await expect(page.getByText('Use whichever is already verified')).toBeVisible();
  await expect(cardA(page)).toHaveCount(0);
  await expect.poll(() => receipts(page)).toEqual([
    ['因新消息关闭', 'relay-186 cannot run glm-5.3-flash. Which model?'],
  ]);
  const receipt = page.getByTestId('chief-stream').getByTestId('chief-question-receipt');
  await expect(receipt).toHaveAttribute('data-cancel-kind', 'superseded_by_message');
  await expect(receipt.locator('svg.lucide-ban')).toHaveCount(1);
  await expect(receipt.locator('svg.lucide-circle-check')).toHaveCount(0);
});

const VERY_LONG = {
  threads: [THREAD],
  messages: [
    { id: 'request', role: 'user', content: 'Ship the relay fix', createdAt: 10 },
    question(
      'ask-0000000a',
      'A header that keeps going and going '.repeat(8),
      'A prompt that explains far too much before it asks anything at all. '.repeat(30),
      [{ label: 'Yes' }, { label: 'No' }],
    ),
  ],
  todos: [],
};

for (const size of [
  { name: '1440 desktop', url: '/app?chief=chief-home', width: 1440, height: 900 },
  { name: '375px phone', url: '/app?chief=chief-home', width: 375, height: 667 },
]) {
  test(`a very long prompt wraps in the card and keeps the rows and the text row send working (${size.name})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    await mockLive(page, structuredClone(VERY_LONG));
    await page.goto(size.url);
    const coordinator = page.getByTestId('home-c');
    const card = coordinator.getByTestId('chief-question');
    await expect(card).toBeVisible();
    const text = (await coordinator.getByTestId('chief-question-text').boundingBox())!;
    expect(text.x + text.width).toBeLessThanOrEqual(size.width);
    await coordinator.getByTestId('chief-question-option-0-0').scrollIntoViewIfNeeded();
    await coordinator.getByTestId('chief-question-option-0-0').click({ trial: true });
    const other = card.getByTestId('chief-question-other-0');
    await other.scrollIntoViewIfNeeded();
    await other.fill('Maybe');
    const submit = card.getByTestId('chief-question-submit');
    await expect(submit).toBeInViewport({ ratio: 1 });
    await submit.click({ trial: true });
    const submitBox = (await submit.boundingBox())!;
    expect(submitBox.x + submitBox.width).toBeLessThanOrEqual(size.width);
  });
}

test('text typed while the conversation loads stays in the composer when the card shows, and a withdrawn queued message comes back there with the card still usable', async ({
  page,
}) => {
  const state = {
    ...structuredClone(TWO),
    threads: [
      { ...THREAD, activeRun: { phase: 'chief' }, pending: [{ messageId: 'q1', state: 'held' }] },
    ],
  };
  state.messages = [...state.messages, { id: 'q1', role: 'user', content: 'queued note', createdAt: 30 }];
  await mockLive(page, state, (path, route, json) => {
    if (path === `/api/teams/t1/chief/threads/${THREAD.id}/messages/q1` && route.request().method() === 'DELETE') {
      state.threads = [{ ...THREAD, activeRun: null, pending: [] }];
      state.messages = state.messages.filter((row) => row.id !== 'q1');
      return json({ ok: true });
    }
    return undefined;
  });
  let releaseLoad: () => void = () => undefined;
  const loadGate = new Promise<void>((resolve) => {
    releaseLoad = resolve;
  });
  await page.route('{http,https}://*/api/**', async (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    await loadGate;
    return route.fallback();
  });
  await page.goto('/app');
  const composer = page.getByTestId('chief-composer-input');
  await page.getByTestId('loading-composer').getByRole('textbox').fill('typed while loading');
  releaseLoad();
  await expect(page.getByTestId('chief-question')).toHaveCount(2);
  await expectDraft(composer).toBe('typed while loading');
  await expect(cardB(page).getByTestId('chief-question-option-0-0')).toBeEnabled();
  await composer.fill('');
  await page.getByTestId('home-c').getByTestId('chief-queued-message').getByRole('button', { name: '撤回' }).click();
  await expectDraft(composer).toBe('queued note');
  await expect(composer).toBeFocused();
  await expect(page.getByTestId('home-c').getByTestId('chief-queued-message')).toHaveCount(0);
  await expect(cardB(page)).toBeVisible();
  await expect(cardB(page).getByTestId('chief-question-option-0-0')).toBeEnabled();
});

test('a question that arrives while you write leaves the composer text and its upload where they are', async ({
  page,
}) => {
  const answered: { path: string; body: unknown }[] = [];
  const state = structuredClone(NONE);
  await mockLive(page, state, answerRoute(state, answered));
  const held: Route[] = [];
  await page.route('{http,https}://*/api/uploads/grant', (route) => {
    held.push(route);
  });
  await page.route('{http,https}://*/api/uploads/upload', (route) => {
    held.push(route);
  });
  const release = releaseHeld(held, 'late');
  await page.goto('/app');
  await expect(page.getByText('Ship the relay fix')).toBeVisible();
  await page.waitForFunction(() => window.__es.some((es) => es.url.includes('/stream')));
  const composer = page.getByTestId('chief-composer-input');
  const activeComposer = page.getByTestId('home-c').locator('.chief-composer');
  await composer.fill('threadDraft');
  await activeComposer.locator('input[type="file"]').setInputFiles({
    name: 'late.log',
    mimeType: 'text/plain',
    buffer: Buffer.from('late'),
  });
  await expect(activeComposer.getByTestId('attachment-pending')).toBeVisible();
  const late = question('ask-0000000c', 'Late · #9', 'One more thing?', [{ label: 'Yes' }, { label: 'No' }]);
  state.messages = [...state.messages, { ...late, createdAt: 40 }];
  await page.evaluate(
    ([u, message]) =>
      window.__es.find((es) => es.url.includes(u as string))?.emit({ type: 'message', message }),
    [`/api/conversations/${THREAD.id}/stream`, late] as const,
  );
  const card = cardOf(page, 'ask-0000000c');
  await expect(card).toBeVisible();
  await expectDraft(composer).toBe('threadDraft');
  await expect(async () => {
    await release();
    await expect(activeComposer.getByTestId('attachment-pending')).toHaveCount(0, { timeout: 500 });
  }).toPass();
  await expect(activeComposer.getByTestId('composer-attachments')).toContainText('late.log');
  await card.getByTestId('chief-question-option-0-0').click();
  await expect
    .poll(() => answered.at(-1)?.body)
    .toEqual({ answers: [{ header: 'Late · #9', choices: ['Yes'] }] });
  await expectDraft(composer).toBe('threadDraft');
  await expect(activeComposer.getByTestId('composer-attachments')).toContainText('late.log');
});

test('a question that arrives while you watch rises into its card; a reload shows it still', async ({
  page,
}) => {
  const state = structuredClone({ ...TWO, messages: TWO.messages.slice(0, 1) });
  await mockLive(page, state);
  await page.goto('/app');
  await expect(page.getByText('Ship the relay fix')).toBeVisible();
  await page.waitForFunction(() => window.__es.some((es) => es.url.includes('/stream')));
  const late = question('ask-0000000a', A, 'Which model?', [{ label: 'First' }, { label: 'Second' }]);
  state.messages = [...state.messages, late];
  await page.evaluate(
    ([u, message]) =>
      window.__es.find((es) => es.url.includes(u as string))?.emit({ type: 'message', message }),
    [`/api/conversations/${THREAD.id}/stream`, late] as const,
  );
  const card = page.getByTestId('chief-question');
  await expect(card).toHaveClass(/dock-enter/);
  await expect(card).toHaveCSS('animation-duration', '0.18s');

  await page.reload();
  await expect(page.getByTestId('chief-question-option-0-0')).toBeVisible();
  await expect(page.getByTestId('chief-question')).not.toHaveClass(/dock-enter/);
});

// The header status mark and pill left with the 3-column port (bdbb65f0f); the waiting count lives in the tab title.
test('the tab title stops counting the question once it is answered', async ({ page }) => {
  const answered: { path: string; body: unknown }[] = [];
  const state = structuredClone(ONE);
  await mockLive(page, state, answerRoute(state, answered));
  await page.goto('/app');
  await expect(page).toHaveTitle('(1) Cairn');
  await cardA(page).getByTestId('chief-question-option-0-0').click();
  await expect.poll(() => answered.length).toBe(1);
  await expect(page).toHaveTitle('Cairn');
});

test('the tab title stops counting the question once it is skipped', async ({ page }) => {
  const cancelled: string[] = [];
  const state = structuredClone(ONE);
  await mockLive(page, state, (path, route, json) => {
    if (!path.endsWith('/cancel') || route.request().method() !== 'POST') return undefined;
    cancelled.push(path);
    state.messages = state.messages.map((row) =>
      row.id === 'row-ask-0000000a'
        ? { ...row, content: JSON.stringify({ ...JSON.parse(row.content as string), status: 'cancelled' }) }
        : row,
    );
    return json({});
  });
  await page.goto('/app');
  await expect(page).toHaveTitle('(1) Cairn');
  await cardA(page).getByTestId('chief-question-skip').click();
  await expect(cardA(page)).toHaveCount(0);
  await expect(page).toHaveTitle('Cairn');
  await expect.poll(() => cancelled.length, { timeout: 8000 }).toBe(1);
  await expect(page).toHaveTitle('Cairn');
});

test('embedded attachment tokens never render images or prototype cards inside QuestionCard', async ({
  page,
}) => {
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const state = {
    threads: [THREAD],
    messages: [
      { id: 'request', role: 'user', content: '对比一下三个展示方案', createdAt: 10 },
      {
        id: 'worker-attach-1',
        role: 'assistant',
        content: '![对比图](attachment:t1/compare.png)',
        createdAt: 15,
      },
      {
        id: 'worker-attach-2',
        role: 'assistant',
        content: '![交互原型](attachment:t1/proto.html)',
        createdAt: 16,
      },
      question(
        'ask-0000000a',
        '展示方案',
        [
          '任务改完代码、等待你确认合并时，不再自动标为「已完成」。先看对比图或点开交互原型试玩 A / B / C，再选你更喜欢哪种展示方式：',
          '',
          '![对比图](attachment:t1/compare.png)',
          '',
          '![交互原型](attachment:t1/proto.html)',
        ].join('\n'),
        [
          {
            label: '方案 A：并入顶部「待你处理」区 · 琥珀色「待合并」',
            description: '把「待你回答」升级为「待你处理」，阻塞提问与未合并代码同区置顶',
            recommended: true,
          },
          {
            label: '方案 B：独立「待合并」分组 · 钢蓝色标签',
            description: '在「待你回答」和「进行中」之间单开分组，与提问彻底隔开',
          },
          {
            label: '方案 C：留在「进行中」 · 静止「待合并」标签',
            description: '不占顶部提问区也不开新分组',
          },
        ],
      ),
    ],
    todos: [],
  };
  await mockLive(page, state, (path, route) => {
    if (path.includes('/attachments/')) {
      if (path.endsWith('.html')) {
        return route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html><body><h1>Interactive Prototype</h1></body></html>',
        });
      }
      return route.fulfill({ status: 200, contentType: 'image/png', body: pngBytes });
    }
    return undefined;
  });
  await page.goto('/app');
  const card = cardA(page);
  await expect(card).toBeVisible();
  await expect(card.getByTestId('chief-question-text')).toContainText(
    '先看对比图或点开交互原型试玩 A / B / C',
  );
  await expect(card.locator('.chat-md-attachment')).toHaveCount(0);
  await expect(card.locator('img')).toHaveCount(0);
  await expect(card.getByTestId('chief-question-option-0-0')).toBeVisible();
  await expect(card.getByTestId('chief-question-option-0-1')).toBeVisible();
  await expect(card.getByTestId('chief-question-option-0-2')).toBeVisible();
});

const SCHEME_A_QUESTIONS = [
  {
    header: '信息架构',
    question: '「设置 / 执行机」页面希望采用哪种信息架构与交互方式？（另外三套方案均已同步去掉底部重复的「当前主机版本」）',
    options: [
      { label: '方案 A：极简列表 + 点击进详情页', recommended: true },
      { label: '方案 B：分组卡片平铺' },
    ],
  },
  {
    header: '钥匙串解锁',
    question: '已核实 macOS 钥匙串自动解锁功能真实生效（仅在登录后锁屏恢复时走系统远程桌面认证）。你希望把它放在哪里管理？',
    options: [
      { label: '迁入「密钥与环境变量」独立分组', recommended: true },
      { label: '留在「执行机详情」系统权限区' },
    ],
  },
  {
    header: '别名处理',
    question: '底部出现的「Cairn 台湾直连」是早期本地配置遗留别名，且添加新地址时会自动截取域名生成或覆盖简称。接下来希望如何处理？',
    options: [
      { label: '彻底取消别名与重命名，只展示纯网址', recommended: true },
      { label: '保留手动别名，关闭自动截取域名' },
    ],
  },
];

for (const vp of [
  { name: '1440px', width: 1440, height: 900 },
  { name: '390px', width: 390, height: 760 },
]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`Scheme A multi-question receipts collapse 任务已结束 and merge answers cleanly (${vp.name}, ${theme})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.addInitScript((t) => localStorage.setItem('cairn-theme', t), theme);
      await mockLive(page, {
        threads: [THREAD],
        messages: [
          { id: 'u1', role: 'user', content: '确认设置页面与别名处理方式', createdAt: 10 },
          {
            id: 'q-ended',
            role: 'assistant',
            createdAt: 20,
            content: JSON.stringify({
              kind: 'ask_user_question',
              requestId: 'ask-ended-3',
              status: 'cancelled',
              cancelReason: OAR_TASK_ENDED_REASON,
              questions: SCHEME_A_QUESTIONS,
              answers: null,
            }),
          },
          {
            id: 'q-answered',
            role: 'assistant',
            createdAt: 30,
            content: JSON.stringify({
              kind: 'ask_user_question',
              requestId: 'ask-answered-3',
              status: 'answered',
              questions: SCHEME_A_QUESTIONS,
              answers: [
                { header: '信息架构', choices: ['方案 A：极简列表 + 点击进详情页'] },
                { header: '钥匙串解锁', choices: ['迁入「密钥与环境变量」独立分组'] },
                { header: '别名处理', choices: ['彻底取消别名与重命名，只展示纯网址'] },
              ],
            }),
          },
        ],
        todos: [],
      });
      await page.goto('/app');
      const stream = page.getByTestId('chief-stream');
      const endedReceipt = stream.locator('[data-testid="chief-question-receipt"][data-request-id="ask-ended-3"]');
      await expect(endedReceipt).toBeVisible();
      expect((await endedReceipt.innerText()).match(/任务已结束/g)).toHaveLength(1);
      await expect(endedReceipt).toContainText('3 个提问未作答');
      const markerBox = (await endedReceipt.locator('[data-slot="marker"]').boundingBox())!;
      expect(markerBox.height).toBeLessThan(48);

      await endedReceipt.getByTestId('question-receipt-toggle').click();
      const endedList = endedReceipt.getByTestId('question-receipt-list');
      await expect(endedList).toBeVisible();
      expect(await endedList.evaluate((el) => getComputedStyle(el).textAlign)).toBe('left');
      await expect(endedList).toContainText('macOS 钥匙串自动解锁功能真实生效');
      await expect(endedList).toContainText('Cairn 台湾直连');

      const ansReceipt = stream.locator('[data-testid="chief-question-receipt"][data-request-id="ask-answered-3"]');
      await expect(ansReceipt.locator('[data-slot="message-bubble"]')).toHaveCount(1);
      await expect(ansReceipt.locator('[data-slot="message-bubble"]')).toHaveAttribute('data-side', 'owner');
      await expect(ansReceipt).toContainText('已回答 3 个问题');
      await expect(ansReceipt).toContainText('信息架构');
      await expect(ansReceipt).toContainText('钥匙串解锁');
      await expect(ansReceipt).toContainText('别名处理');
      await expect(ansReceipt).toContainText('方案 A：极简列表 + 点击进详情页');
      await expect(ansReceipt).toContainText('迁入「密钥与环境变量」独立分组');
      await expect(ansReceipt).toContainText('彻底取消别名与重命名，只展示纯网址');
      const rightAligned = await ansReceipt.evaluate((el) => {
        const owner = document.querySelector('[data-testid="chief-bubble"][data-side="owner"]')!.getBoundingClientRect();
        const bubble = el.querySelector<HTMLElement>('[data-slot="message-bubble"][data-side="owner"]')!;
        return Math.abs(owner.right - bubble.getBoundingClientRect().right) < 1;
      });
      expect(rightAligned).toBe(true);

      await ansReceipt.getByTestId('question-receipt-toggle').click();
      const fullPrompts = ansReceipt.getByTestId('question-receipt-full-question');
      await expect(fullPrompts).toHaveCount(3);
      await expect(fullPrompts.nth(1)).toContainText('macOS 钥匙串自动解锁功能真实生效');
      await ansReceipt.getByTestId('question-receipt-toggle').click();
      await expect(fullPrompts).toHaveCount(0);

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(1);
    });
  }
}

test('multi-question pending card step tabs allow direct jump and mark completed steps', async ({ page }) => {
  await mockLive(page, {
    threads: [THREAD],
    messages: [
      { id: 'u1', role: 'user', content: '确认设置页面细节', createdAt: 10 },
      {
        id: 'q-pending',
        role: 'assistant',
        createdAt: 20,
        content: JSON.stringify({
          kind: 'ask_user_question',
          requestId: 'ask-pending-3',
          status: 'pending',
          questions: SCHEME_A_QUESTIONS,
          answers: null,
        }),
      },
    ],
    todos: [],
  });
  await page.goto('/app');
  const card = page.getByTestId('chief-stream').getByTestId('chief-question');
  await expect(card.getByTestId('chief-question-steps')).toBeVisible();
  await card.getByTestId('chief-question-step-1').click();
  await expect(card.getByTestId('chief-question-text')).toContainText('钥匙串自动解锁');
  await card.getByTestId('chief-question-step-0').click();
  await expect(card.getByTestId('chief-question-text')).toContainText('信息架构');
  await card.getByTestId('chief-question-option-0-0').click();
  await expect(card.getByTestId('chief-question-text')).toContainText('钥匙串自动解锁');
  await expect(card.getByTestId('chief-question-step-0').locator('svg')).toHaveCount(1);
});

for (const vp of [
  { name: '1440px', width: 1440, height: 900 },
  { name: '390px', width: 390, height: 760 },
]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`sending an unrelated message closes a pending multi-question AskUser card with 因新消息关闭 and never 已在对话里回复 (${vp.name}, ${theme})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.addInitScript((t) => localStorage.setItem('cairn-theme', t), theme);
      const state = {
        threads: [THREAD],
        messages: [
          { id: 'u1', role: 'user', content: '确认设置页面细节', createdAt: 10 },
          {
            id: 'q-pending',
            role: 'assistant',
            createdAt: 20,
            content: JSON.stringify({
              kind: 'ask_user_question',
              requestId: 'ask-pending-unrelated',
              status: 'pending',
              questions: SCHEME_A_QUESTIONS,
              answers: null,
            }),
          },
        ],
        todos: [],
      };
      await mockLive(page, state, (path, route, json) => {
        if (path !== `/api/conversations/${THREAD.id}/messages` || route.request().method() !== 'POST') {
          return undefined;
        }
        const content = (route.request().postDataJSON() as { content: string }).content;
        state.messages = state.messages.map((row) =>
          row.id === 'q-pending'
            ? {
                ...row,
                content: JSON.stringify({
                  ...JSON.parse(row.content as string),
                  status: 'cancelled',
                  cancelKind: 'superseded_by_message',
                  cancelReason: AGENT_ASK_CLOSED_BY_MESSAGE_REASON,
                }),
              }
            : row,
        );
        state.messages.push({ id: 'u-unrelated', role: 'user', content, createdAt: 30 });
        return json({ thread: THREAD }, 201);
      });
      await page.goto('/app');
      const stream = page.getByTestId('chief-stream');
      await expect(stream.getByTestId('chief-question')).toBeVisible();

      const composer = page.getByTestId('chief-composer-input');
      await composer.fill('顺便帮我查一下今天为什么构建失败');
      await composer.press('Enter');

      await expect(stream.getByTestId('chief-question')).toHaveCount(0);
      await expect(stream.getByText('顺便帮我查一下今天为什么构建失败')).toBeVisible();
      const receipt = stream.getByTestId('chief-question-receipt');
      await expect(receipt).toBeVisible();
      await expect(receipt).toHaveAttribute('data-cancel-kind', 'superseded_by_message');
      await expect(receipt).toContainText('因新消息关闭');
      await expect(receipt).toContainText('3 个提问未作答');
      await expect(receipt).not.toContainText('已在对话里回复');
      await expect(receipt).not.toContainText('已在对话中回复');
      await expect(receipt.locator('svg.lucide-ban')).toHaveCount(1);
      await expect(receipt.locator('svg.lucide-circle-check')).toHaveCount(0);

      await receipt.getByTestId('question-receipt-toggle').click();
      const list = receipt.getByTestId('question-receipt-list');
      await expect(list).toBeVisible();
      expect(await list.evaluate((el) => getComputedStyle(el).textAlign)).toBe('left');
      await expect(list).toContainText('macOS 钥匙串自动解锁功能真实生效');

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(1);
    });
  }
}

async function paintQuestionPng(page: Page, label: string): Promise<Buffer> {
  const b64 = await page.evaluate((tag) => {
    const canvas = document.createElement('canvas');
    canvas.width = 96;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    if (ctx === null) throw new Error('missing 2d context');
    const grad = ctx.createLinearGradient(0, 0, 96, 64);
    grad.addColorStop(0, '#3b82f6');
    grad.addColorStop(1, '#10b981');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 96, 64);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 16px sans-serif';
    ctx.fillText(tag, 10, 38);
    const dataUrl = canvas.toDataURL('image/png');
    return dataUrl.slice(dataUrl.indexOf(',') + 1);
  }, label);
  return Buffer.from(b64, 'base64');
}

function uploadStubRoute(
  art: { png: Buffer },
  opts: { failUpload?: () => boolean; answerFailOnce?: boolean } = {},
) {
  let seq = 0;
  let answerAttempts = 0;
  return (path: string, route: Route, json: (body: unknown, status?: number) => Promise<void>) => {
    const method = route.request().method();
    if (path === '/api/uploads/grant' && method === 'POST') {
      seq += 1;
      const body = route.request().postDataJSON() as { fileName?: string };
      return json({
        uploadUrl: '/api/uploads',
        grant: `grant-q-${seq}`,
        key: `t1/q-att-${seq}.png`,
        attachmentId: `q-att-${seq}`,
        fileName: body.fileName ?? 'image.png',
      });
    }
    if (path === '/api/uploads/upload' && method === 'POST') {
      if (opts.failUpload?.() === true) return json({ error: 'upload failed' }, 500);
      return json({ id: `q-att-${seq}`, key: `t1/q-att-${seq}.png`, sizeBytes: art.png.length });
    }
    if (/^\/api\/attachments\/[^/]+$/.test(path) && method === 'GET') {
      return route.fulfill({ status: 200, contentType: 'image/png', body: art.png });
    }
    if (opts.answerFailOnce && /\/questions\/[^/]+\/answer$/.test(path) && method === 'POST') {
      answerAttempts += 1;
      if (answerAttempts === 1) return json({ error: 'temporary server failure' }, 500);
    }
    return undefined;
  };
}

test('QuestionCard attaches image via file picker, submits image-only answer, and opens receipt image in MediaLightbox', async ({
  page,
}) => {
  const answered: { path: string; body: unknown }[] = [];
  const state = structuredClone(ONE);
  const art = {
    png: Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    ),
  };
  const uploader = uploadStubRoute(art);
  const answer = answerRoute(state, answered);
  await mockLive(page, state, (path, route, json) => answer(path, route, json) ?? uploader(path, route, json));
  await page.goto('/app');

  art.png = await paintQuestionPng(page, 'ASK');
  const card = cardA(page);
  await expect(card.getByTestId('chief-question-attach')).toBeVisible();
  await card.getByTestId('chief-question-file-input').setInputFiles({
    name: 'ref.png',
    mimeType: 'image/png',
    buffer: art.png,
  });

  const strip = card.getByTestId('chief-question-attachments');
  await expect(strip.locator('img')).toHaveCount(1);
  await expect(card.getByTestId('chief-question-submit')).toBeEnabled();
  await card.getByTestId('chief-question-submit').click();

  await expect.poll(() => answered.length).toBe(1);
  expect(answered[0]?.body).toEqual({
    answers: [{ header: A, attachments: ['![ref.png](attachment:t1/q-att-1.png)'] }],
  });

  const receipt = page.getByTestId('chief-stream').getByTestId('chief-question-receipt');
  await expect(receipt).toHaveAttribute('data-variant', 'answer');
  await expect(receipt).not.toContainText('已跳过');
  await expect(receipt.getByTestId('question-receipt-attachments').locator('img')).toHaveCount(1);

  await receipt.getByTestId('question-receipt-attachments').locator('button').first().click();
  await expect(page.getByTestId('media-lightbox')).toBeVisible();
  await expect(page.getByTestId('media-lightbox-image')).toBeVisible();
  await page.getByTestId('media-lightbox-close').click();
  await expect(page.getByTestId('media-lightbox')).toHaveCount(0);
});

test('QuestionCard supports paste, drag-drop highlight, rejects non-images, shows upload error tile, and excludes approval cards', async ({
  page,
}) => {
  const art = {
    png: Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    ),
  };
  let shouldFailUpload = false;
  const uploader = uploadStubRoute(art, { failUpload: () => shouldFailUpload });
  const state = {
    threads: [THREAD],
    messages: [
      ...ONE.messages,
      question(
        'approval-email-1',
        '审批',
        '对外发送：mail.send\n收件人：lena@example.com\n正文：你好',
        [{ label: '发送' }, { label: '不发' }],
      ),
    ],
    todos: [],
  };
  await mockLive(page, state, (path, route, json) => uploader(path, route, json));
  await page.goto('/app');

  art.png = await paintQuestionPng(page, 'PASTE');
  const card = cardA(page);
  await card.getByTestId('chief-question-file-input').setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('plain text'),
  });
  await expect(page.getByText('仅支持上传图片附件')).toBeVisible();
  await expect(card.getByTestId('chief-question-attachments')).toHaveCount(0);

  await card.evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, art.png.toString('base64'));
  await expect(card.getByTestId('chief-question-attachments').locator('img')).toHaveCount(1);

  await card.evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'drop.png', { type: 'image/png' }));
    el.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, art.png.toString('base64'));
  await expect(card).toHaveAttribute('data-drop-target', 'true');

  await card.evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'drop.png', { type: 'image/png' }));
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, art.png.toString('base64'));
  await expect(card).not.toHaveAttribute('data-drop-target', 'true');
  await expect(
    card
      .getByTestId('chief-question-attachments')
      .locator('[data-slot="attachment-tile"][data-state="ready"] img'),
  ).toHaveCount(2);

  shouldFailUpload = true;
  await card.getByTestId('chief-question-file-input').setInputFiles({
    name: 'broken.png',
    mimeType: 'image/png',
    buffer: art.png,
  });
  const errTile = card
    .getByTestId('chief-question-attachments')
    .locator('[data-testid="attachment-pending"][data-state="error"]');
  await expect(errTile).toHaveCount(1);
  await errTile.locator('[data-slot="attachment-remove"]').click({ force: true });
  await expect(errTile).toHaveCount(0);

  const approvalCard = cardOf(page, 'approval-email-1');
  await expect(approvalCard).toBeVisible();
  await expect(approvalCard.getByTestId('chief-question-attach')).toHaveCount(0);
  await expect(approvalCard.getByTestId('chief-question-file-input')).toHaveCount(0);
});

for (const vp of [
  { name: '1440px', width: 1440, height: 900, theme: 'dark' as const },
  { name: '390px', width: 390, height: 844, theme: 'light' as const },
]) {
  test(`multi-step question isolates step images, retains drafts on submit failure, and fits without overflow (${vp.name}, ${vp.theme})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.addInitScript((t) => localStorage.setItem('cairn-theme', t), vp.theme);
    const answered: { path: string; body: unknown }[] = [];
    const art = {
      png: Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
        'hex',
      ),
    };
    const state = {
      threads: [THREAD],
      messages: [
        { id: 'u1', role: 'user', content: '确认设置页面细节', createdAt: 10 },
        {
          id: 'row-ask-multi-img',
          role: 'assistant',
          createdAt: 20,
          content: JSON.stringify({
            kind: 'ask_user_question',
            requestId: 'ask-multi-img',
            status: 'pending',
            questions: SCHEME_A_QUESTIONS,
            answers: null,
          }),
        },
      ],
      todos: [],
    };
    const uploader = uploadStubRoute(art, { answerFailOnce: true });
    const answer = answerRoute(state, answered);
    await mockLive(
      page,
      state,
      (path, route, json) => uploader(path, route, json) ?? answer(path, route, json),
    );
    await page.goto('/app');

    art.png = await paintQuestionPng(page, 'STEP0');
    const card = cardOf(page, 'ask-multi-img');
    await card.getByTestId('chief-question-file-input').setInputFiles({
      name: 'step0.png',
      mimeType: 'image/png',
      buffer: art.png,
    });
    await expect(card.getByTestId('chief-question-attachments').locator('img')).toHaveCount(1);

    await card.getByTestId('chief-question-step-1').click();
    await expect(card.getByTestId('chief-question-attachments')).toHaveCount(0);
    await card.getByTestId('chief-question-step-0').click();
    await expect(card.getByTestId('chief-question-attachments').locator('img')).toHaveCount(1);

    await card.getByTestId('chief-question-option-0-0').click();
    await card.getByTestId('chief-question-option-1-0').click();
    await card.getByTestId('chief-question-option-2-0').click();

    await expect(card.getByTestId('chief-question-error')).toBeVisible();
    await card.getByTestId('chief-question-step-0').click();
    await expect(card.getByTestId('chief-question-attachments').locator('img')).toHaveCount(1);
    await card.getByTestId('chief-question-step-2').click();
    await card.getByTestId('chief-question-option-2-0').click();

    await expect.poll(() => answered.length).toBe(1);
    const receipt = page.getByTestId('chief-stream').getByTestId('chief-question-receipt');
    await expect(receipt.getByTestId('question-receipt-attachments').locator('img')).toHaveCount(1);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  });
}
