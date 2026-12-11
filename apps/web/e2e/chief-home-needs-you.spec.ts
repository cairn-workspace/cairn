import { expect, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock';
import { expectDraft } from './plain-field';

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

test('two pending decisions are two cards in the conversation; the recommended option is first and answering one leaves the other waiting (#1784)', async ({
  page,
}) => {
  const answered: { requestId: string; body: unknown }[] = [];
  const state = {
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
  await mockLive(page, state, (path, route, json) => {
    const match = /\/questions\/([^/]+)\/answer$/.exec(path);
    if (match === null || route.request().method() !== 'POST') return undefined;
    const requestId = match[1] ?? '';
    const body = route.request().postDataJSON() as { answers: unknown[] };
    answered.push({ requestId, body });
    state.messages = state.messages.map((row) =>
      row.id === `row-${requestId}`
        ? {
            ...row,
            content: JSON.stringify({
              ...JSON.parse(row.content),
              status: 'answered',
              answers: body.answers,
            }),
          }
        : row,
    );
    return json(JSON.parse(state.messages.find((row) => row.id === `row-${requestId}`)!.content));
  });
  await page.goto('/app');
  await expect(page.getByTestId('needs-you')).toHaveCount(0);
  const stream = page.getByTestId('chief-stream');
  const card = stream.locator('[data-testid="chief-question"][data-request-id="ask-0000000a"]');
  const other = stream.locator('[data-testid="chief-question"][data-request-id="ask-0000000b"]');
  await expect(card.getByTestId('chief-question-text')).toContainText('Which model?');
  await expect(other.getByTestId('chief-question-text')).toContainText('Who merges it?');
  await expect(card).toHaveAccessibleName('待回答的提问');
  await expect(card.getByTestId('chief-question-option-0-0')).toContainText('Claude subscription');
  await expect(card.getByTestId('chief-question-option-0-0').getByTestId('chief-question-recommended')).toHaveText('推荐');
  await expect(card.getByTestId('chief-question-option-0-0')).toContainText('Verified');
  await expect(card.getByTestId('chief-question-option-0-1')).toContainText('wokey');
  await expect(card.getByTestId('chief-question-other-0')).toBeVisible();
  await expect(other.getByTestId('chief-question-other-0')).toBeVisible();
  await expect(page.getByTestId('chief-composer-input')).not.toHaveAttribute(
    'aria-placeholder',
    'relay-186 cannot run glm-5.3-flash. Which model?',
  );
  await card.getByTestId('chief-question-option-0-0').click();
  await expect.poll(() => answered.length).toBe(1);
  expect(answered[0]).toEqual({
    requestId: 'ask-0000000a',
    body: { answers: [{ header: 'Model · #74', choices: ['Claude subscription'] }] },
  });
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('chief-question-position')).toHaveCount(0);
  await expect(other.getByTestId('chief-question-text')).toContainText('Who merges it?');
});

test('own words: the card text row is the answer', async ({ page }) => {
  const answered: unknown[] = [];
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [
        question('ask-0000000a', 'Model · #74', 'Which model?', [
          { label: 'Claude subscription', recommended: true },
        ]),
      ],
      todos: [],
    },
    (path, route, json) => {
      if (!path.endsWith('/answer')) return undefined;
      answered.push(route.request().postDataJSON());
      return json({});
    },
  );
  await page.goto('/app');
  const card = page.getByTestId('chief-question');
  await expect(card).toBeVisible();
  await card.getByTestId('chief-question-other-0').fill('Use the metered key this once');
  await card.getByTestId('chief-question-submit').click();
  await expect
    .poll(() => answered)
    .toEqual([{ answers: [{ header: 'Model · #74', choices: ['Use the metered key this once'] }] }]);
});

test('every pending question shows as its own card and the tasks panel rows bring each one into view', async ({ page }) => {
  await mockLive(page, {
    threads: [THREAD],
    messages: [
      question('ask-0000000a', 'Model · #74', 'Which model?', [
        { label: 'Claude subscription', recommended: true },
        { label: 'Hold it' },
      ]),
      question('ask-0000000b', 'Merge · #2271', 'Who merges it?', [
        { label: 'Send it to ian', recommended: true },
        { label: 'Hold it' },
      ]),
    ],
    todos: [],
  });
  await page.goto('/app');
  const stream = page.getByTestId('chief-stream');
  const first = stream.locator('[data-testid="chief-question"][data-request-id="ask-0000000a"]');
  const second = stream.locator('[data-testid="chief-question"][data-request-id="ask-0000000b"]');
  await expect(first.getByTestId('chief-question-text')).toContainText('Which model?');
  await expect(second.getByTestId('chief-question-text')).toContainText('Who merges it?');
  await page.getByTestId('drawer-toggle').click();
  const rows = page
    .getByRole('complementary', { name: '任务' })
    .locator('[data-section="needs_input"] [data-slot="task-row"]');
  await rows.filter({ hasText: 'Model · #74' }).click();
  await expect(first).toBeInViewport();
  await rows.filter({ hasText: 'Merge · #2271' }).click();
  await expect(second).toBeInViewport();
  await expectDraft(page.getByTestId('chief-composer-input')).toBe('');
});
