import { expect, test } from '@playwright/test';
import { HISTORY, mockLive, THREAD } from './chief-home-mock';
import { evidenceShot } from './evidence';
import { expectDraft } from './plain-field';

const LAST_REPLY = '这条和 #9 是同一处，已经补给它了。';
const LAST_WIRE = `<!-- reply source=m6 -->\n> ${LAST_REPLY}`;

test.describe('a staged or queued quote keeps its source', () => {
  test('withdrawing a held quoted message restores the quote, and resending carries it', async ({
    page,
  }) => {
    const wire = `${LAST_WIRE}\n\n补完记得跑一下 e2e`;
    const state = {
      threads: [{ ...THREAD, pending: [{ messageId: 'q1', state: 'held' }] }],
      messages: [...HISTORY, { id: 'q1', role: 'user', content: wire, createdAt: 30 }],
    };
    const sent = await mockLive(page, state, (path, route, json) => {
      if (path !== `/api/teams/t1/chief/threads/${THREAD.id}/messages/q1`) return undefined;
      if (route.request().method() !== 'DELETE') return undefined;
      state.threads = [{ ...THREAD, pending: [] }];
      state.messages = state.messages.filter((row) => row.id !== 'q1');
      return json({ ok: true });
    });
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    const held = home.getByTestId('chief-queued-message');
    await expect(held).toHaveCount(1);
    await expect(held).toContainText('补完记得跑一下 e2e');
    await expect(held).not.toContainText('<!--');
    await held.getByRole('button', { name: '撤回' }).click();
    await expect(page.getByTestId('composer-quote-text')).toHaveText(LAST_REPLY);
    await expect(page.getByTestId('composer-quote-reply')).toHaveText('补完记得跑一下 e2e');
    const input = home.getByTestId('chief-composer-input');
    await expectDraft(input).toBe('');
    await input.press('Enter');
    await expect.poll(() => sent.at(-1)).toBe(wire);
  });

  test('a quoted message with a screenshot shows the screenshot as a file and brings it back as an attachment', async ({
    page,
  }) => {
    const wire = `${LAST_WIRE}\n\n![shot.png](attachment:team-files/att-shot.png)\n补完记得跑一下 e2e`;
    const state = {
      threads: [{ ...THREAD, pending: [{ messageId: 'q1', state: 'held' }] }],
      messages: [
        ...HISTORY,
        { id: 'q0', role: 'user', content: wire, createdAt: 29 },
        { id: 'q1', role: 'user', content: wire, createdAt: 30 },
      ],
    };
    await mockLive(page, state, (path, route, json) => {
      if (path.startsWith('/api/attachments/')) return route.fulfill({ status: 404, body: '' });
      if (path !== `/api/teams/t1/chief/threads/${THREAD.id}/messages/q1`) return undefined;
      if (route.request().method() !== 'DELETE') return undefined;
      state.threads = [{ ...THREAD, pending: [] }];
      state.messages = state.messages.filter((row) => row.id !== 'q1');
      return json({ ok: true });
    });
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    const bubble = home.getByTestId('chief-bubble').filter({ hasText: '补完记得跑一下 e2e' }).first();
    await expect(bubble.getByTestId('reply-quote-answer')).toHaveText('补完记得跑一下 e2e');
    await expect(home.getByTestId('chief-sent-attachments')).toHaveCount(1);
    await expect(home.getByTestId('chief-stream')).not.toContainText('attachment:');
    await home.getByTestId('chief-queued-message').getByRole('button', { name: '撤回' }).click();
    await expect(page.getByTestId('composer-quote-reply')).toHaveText('补完记得跑一下 e2e');
    await expect(home.getByTestId('composer-attachments')).toHaveCount(1);
    await expectDraft(home.getByTestId('chief-composer-input')).toBe('');
  });
});

test.describe('many staged quotes', () => {
  const blocks = Array.from(
    { length: 10 },
    (_, n) =>
      `<!-- reply source=m6 lines=1 -->\n> 第 ${n + 1} 段：${'很长的一句引用内容，'.repeat(6)}\n\n第 ${n + 1} 条回复`,
  );
  const wire = `${blocks.join('\n')}\n\n整体没问题`;

  for (const width of [1440, 390]) {
    test(`at ${width}px a withdrawn message with ten quotes restores them as items that scroll inside the card`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      const state = {
        threads: [{ ...THREAD, pending: [{ messageId: 'q1', state: 'held' }] }],
        messages: [...HISTORY, { id: 'q1', role: 'user', content: wire, createdAt: 30 }],
      };
      const sent = await mockLive(page, state, (path, route, json) => {
        if (path !== `/api/teams/t1/chief/threads/${THREAD.id}/messages/q1`) return undefined;
        if (route.request().method() !== 'DELETE') return undefined;
        state.threads = [{ ...THREAD, pending: [] }];
        state.messages = state.messages.filter((row) => row.id !== 'q1');
        return json({ ok: true });
      });
      await page.goto('/app');
      const home = page.getByTestId('home-c');
      const input = home.getByTestId('chief-composer-input');
      await input.fill('先写的草稿');
      await home.getByTestId('chief-queued-message').getByRole('button', { name: '撤回' }).click();
      const list = page.getByTestId('composer-quotes');
      await expect(list.getByTestId('composer-quote')).toHaveCount(10);
      await expectDraft(input).toBe('先写的草稿\n整体没问题');
      await expect(input).toBeInViewport();
      const box = await list.evaluate((el) => ({
        scrolls: el.scrollHeight > el.clientHeight,
        height: el.getBoundingClientRect().height,
        overflowX: el.scrollWidth > el.clientWidth,
      }));
      expect(box.scrolls).toBe(true);
      expect(box.height).toBeLessThanOrEqual(160);
      expect(box.overflowX).toBe(false);
      await evidenceShot(page, `quotes-many-${width}.png`);
      await input.fill('整体没问题');
      await input.press('Enter');
      await expect.poll(() => sent.at(-1)).toBe(wire);
    });
  }
});
