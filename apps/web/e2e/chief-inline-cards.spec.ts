import { expect, type Page, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock';

type Option = { label: string; description?: string };

function card(requestId: string, header: string, question: string, options: Option[], multiSelect = false) {
  return {
    id: `row-${requestId}`,
    role: 'assistant',
    createdAt: 20,
    content: JSON.stringify({
      kind: 'ask_user_question',
      requestId,
      status: 'pending',
      questions: [{ header, question, options, ...(multiSelect ? { multiSelect: true } : {}) }],
      answers: null,
    }),
  };
}

const KINDS = [
  {
    name: 'a multiple-choice question',
    row: card('ask-choice', 'Model', 'Which model should run the relay fix?', [
      { label: 'Claude subscription' },
      { label: 'deepseek-v4.1-flash' },
    ]),
    answer: async (page: Page) => {
      await page.getByTestId('chief-stream').getByTestId('chief-question-option-0-0').click();
    },
  },
  {
    name: 'a multi-select question',
    row: card(
      'ask-multi',
      'Checks',
      'Which checks should gate the merge?',
      [{ label: 'Unit tests' }, { label: 'E2E' }, { label: 'Lint' }],
      true,
    ),
    answer: async (page: Page) => {
      const stream = page.getByTestId('chief-stream');
      await stream.getByTestId('chief-question-option-0-0').click();
      await stream.getByTestId('chief-question-option-0-2').click();
      await stream.getByTestId('chief-question-submit').click();
    },
  },
  {
    name: 'an approval',
    row: card(
      'approval-p1',
      '审批',
      '删除项目「Demo」：它的任务、构建、对话和定时会一起删除，正在运行的工作会被移除，删除后无法恢复。',
      [{ label: '删除' }, { label: '不删' }],
    ),
    answer: async (page: Page) => {
      await page.getByTestId('chief-stream').getByTestId('chief-question-option-0-0').click();
    },
  },
] as const;

const composer = (page: Page) =>
  page.getByTestId('home-c').getByTestId('chief-composer-input').filter({ visible: true });

test.use({ viewport: { width: 1440, height: 900 } });

for (const kind of KINDS) {
  test(`${kind.name} is a card in the conversation where it was asked, with no collapse; a message sent meanwhile lands below it and the card still answers`, async ({
    page,
  }) => {
    const answered: string[] = [];
    await mockLive(
      page,
      {
        threads: [THREAD],
        messages: [{ id: 'u0', role: 'user', content: 'Ship the relay fix', createdAt: 10 }, kind.row],
        todos: [],
      },
      (path, route, json) => {
        if (route.request().method() !== 'POST' || !/\/questions\/[^/]+\/answer$/.test(path))
          return undefined;
        answered.push(path);
        return json({ ok: true });
      },
    );
    await page.goto('/app');
    const stream = page.getByTestId('chief-stream');
    const pending = stream.getByTestId('chief-question');
    await expect(pending).toBeVisible();
    await expect(page.getByTestId('chief-composer-block').getByTestId('chief-question')).toHaveCount(0);
    await expect(page.getByTestId('chief-question-minimize')).toHaveCount(0);

    await composer(page).fill('meanwhile, check the deploy');
    await composer(page).press('Enter');
    const sent = stream.locator('[data-slot="message-bubble"]').filter({ hasText: 'meanwhile, check the deploy' });
    await expect(sent).toBeVisible();
    await expect
      .poll(async () => {
        const cardBox = await pending.boundingBox();
        const sentBox = await sent.boundingBox();
        return cardBox !== null && sentBox !== null && sentBox.y >= cardBox.y + cardBox.height - 1;
      }, { message: 'the new message lands below the card' })
      .toBe(true);
    await expect(pending).toBeVisible();

    await kind.answer(page);
    await expect.poll(() => answered.length).toBe(1);
    expect(answered[0]).toContain(`/questions/${JSON.parse(kind.row.content).requestId}/answer`);
  });
}

test('a picked choice submits and closes the card before the answer request finishes', async ({ page }) => {
  let releaseAnswer: (() => void) | undefined;
  const answerRequest = new Promise<void>((resolve) => {
    releaseAnswer = resolve;
  });
  await mockLive(
    page,
    { threads: [THREAD], messages: [KINDS[0].row], todos: [] },
    (path, route, json) => {
      if (route.request().method() !== 'POST' || !/\/questions\/[^/]+\/answer$/.test(path))
        return undefined;
      return answerRequest.then(() => json({ ok: true }));
    },
  );
  await page.goto('/app');
  const pending = page.getByTestId('chief-stream').getByTestId('chief-question');
  await expect(pending).toBeVisible();
  await pending.getByTestId('chief-question-option-0-0').click();
  await expect(pending).toHaveCount(0);
  releaseAnswer?.();
});

test('a failed answer restores the card with the picked draft', async ({ page }) => {
  let releaseAnswer: (() => void) | undefined;
  const answerRequest = new Promise<void>((resolve) => {
    releaseAnswer = resolve;
  });
  await mockLive(
    page,
    { threads: [THREAD], messages: [KINDS[0].row], todos: [] },
    (path, route, json) => {
      if (route.request().method() !== 'POST' || !/\/questions\/[^/]+\/answer$/.test(path))
        return undefined;
      return answerRequest.then(() => json({ error: 'offline' }, 500));
    },
  );
  await page.goto('/app');
  const pending = page.getByTestId('chief-stream').getByTestId('chief-question');
  await expect(pending).toBeVisible();
  await pending.getByTestId('chief-question-option-0-0').click();
  await expect(pending).toHaveCount(0);
  releaseAnswer?.();
  await expect(pending).toBeVisible();
  await expect(pending.getByTestId('chief-question-option-0-0')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(pending.getByTestId('chief-question-error')).toContainText('提交回答失败');
});

test('a multi-question card advances without submitting and the last answer closes it', async ({ page }) => {
  const row = {
    id: 'row-ask-two',
    role: 'assistant',
    createdAt: 20,
    content: JSON.stringify({
      kind: 'ask_user_question',
      requestId: 'ask-two',
      status: 'pending',
      questions: [
        { header: 'Model', question: 'Which model?', options: [{ label: 'Pi' }, { label: 'Claude' }] },
        { header: 'Scope', question: 'Which scope?', options: [{ label: 'Small' }, { label: 'Wide' }] },
      ],
      answers: null,
    }),
  };
  const answers: unknown[] = [];
  await mockLive(
    page,
    { threads: [THREAD], messages: [row], todos: [] },
    (path, route, json) => {
      if (route.request().method() !== 'POST' || !/\/questions\/[^/]+\/answer$/.test(path))
        return undefined;
      answers.push(route.request().postDataJSON());
      return json({ ok: true });
    },
  );
  await page.goto('/app');
  const pending = page.getByTestId('chief-stream').getByTestId('chief-question');
  await expect(pending).toBeVisible();
  await expect(pending.getByTestId('chief-question-pager')).toContainText('1/2');
  await pending.getByTestId('chief-question-option-0-0').click();
  await expect(pending.getByTestId('chief-question-pager')).toContainText('2/2');
  expect(answers).toEqual([]);
  await pending.getByTestId('chief-question-option-1-0').click();
  await expect.poll(() => answers.length).toBe(1);
  expect(answers[0]).toMatchObject({
    answers: [
      { header: 'Model', choices: ['Pi'] },
      { header: 'Scope', choices: ['Small'] },
    ],
  });
  await expect(pending).toHaveCount(0);
});

test('a choice card keeps its own text row for a written answer', async ({ page }) => {
  const answers: unknown[] = [];
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [KINDS[0].row],
      todos: [],
    },
    (path, route, json) => {
      if (route.request().method() !== 'POST' || !/\/questions\/[^/]+\/answer$/.test(path))
        return undefined;
      answers.push(route.request().postDataJSON());
      return json({ ok: true });
    },
  );
  await page.goto('/app');
  const pending = page.getByTestId('chief-stream').getByTestId('chief-question');
  const other = pending.getByTestId('chief-question-other-0');
  await expect(other).toHaveAttribute('placeholder', '输入你自己的回答…');
  await expect(pending.getByTestId('chief-question-skip')).toBeVisible();
  await other.click();
  await expect(other).toBeFocused();
  const outline = await other.evaluate((el) => {
    const style = getComputedStyle(el);
    return style.outlineStyle === 'none' || /transparent|rgba\(.*, 0\)$/.test(style.outlineColor);
  });
  expect(outline, 'the row highlights on focus; the inline input draws no box of its own').toBe(true);
  await other.fill('glm-5');
  await other.press('Enter');
  await expect.poll(() => JSON.stringify(answers)).toContain('"choices":["glm-5"]');
});

