import { expect, type Page, test } from '@playwright/test';
import { type MockState, mockLive, PROJECT, type Row, THREAD, toolRow } from './chief-home-mock';
import { expectDraft } from './plain-field';

const REPLIES = ['好，等你汇报', '先只看 README'];

const TURN: Row[] = [
  { id: 'u1', role: 'user', content: '帮我看一遍这个仓库，建一个测试任务', createdAt: 10 },
  toolRow('c1', 'suggest_replies', { replies: REPLIES }, 11),
  {
    id: 'quick-replies-s1',
    role: 'system',
    content: JSON.stringify({ kind: 'quick_replies', stepId: 's1', replies: REPLIES }),
    createdAt: 12,
  },
  {
    id: 's1-e3',
    role: 'assistant',
    content: [{ type: 'text', text: '读完后我会汇报技术栈和最近的提交。要不要先只看 README？' }],
    createdAt: 13,
  },
];

const pendingQuestion: Row = {
  id: 'row-ask-0000000a',
  role: 'assistant',
  createdAt: 14,
  content: JSON.stringify({
    kind: 'ask_user_question',
    requestId: 'ask-0000000a',
    status: 'pending',
    questions: [{ header: '范围', question: '先看哪部分？', options: [{ label: 'README' }] }],
    answers: null,
  }),
};

const chips = (page: Page) =>
  page.getByTestId('home-c').getByTestId('chief-quick-replies').getByTestId('chief-quick-reply');

async function waitForQuickReplyLayout(page: Page) {
  await page
    .locator('[data-slot="message-scroller-viewport"][data-pending-scroll]')
    .waitFor({ state: 'detached' });
  await chips(page).first().waitFor({ state: 'visible' });
  await chips(page).evaluateAll((els) =>
    Promise.all(els.flatMap((el) => el.getAnimations()).map((animation) => animation.finished)),
  );
}

function state(over: Partial<MockState> = {}): MockState {
  return { threads: [THREAD], messages: [...TURN], todos: [], ...over };
}

for (const count of [1, 2, 3]) {
  test(`keeps ${count} short suggestions inside the phone conversation`, async ({ page }) => {
    const replies = ['举个具体例子', '缓存多久过期', '怎么验证命中'].slice(0, count);
    await page.setViewportSize({ width: 390, height: 844 });
    await mockLive(page, state({
      messages: TURN.map((row) => row.id === 'quick-replies-s1'
        ? { ...row, content: JSON.stringify({ kind: 'quick_replies', stepId: 's1', replies }) }
        : row),
    }));
    await page.goto('/app');
    await expect(chips(page)).toHaveText(replies);
    await waitForQuickReplyLayout(page);
    await page.evaluate(() => document.fonts.ready);
    await expect
      .poll(() =>
        chips(page).evaluateAll((els) =>
          els.map((el) => {
            const box = el.getBoundingClientRect();
            return { height: box.height, inside: box.left >= 0 && box.right <= 390 };
          }),
        ),
      )
      .toEqual(replies.map(() => ({ height: 28, inside: true })));
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  });
}

