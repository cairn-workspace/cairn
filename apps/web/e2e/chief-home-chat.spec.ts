import { expect, test } from '@playwright/test';
import { HISTORY, mockLive, type Row, THREAD } from './chief-home-mock';
import { evidenceShot } from './evidence';
import { expectNoReplySteps, pressOpenCoordinator } from './helpers.js';
import { expectDraft } from './plain-field';

test.describe('home is one continuous Coordinator chat (T1)', () => {
  test('a fresh home shows a greeting bubble with starter replies, the composer, and no floating Coordinator', async ({
    page,
  }) => {
    await mockLive(page, { threads: [], messages: [] });
    await page.goto('/app');
    const home = page.getByTestId('home-c');
    const stream = home.getByTestId('chief-stream');
    await expect(stream).toContainText('ian。你想让我做什么？');
    await expect(home.getByTestId('chief-quick-reply')).toHaveText(['做个计划', '接一个仓库', '接着最近的活']);
    await expect(home.getByTestId('chief-composer-input')).toBeVisible();
    await expect(page.locator('.chief-fab')).toHaveCount(0);
    await expect(page.getByRole('complementary', { name: 'Coordinator' })).toHaveCount(0);
    const composer = await home.getByTestId('chief-composer-block').boundingBox();
    const greeting = await stream.getByText('ian。你想让我做什么？').boundingBox();
    const viewport = page.viewportSize();
    expect(composer && greeting && viewport).toBeTruthy();
    if (composer && greeting && viewport) {
      expect(composer.y + composer.height).toBeGreaterThan(viewport.height - 40);
      expect(greeting.y).toBeLessThan(composer.y);
    }
    const input = home.getByTestId('chief-composer-input');
    await input.focus();
    await expect(input).not.toHaveCSS('box-shadow', /0px 0px 0px 3px/);
    await evidenceShot(page, 'home-hero.png');
  });

  test('the first send moves the composer to the bottom and the message joins the chat', async ({
    page,
  }) => {
    const sent = await mockLive(page, { threads: [], messages: [] });
    await page.goto('/app');
    const input = page.getByTestId('home-c').getByTestId('chief-composer-input');
    await input.fill('看板拖完卡片计数不对');
    await input.press('Enter');
    await expect.poll(() => sent).toEqual(['看板拖完卡片计数不对']);
    const home = page.getByTestId('home-c');
    await expect(home.getByTestId('chief-stream')).toContainText('看板拖完卡片计数不对');
    await expect(home.getByTestId('chief-stream')).not.toContainText('你想让我做什么？');
    await expect(home.getByTestId('chief-quick-reply')).toHaveCount(0);
    const block = home.getByTestId('chief-composer-block');
    await expect(block).toBeVisible();
    const viewport = page.viewportSize();
    expect(viewport).not.toBeNull();
    await expect
      .poll(async () => {
        const composer = await block.boundingBox();
        return composer === null ? null : composer.y + composer.height;
      })
      .toBeGreaterThan((viewport?.height ?? 0) - 40);
  });

  test('a leading slash is plain text: no command menu opens and /clear is sent as typed', async ({
    page,
  }) => {
    const sent = await mockLive(page, { threads: [], messages: [] });
    await page.goto('/app');
    const input = page.getByTestId('home-c').getByTestId('chief-composer-input');
    await input.click();
    await page.keyboard.type('/clear');
    await expect(page.getByRole('listbox')).toHaveCount(0);
    await expect(input).not.toHaveAttribute('aria-expanded');
    await input.press('Enter');
    await expect.poll(() => sent).toEqual(['/clear']);
  });

  test('the first send from home never brings the loading skeleton back, even when the messages arrive late', async ({
    page,
  }) => {
    const state = { threads: [] as (typeof THREAD)[], messages: [] as Row[] };
    await mockLive(page, state, (path, route, json) => {
      if (path !== `/api/conversations/${THREAD.id}/messages` || route.request().method() !== 'GET')
        return undefined;
      return new Promise<void>((resolve) =>
        setTimeout(() => void json({ messages: state.messages }).then(resolve), 400),
      );
    });
    await page.goto('/app');
    await expect(page.getByTestId('home-c').getByTestId('chief-stream')).toContainText('你想让我做什么？');
    await page.evaluate(() => {
      (window as unknown as { skeletonSeen: number }).skeletonSeen = 0;
      new MutationObserver(() => {
        if (document.querySelector('[data-testid="conversation-skeleton"]') !== null)
          (window as unknown as { skeletonSeen: number }).skeletonSeen += 1;
      }).observe(document.body, { childList: true, subtree: true });
    });
    const input = page.getByTestId('home-c').getByTestId('chief-composer-input');
    await input.fill('看板拖完卡片计数不对');
    await input.press('Enter');
    await expect(page.getByTestId('home-c').getByTestId('chief-stream')).toContainText(
      '看板拖完卡片计数不对',
    );
    expect(
      await page.evaluate(() => (window as unknown as { skeletonSeen: number }).skeletonSeen),
    ).toBe(0);
  });

  test('a first send that is refused stays in the chat as not sent and leaves the box empty', async ({ page }) => {
    const sent = await mockLive(page, { threads: [], messages: [], rejectSend: true });
    await page.goto('/app');
    const input = page.getByTestId('home-c').getByTestId('chief-composer-input');
    await input.fill('看板拖完卡片计数不对');
    await input.press('Enter');
    await expect.poll(() => sent).toEqual(['看板拖完卡片计数不对']);
    await expect(
      page
        .getByTestId('home-c')
        .locator('[data-testid=chief-bubble][data-delivery=failed]')
        .filter({ hasText: '看板拖完卡片计数不对' }),
    ).toBeVisible();
    await expect(page.getByTestId('home-c').getByTestId('user-msg-retry')).toHaveText('未发送 · 重试');
    await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);
    await expectDraft(input).toBe('');
  });

  test('a reply names its task as a live task word, a hand-off row and no steps view; reload keeps it', async ({
    page,
  }) => {
    await mockLive(page, { threads: [THREAD], messages: HISTORY });
    await page.goto('/app');
    const stream = page.getByTestId('home-c').getByTestId('chief-stream');
    const word = stream.locator('a[data-slot="task-mention"]').first();
    await expect(word).toHaveAttribute('data-phase', 'building');
    await expect(word.locator('[data-slot="task-mention-status"]')).toHaveText('运行中');
    await expect(word).toHaveAccessibleName(/运行中/);
    const handoff = stream.getByTestId('chief-handoff');
    await expect(handoff).toContainText('已转给任务');
    await expect(handoff).toContainText('修复看板拖拽后计数不刷新');
    await expect(handoff).not.toContainText('#9');
    const reply = stream.getByTestId('chief-reply').first();
    const replyLook = await reply.evaluate((el) => {
      const surface = el.querySelector('[data-slot="message-bubble"]') ?? el;
      return {
        fill: getComputedStyle(surface).backgroundColor,
        left: surface.getBoundingClientRect().left,
      };
    });
    const handoffLine = await handoff.evaluate((el) => ({
      fill: getComputedStyle(el).backgroundColor,
      left: el.getBoundingClientRect().left,
      rule: getComputedStyle(el, '::before').content,
      chips: el.querySelectorAll('a[data-slot="task-mention"]').length,
    }));
    expect(handoffLine).toEqual({ ...replyLook, rule: 'none', chips: 1 });
    await expect(handoff.getByRole('link', { name: '修复看板拖拽后计数不刷新' })).toHaveAttribute('data-phase', 'building');
    await expect(stream.getByTestId('chief-turn-tools')).toHaveCount(0);
    await expectNoReplySteps(page, stream.getByTestId('chief-msg').filter({ hasText: '已经补给它了' }));
    await evidenceShot(page, 'home-chat.png');
    await page.reload();
    await expect(page.getByTestId('home-c').getByTestId('chief-stream')).toContainText(
      '已经补给它了',
    );
    await page.getByTestId('home-c').locator('a[data-slot="task-mention"]').first().click();
    await expect(page).toHaveURL(/[?&]task=todo-1/);
  });

  test('cmd+J on home focuses the home composer', async ({ page }) => {
    await mockLive(page, { threads: [THREAD], messages: HISTORY });
    await page.goto('/app');
    await expect(page.getByTestId('home-c').getByTestId('chief-stream')).toBeVisible();
    await page.keyboard.press('ControlOrMeta+j');
    await expect(page.getByTestId('home-c').getByTestId('chief-composer-input')).toBeFocused();
  });

  test('a page other than home has no Coordinator; cmd+J navigates to it', async ({ page }) => {
    await mockLive(page, { threads: [THREAD], messages: HISTORY });
    await page.goto('/app/machines/authorize');
    await expect(page.getByRole('region', { name: '授权执行机' })).toBeVisible();
    await expect(page.getByTestId('home-c')).toHaveCount(0);
    await expect(page.getByTestId('chief-composer-input')).toHaveCount(0);
    await pressOpenCoordinator(page);
    await expect(page).toHaveURL(/\/app$/);
    await expect(page.getByTestId('home-c').getByTestId('chief-stream')).toContainText(
      '已经补给它了',
    );
  });

  test('phone width: the chat fills the screen and the composer stays on screen', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockLive(page, { threads: [THREAD], messages: HISTORY });
    await page.goto('/app');
    const composer = page.getByTestId('home-c').locator('.chief-composer');
    await expect(composer).toBeInViewport();
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(width).toBeLessThanOrEqual(390);
    await evidenceShot(page, 'home-chat-phone.png');
  });

  test('switching from a project back to the Coordinator lands at the newest message', async ({
    page,
  }) => {
    const minute = 60_000;
    const long = '这一段写得足够长，好让整段对话超过一屏。'.repeat(6);
    const projectTurns: Row[] = Array.from({ length: 8 }, (_, i) => [
      { id: `pu${i}`, role: 'user', content: `cairn 第 ${i} 问`, createdAt: (1 + i * 2) * minute, projectId: 'proj-1' },
      { id: `pa${i}`, role: 'assistant', content: `cairn 第 ${i} 答。\n\n${long}`, createdAt: (2 + i * 2) * minute },
    ]).flat();
    const coordinatorTurns: Row[] = Array.from({ length: 30 }, (_, i) => [
      { id: `u${i}`, role: 'user', content: `第 ${i} 个问题`, createdAt: (20 + i * 2) * minute, projectId: null },
      {
        id: `a${i}`,
        role: 'assistant',
        content: `第 ${i} 个回答。\n\n${long}`,
        createdAt: (21 + i * 2) * minute,
      },
    ]).flat();
    await mockLive(page, {
      threads: [THREAD],
      messages: coordinatorTurns,
      channels: { 'proj-1': projectTurns },
    });
    await page.goto('/app');
    const sidebar = page.locator('[data-slot="sidebar-nav-row"], [data-slot="sidebar-project-row"]');
    const newest = page.getByTestId('chief-stream').getByText('第 29 个回答');
    await expect(newest).toBeInViewport();
    await sidebar.filter({ hasText: 'cairn' }).click();
    await expect(page.getByTestId('chief-stream').getByText('cairn 第 7 答')).toBeInViewport();
    await page.getByTestId('chief-body').hover();
    await page.mouse.wheel(0, -400);
    await expect(page.getByTestId('jump-to-latest')).toHaveAttribute('data-active', 'true');
    await sidebar.filter({ hasText: 'Coordinator' }).click();
    await expect(newest).toBeInViewport();
    await expect(page.getByTestId('jump-to-latest')).toHaveAttribute('data-active', 'false');
  });

  test('renders the main Coordinator history even when it carries failed orchestration and a background side thread exists', async ({
    page,
  }) => {
    const bgThread = {
      ...THREAD,
      id: 'chief-background-chief-u1-t1-scope',
      title: 'Background summaries',
      projectId: null,
      createdAt: THREAD.createdAt + 100,
    };
    const mainWithFailedOrch = {
      ...THREAD,
      projectId: null,
      orchestration: { todoId: 'todo-295', state: 'failed' as const, error: null },
    };
    await mockLive(
      page,
      { threads: [bgThread, mainWithFailedOrch], messages: HISTORY },
      (p, _route, json) => {
        if (p === `/api/conversations/${bgThread.id}/messages`) {
          return json({
            messages: [
              { id: 'bg-msg', role: 'assistant', content: '{"edits":[]}', createdAt: 99 },
            ],
          });
        }
        return undefined;
      },
    );
    await page.goto('/app');
    const stream = page.getByTestId('home-c').getByTestId('chief-stream');
    await expect(stream).toContainText('看板拖完卡片计数不对，修一下');
    await expect(stream).not.toContainText('{"edits":[]}');
  });
});