test('placeholders align flush with typed text without a 2px horizontal jump', async ({ page }) => {
  await mockLive(page, { threads: [THREAD], messages: [KINDS[0].row], todos: [] });
  await page.goto('/app');
  const other = page.getByTestId('chief-stream').getByTestId('chief-question-other-0');
  await other.click();
  const nativeGap = await other.evaluate((el) =>
    Number.parseFloat(getComputedStyle(el, '::placeholder').textIndent),
  );
  expect(nativeGap, 'the question input placeholder has no text-indent jump').toBe(0);
  const editor = page.getByRole('textbox', { name: '给 Coordinator 发消息' });
  await editor.click();
  const composerGap = await page.getByTestId('chief-composer-placeholder').evaluate((span) => {
    const range = document.createRange();
    const text = span.firstChild;
    if (text === null) return 0;
    range.setStart(text, 0);
    range.setEnd(text, 1);
    const glyph = range.getBoundingClientRect().left;
    const selection = document.getSelection();
    const caret = selection !== null && selection.rangeCount > 0 ? selection.getRangeAt(0).getBoundingClientRect().left : Number.NaN;
    const field = document.querySelector('[role="textbox"][aria-placeholder]');
    const start = Number.isNaN(caret) || caret === 0 ? (field?.getBoundingClientRect().left ?? 0) + Number.parseFloat(getComputedStyle(field as Element).paddingLeft) : caret;
    return glyph - start;
  });
  expect(Math.abs(composerGap), 'the composer placeholder aligns flush with the first typed glyph').toBeLessThan(1);
});