test('shows the latest reply suggestions under the reply as filled, keyboard-reachable capsules', async ({
  page,
}) => {
  await mockLive(page, state());
  await page.goto('/app');
  await expect(chips(page)).toHaveText(REPLIES);
  await waitForQuickReplyLayout(page);
  await expect(page.getByRole('group', { name: '建议回复' })).toBeVisible();
  await expect(page.getByText('suggest_replies')).toHaveCount(0);
  await expect(page.getByTestId('chief-stream').getByTestId('chief-quick-replies')).toHaveCount(1);
  const group = await page.getByTestId('chief-quick-replies').boundingBox();
  const replyMsg = page
    .getByTestId('home-c')
    .getByTestId('chief-msg')
    .filter({ hasText: '要不要先只看 README？' });
  const reply = await replyMsg.getByTestId('chief-reply').boundingBox();
  const replyTools = replyMsg.locator('[data-slot="message-meta"]');
  await expect(replyTools).toHaveCSS('opacity', '0');
  expect(group!.y - (reply!.y + reply!.height)).toBeGreaterThanOrEqual(12);
  expect(group!.y - (reply!.y + reply!.height)).toBeLessThanOrEqual(32);
  expect(Math.abs(group!.x - reply!.x)).toBeLessThanOrEqual(2);
  const composer = await page.getByTestId('home-c').locator('.chief-composer').boundingBox();
  expect(composer!.y - (group!.y + group!.height)).toBeGreaterThanOrEqual(12);
  const composerBlock = await page.getByTestId('chief-composer-block').boundingBox();
  expect(composerBlock!.y - (group!.y + group!.height)).toBeGreaterThanOrEqual(12);
  const first = chips(page).first();
  const look = await first.evaluate((el) => {
    const css = getComputedStyle(el);
    const probe = document.createElement('div');
    probe.style.backgroundColor = 'var(--tonal)';
    probe.style.borderTopColor = 'var(--border)';
    el.parentElement?.append(probe);
    const probeCss = getComputedStyle(probe);
    const tonal = probeCss.backgroundColor;
    const border = probeCss.borderTopColor;
    probe.remove();
    return {
      height: el.getBoundingClientRect().height,
      outline: css.borderTopColor === border ? 'border' : css.borderTopColor,
      fill: css.backgroundColor === tonal ? 'tonal' : css.backgroundColor,
      round: Number.parseFloat(css.borderTopLeftRadius) >= el.getBoundingClientRect().height / 2,
      weight: css.fontWeight,
    };
  });
  expect(look).toEqual({ height: 28, outline: 'border', fill: 'tonal', round: true, weight: '400' });
  const boxes = await chips(page).evaluateAll((els) => els.map((el) => el.getBoundingClientRect()));
  expect(Math.round(boxes[1]!.x - (boxes[0]!.x + boxes[0]!.width))).toBe(12);
  await first.focus();
  await expect(first).toBeFocused();
});

test('hovering or focusing a chip previews its text in the empty composer and leaving restores it', async ({
  page,
}) => {
  await mockLive(page, state());
  await page.goto('/app');
  const placeholder = page.getByTestId('home-c').getByTestId('chief-composer-placeholder');
  const before = await placeholder.textContent();
  await chips(page).nth(1).hover();
  await expect(placeholder).toHaveText('先只看 README');
  await page.mouse.move(0, 0);
  await expect(placeholder).toHaveText(before ?? '');
  await chips(page).first().focus();
  await expect(placeholder).toHaveText('好，等你汇报');
  await page.getByTestId('home-c').getByTestId('chief-composer-input').focus();
  await expect(placeholder).toHaveText(before ?? '');
});

test('long legacy suggestions stay on one line and preview and send their full text on a phone', async ({ page }) => {
  const text =
    '先给我一份具体的执行计划，列清楚每个步骤要改动的文件、对应的验证方法和可能的风险，暂时不要修改代码，等我确认范围之后再继续。';
  await page.setViewportSize({ width: 390, height: 844 });
  const sent = await mockLive(
    page,
    state({
      messages: TURN.map((row) =>
        row.id === 'quick-replies-s1'
          ? { ...row, content: JSON.stringify({ kind: 'quick_replies', stepId: 's1', replies: [text] }) }
          : row,
      ),
    }),
  );
  await page.goto('/app');
  await expect(chips(page)).toHaveText([text]);
  await waitForQuickReplyLayout(page);
  const size = await chips(page).first().evaluate((el) => ({
    height: el.clientHeight,
    contentHeight: el.scrollHeight,
    right: el.getBoundingClientRect().right,
  }));
  expect(size.height).toBe(26);
  expect(size.contentHeight).toBeLessThanOrEqual(size.height);
  expect(size.right).toBeLessThanOrEqual(390);
  const label = chips(page).first().locator('span');
  expect(await label.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe('nowrap');
  expect(await label.evaluate((el) => getComputedStyle(el).textOverflow)).toBe('ellipsis');
  await expect(chips(page).first()).toHaveAttribute('title', text);
  await chips(page).first().focus();
  await expect(page.getByTestId('chief-composer-placeholder')).toHaveText(text);
  await chips(page).first().click();
  await expect.poll(() => sent).toEqual([text]);
});

test('clicking a chip sends exactly its text as an owner message and the chips go away', async ({
  page,
}) => {
  const sent = await mockLive(page, state());
  await page.goto('/app');
  await chips(page).nth(1).click();
  await expect.poll(() => sent).toEqual(['先只看 README']);
  await expect(page.getByTestId('chief-quick-replies')).toHaveCount(0);
  await expectDraft(page.getByTestId('home-c').getByTestId('chief-composer-input')).toBe('');
});

test('C33: a pending question hides the suggested replies: the question card wins, even after the composer is typed in and cleared', async ({ page }) => {
  await mockLive(page, state({ messages: [...TURN, pendingQuestion] }));
  await page.goto('/app');
  await expect(page.getByTestId('chief-stream').getByTestId('chief-question')).toBeVisible();
  await expect(page.getByTestId('chief-quick-replies')).toHaveCount(0);
  const composer = page.getByTestId('home-c').getByTestId('chief-composer-input');
  await composer.fill('先等等');
  await composer.fill('');
  await expect(page.getByTestId('chief-question')).toBeVisible();
  await expect(page.getByTestId('chief-quick-replies')).toHaveCount(0);
});

test('typing in the composer keeps the suggested replies, and a chip still sends its own text without losing the draft', async ({ page }) => {
  const sent = await mockLive(page, state());
  await page.goto('/app');
  await expect(chips(page)).toHaveText(REPLIES);
  const input = page.getByTestId('home-c').getByTestId('chief-composer-input');
  await input.fill('我自己来写');
  await expect(chips(page)).toHaveText(REPLIES);
  await input.fill('');
  await expect(chips(page)).toHaveText(REPLIES);
  await input.fill('我自己来写');
  await chips(page).nth(1).click();
  await expect.poll(() => sent).toEqual(['先只看 README']);
  await expect(page.getByTestId('chief-quick-replies')).toHaveCount(0);
  await expectDraft(input).toBe('我自己来写');
});

const STREAM = `/api/conversations/${THREAD.id}/stream`;

async function runningActivity(page: Page, stepId: string) {
  await expect
    .poll(() => page.evaluate((u) => window.__es.some((es) => es.url.includes(u)), STREAM))
    .toBe(true);
  await page.evaluate(
    ([u, id]) =>
      window.__es
        .find((es) => es.url.includes(u as string))
        ?.emit({
          type: 'activity',
          activity: { stepId: id, at: Date.now(), phase: 'tool', tool: 'bash' },
        }),
    [STREAM, stepId] as const,
  );
}

test('chips stay while the turn that offered them is still running', async ({ page }) => {
  const running = [{ ...THREAD, activeRun: { phase: 'chief' } }];
  await mockLive(page, state({ threads: running as unknown as MockState['threads'] }));
  await page.goto('/app');
  await expect(page.getByTestId('home-c').getByText('要不要先只看 README？')).toBeVisible();
  await expect(page.getByTestId('chief-quick-replies')).toHaveCount(0);
  await runningActivity(page, 's1');
  await expect(chips(page)).toHaveText(REPLIES);
});

test('chips hide while a newer Coordinator turn is running', async ({ page }) => {
  const running = [{ ...THREAD, activeRun: { phase: 'chief' } }];
  await mockLive(page, state({ threads: running as unknown as MockState['threads'] }));
  await page.goto('/app');
  await expect(page.getByTestId('home-c').getByText('要不要先只看 README？')).toBeVisible();
  // The step that offered the chips shows them; a newer step hides them. (The header's "running a command" mark left
  // with the 3-column port, bdbb65f0f, so the shown chips are the sync point.)
  await runningActivity(page, 's1');
  await expect(chips(page)).toHaveText(REPLIES);
  await runningActivity(page, 's2');
  await expect(page.getByTestId('chief-quick-replies')).toHaveCount(0);
});

test('a refused chip send stays in the thread as not sent and one press resends it', async ({ page }) => {
  let posts = 0;
  await mockLive(page, state(), (path, route, json) => {
    if (path === `/api/conversations/${THREAD.id}/messages` && route.request().method() === 'POST') {
      posts += 1;
      return json({ error: 'boom' }, 500);
    }
    return undefined;
  });
  await page.goto('/app');
  await chips(page).first().click();
  const bubble = page
    .getByTestId('home-c')
    .locator('[data-testid=chief-bubble][data-delivery=failed]')
    .filter({ hasText: REPLIES[0] });
  await expect(bubble).toBeVisible();
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);
  expect(posts).toBe(1);
  await page.getByTestId('home-c').getByTestId('user-msg-retry').click();
  await expect.poll(() => posts).toBe(2);
});