test('a question with no options is an ordinary Coordinator message, answered by the next message sent from the composer', async ({
  page,
}) => {
  const answered: string[] = [];
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [
        { id: 'u0', role: 'user', content: 'Cut the release', createdAt: 10 },
        card('ask-text', 'Branch', 'Which branch should the release cut from?', []),
      ],
      todos: [],
    },
    (path, route, json) => {
      if (route.request().method() !== 'POST' || !/\/questions\/[^/]+\/answer$/.test(path))
        return undefined;
      answered.push(path);
      return json({ ok: true });
    },
  );
  await page.goto('/app');
  const stream = page.getByTestId('chief-stream');
  const asked = stream.getByTestId('chief-reply').filter({ hasText: 'Which branch should the release cut from?' });
  await expect(asked).toBeVisible();
  await expect(stream.getByTestId('chief-question')).toHaveCount(0);
  await expect(page.getByTestId('composer-answer-bar')).toHaveCount(0);

  await composer(page).fill('release/2026-11');
  await composer(page).press('Enter');
  const sent = stream.locator('[data-slot="message-bubble"]').filter({ hasText: 'release/2026-11' });
  await expect(sent).toBeVisible();
  expect(answered).toEqual([]);
});

test('owner and Coordinator bubbles show only the time and copy on hover', async ({ page }) => {
  await mockLive(page, {
    threads: [THREAD],
    messages: [
      { id: 'u1', role: 'user', content: 'CI 为什么挂了？', createdAt: 10 },
      { id: 'r1', role: 'assistant', content: '失败在 pnpm install 这一步。', createdAt: 20 },
    ],
    todos: [],
    tasks: [],
  });
  await page.goto('/app');
  const stream = page.getByTestId('chief-stream');
  const lists: string[][] = [];
  const spacing: { gap: number; timeOutside: boolean; middle: number }[] = [];
  for (const text of ['CI 为什么挂了', '失败在 pnpm install']) {
    const bubble = stream.locator('[data-slot="message-bubble"]').filter({ hasText: text });
    const meta = bubble
      .locator('xpath=ancestor::*[@data-slot="message"][1]')
      .locator('[data-slot="message-meta"]');
    await bubble.hover();
    await expect(meta).toHaveCSS('opacity', '1');
    const bubbleBox = (await bubble.boundingBox())!;
    const copyBox = (await meta.getByTestId('message-copy').boundingBox())!;
    const timeBox = (await meta.locator('time').boundingBox())!;
    const owner = copyBox.x < bubbleBox.x;
    spacing.push({
      gap: Math.round(
        owner ? bubbleBox.x - (copyBox.x + copyBox.width) : copyBox.x - (bubbleBox.x + bubbleBox.width),
      ),
      timeOutside: owner ? timeBox.x + timeBox.width <= copyBox.x : timeBox.x >= copyBox.x + copyBox.width,
      middle: Math.round(timeBox.y + timeBox.height / 2 - (copyBox.y + copyBox.height / 2)),
    });
    lists.push(
      await meta
        .getByRole('button')
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label') ?? '')),
    );
  }
  expect(lists[0], 'owner hover tools').toEqual(['复制']);
  expect(lists[1], 'reply hover tools match the owner').toEqual(lists[0]);
  expect(spacing[0]?.timeOutside, 'owner: copy sits next to the bubble, the time outside it').toBe(true);
  expect(spacing[1], 'reply mirrors the owner row: same gap to the bubble, copy beside it, time outside').toEqual(
    spacing[0],
  );
  await expect(page.getByTestId('message-more')).toHaveCount(0);
  await expect(page.getByText('恢复到此处')).toHaveCount(0);
});