const OTHER = { ...PROJECT, id: 'proj-2', name: 'landing' };
const OTHER_TURNS: Row[] = [
  { id: 'b1', role: 'user', content: '看一下落地页', createdAt: 2, projectId: OTHER.id },
  { id: 'b2', role: 'assistant', content: '落地页看过了，没有问题。', createdAt: 3, projectId: OTHER.id },
];

function projectState(projectRows: Row[] = TURN): MockState {
  return state({
    projects: [PROJECT, OTHER],
    channels: { [OTHER.id]: OTHER_TURNS, [PROJECT.id]: projectRows },
  });
}

test('suggestions belong to the channel that made them: another project channel does not show them', async ({
  page,
}) => {
  await mockLive(page, projectState());
  await page.goto(`/app?project=${OTHER.id}&chat=1`);
  await expect(page.getByTestId('chief-stream')).toContainText('落地页看过了');
  await expect(page.getByTestId('chief-quick-replies')).toHaveCount(0);
  await page.goto('/app');
  await expect(chips(page)).toHaveText(REPLIES);
});

test("in the owning project's channel the suggestions show and send with that project", async ({ page }) => {
  const bodies: { content?: string; projectId?: string }[] = [];
  const skillCheck: Row = {
    id: 'skill-injection-s1',
    role: 'system',
    content: JSON.stringify({
      kind: 'skill_injection_check',
      level: 'ok',
      reds: [],
      yellows: [],
      injected: [],
      omitted: [],
      unrendered: [],
    }),
    createdAt: 14,
  };
  await mockLive(page, projectState([...TURN, skillCheck]), (path, route) => {
    if (route.request().method() === 'POST' && /\/messages$|\/chief\/threads$/.test(path))
      bodies.push(route.request().postDataJSON() as { content?: string; projectId?: string });
    return undefined;
  });
  await page.goto(`/app?project=${PROJECT.id}&chat=1`);
  await expect(chips(page)).toHaveText(REPLIES);
  await chips(page).nth(1).click();
  await expect.poll(() => bodies.at(-1)).toMatchObject({ content: '先只看 README', projectId: PROJECT.id });
});

test("a pending question from another project channel is not answerable from this channel", async ({
  page,
}) => {
  const question = { ...pendingQuestion, createdAt: 14 };
  await mockLive(page, projectState([...TURN, question]));
  await page.goto(`/app?project=${OTHER.id}&chat=1`);
  await expect(page.getByTestId('chief-stream')).toContainText('落地页看过了');
  await expect(page.getByTestId('chief-question')).toHaveCount(0);
  await page.goto(`/app?project=${PROJECT.id}&chat=1`);
  await expect(page.getByTestId('chief-question')).toBeVisible();
});

test('keeps >= 12px breathing space between quick replies and composer border in a long scrollable thread', async ({
  page,
}) => {
  const longHistory: Row[] = [];
  for (let i = 1; i <= 10; i += 1) {
    longHistory.push(
      { id: `hist-u-${i}`, role: 'user', content: `第 ${i} 轮排查问题：请检查当前日志与配置`, createdAt: i * 2 },
      {
        id: `hist-a-${i}`,
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: `第 ${i} 轮回复：已完成检查，配置项与运行状态均已记录。\n\n- 检查项 A 正常\n- 检查项 B 正常\n- 检查项 C 正常`,
          },
        ],
        createdAt: i * 2 + 1,
      },
    );
  }
  const messages: Row[] = [
    ...longHistory,
    ...TURN.map((row, idx) => ({ ...row, createdAt: 100 + idx })),
  ];
  await page.setViewportSize({ width: 1280, height: 720 });
  await mockLive(page, state({ messages }));
  await page.goto('/app');
  await expect(chips(page)).toHaveText(REPLIES);
  await waitForQuickReplyLayout(page);
  await page.evaluate(() => {
    const vp = document.querySelector<HTMLElement>('[data-testid="chief-body"]');
    if (vp) vp.scrollTop = vp.scrollHeight;
  });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  const group = await page.getByTestId('chief-quick-replies').boundingBox();
  const composerBlock = await page.getByTestId('chief-composer-block').boundingBox();
  expect(group).not.toBeNull();
  expect(composerBlock).not.toBeNull();
  const gap = composerBlock!.y - (group!.y + group!.height);
  expect(gap).toBeGreaterThanOrEqual(12);
});
