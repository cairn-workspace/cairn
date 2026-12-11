import { expect, type Page, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock.js';

const MOTION_OUT_STRONG = 'cubic-bezier(0.23, 1, 0.32, 1)';

// Rex 1.0 sidebar hide and show, default "Snappy" style, from 60 fps recordings on the Mac mini (plan S0c): ms since the
// motion started, share of the travel covered. The two clips disagree by up to 0.2 in their second frame, hence the
// wider early tolerance below.
const REX_LAYOUT_MS = 250;
const REX_LAYOUT_CURVE: [number, number][] = [
  [6.4, 0.166], [8.3, 0.203], [23, 0.359], [25, 0.56], [39.7, 0.672], [41.7, 0.694], [56.4, 0.775], [73, 0.851],
  [75, 0.86], [89.7, 0.901], [91.7, 0.907], [106.4, 0.935], [108.3, 0.94], [123, 0.959], [125, 0.961], [141.7, 0.974],
  [156.4, 0.985], [158.3, 0.983], [173, 0.989], [175, 0.989], [189.7, 0.994], [191.7, 0.994], [206.4, 0.996],
  [208.3, 0.996], [223, 0.998], [241.7, 0.998],
];

// Replays the width transition the click started on `selector` and reads its eased progress every millisecond, so the
// check does not depend on how many frames a loaded runner paints.
async function layoutMotion(page: Page, selector: string) {
  return page.evaluate(async (sel) => {
    // The docked drawer writes its width in the frame after the click, so wait a few frames for the transition.
    let run: CSSTransition | undefined;
    for (let frame = 0; frame < 20 && run === undefined; frame += 1) {
      run = document
        .querySelector(sel)
        ?.getAnimations()
        .find((a): a is CSSTransition => a instanceof CSSTransition && a.transitionProperty === 'width');
      if (run === undefined) await new Promise((r) => requestAnimationFrame(r));
    }
    if (run?.effect == null) return null;
    const { duration, easing } = run.effect.getTiming();
    const ms = Number(duration);
    const replay = new Animation(new KeyframeEffect(null, null, { duration: ms, easing, fill: 'both' }));
    replay.pause();
    const curve: number[] = [];
    for (let t = 0; t <= ms; t += 1) {
      replay.currentTime = t;
      curve.push(replay.effect?.getComputedTiming().progress ?? Number.NaN);
    }
    return { ms, curve };
  }, selector);
}

function expectRexLayoutCurve(motion: { ms: number; curve: number[] } | null, rexMs: number) {
  expect(motion, 'a width transition runs').not.toBeNull();
  if (motion === null) return;
  expect(Math.abs(motion.ms - rexMs)).toBeLessThanOrEqual(17);
  // Settles without overshoot: never past the end, never backwards.
  expect(Math.max(...motion.curve)).toBeLessThanOrEqual(1);
  expect(motion.curve.every((p, i) => i === 0 || p >= (motion.curve[i - 1] ?? 0))).toBe(true);
  // Same shape as Rex's: the drawer's longer move is Rex's curve stretched to its duration (one style for every pane).
  const scale = motion.ms / REX_LAYOUT_MS;
  for (const [t, rex] of REX_LAYOUT_CURVE) {
    const at = Math.min(motion.ms, Math.round(t * scale));
    expect(Math.abs((motion.curve[at] ?? 0) - rex), `${t} ms`).toBeLessThanOrEqual(t < 30 ? 0.13 : 0.05);
  }
}

test.describe('fluid motion system', () => {
  test('V24: the sidebar and the docked drawer move on Rex’s layout curve: 250 ms and 333 ms, settling without overshoot', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/app?scenario=home-c');
    const drawerToggle = page.getByTestId('drawer-toggle');
    await expect(drawerToggle).toBeVisible();
    if ((await drawerToggle.getAttribute('aria-expanded')) !== 'true') {
      await drawerToggle.click();
      await expect(drawerToggle).toHaveAttribute('aria-expanded', 'true');
      await page.waitForTimeout(500);
    }

    await page.getByTestId('sidebar-toggle').click();
    expectRexLayoutCurve(await layoutMotion(page, '.board-sidebar'), 250);
    await page.waitForTimeout(400);
    await page.getByTestId('sidebar-toggle').click();
    expectRexLayoutCurve(await layoutMotion(page, '.board-sidebar'), 250);
    await page.waitForTimeout(400);

    await drawerToggle.click();
    expectRexLayoutCurve(await layoutMotion(page, '[data-slot="docked-panel-slot"]'), 333);
    await page.waitForTimeout(500);
    await drawerToggle.click();
    expectRexLayoutCurve(await layoutMotion(page, '[data-slot="docked-panel-slot"]'), 333);
  });

  test('menus and tooltips appear whole: no enter or exit animation (plan S8)', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/app?scenario=home-c');
    const motion = (el: Element) => [getComputedStyle(el).animationName, getComputedStyle(el).opacity];

    await page.getByTestId('sidebar-search-btn').hover();
    const tooltip = page.locator('[data-slot="tooltip-content"]');
    await expect(tooltip).toBeVisible();
    expect(await tooltip.evaluate(motion)).toEqual(['none', '1']);

    await page.getByTestId('sidebar-place-switcher').click();
    const menu = page.getByTestId('sidebar-place-menu');
    await expect(menu).toBeVisible();
    expect(await menu.evaluate(motion)).toEqual(['none', '1']);
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  });

  test('centered dialogs open smoothly and settings SegmentedRadio glides cleanly', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/app?scenario=providers-fleet');

    await page.getByTestId('sidebar-account').click();
    await page.getByTestId('sidebar-account-feedback').click();
    const feedbackDialog = page.locator('[data-slot="dialog-content"]').first();
    await expect(feedbackDialog).toBeVisible();
    const timing = await feedbackDialog.evaluate((el) => getComputedStyle(el).animationTimingFunction);
    expect(timing).toBe(MOTION_OUT_STRONG);
    await page.keyboard.press('Escape');
    await expect(feedbackDialog).toHaveCount(0);

    await page.getByTestId('sidebar-settings').click();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await expect(dialog).toBeVisible();

    const indicator = dialog.locator('[data-segmented="indicator"]').first();
    if ((await indicator.count()) > 0) {
      const targetRadio = dialog.locator('[role="radio"]').last();
      const beforeX = await indicator.evaluate((el) => getComputedStyle(el).transform);
      await targetRadio.click();
      await expect
        .poll(() => indicator.evaluate((el) => getComputedStyle(el).transform))
        .not.toBe(beforeX);
    }
  });

  test('disclosure collapses cleanly with zero ghost gap and animates back open smoothly', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/app?scenario=sidebar-ref');

    const header = page.getByTestId('project-group-header').filter({ hasText: '客户' });
    await expect(header).toHaveAttribute('aria-expanded', 'true');

    await header.click();
    await expect(header).toHaveAttribute('aria-expanded', 'false');
    // Wait on the fold itself, not a timer: the group's grid reaches zero height once the collapse has run.
    await expect
      .poll(() =>
        header.evaluate(
          (el) => (el.parentElement?.nextElementSibling as HTMLElement | null)?.getBoundingClientRect().height ?? -1,
        ),
      )
      .toBeLessThanOrEqual(0.5);

    const collapsedBox = await header.evaluate((el) => {
      const grid = el.parentElement?.nextElementSibling as HTMLElement | null | undefined;
      if (grid == null) return null;
      return {
        inert: grid.hasAttribute('inert'),
        height: grid.getBoundingClientRect().height,
        timing: getComputedStyle(grid).transitionTimingFunction,
      };
    });
    if (collapsedBox === null) throw new Error('Expected grid element after group header');
    expect(collapsedBox.inert).toBe(true);
    expect(collapsedBox.height).toBeLessThanOrEqual(0.5);
    expect(collapsedBox.timing).toContain(MOTION_OUT_STRONG);

    await header.click();
    await expect(header).toHaveAttribute('aria-expanded', 'true');
    const sawTransition = await page.evaluate(() => {
      return new Promise<boolean>((resolve) => {
        requestAnimationFrame(() => {
          const running = document
            .getAnimations()
            .some(
              (a) =>
                a instanceof CSSTransition &&
                (a.transitionProperty === 'grid-template-rows' ||
                  a.transitionProperty === 'opacity'),
            );
          resolve(running);
        });
      });
    });
    expect(sawTransition).toBe(true);
  });

  test('message toolbar copy swaps Check in cleanly while keeping Button instant (0s)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const now = Date.now();
    await mockLive(page, {
      threads: [THREAD],
      messages: [
        { id: 'u1', role: 'user', content: '检查一下导出状态', createdAt: now - 20_000 },
        { id: 'a1', role: 'assistant', content: '导出已经完成，日志正常。', createdAt: now - 10_000 },
      ],
    });
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/app');

    const reply = page.getByTestId('chief-msg').filter({ hasText: '导出已经完成' });
    await reply.locator('[data-slot="message-bubble"]').hover();
    const copyBtn = reply.locator('[data-slot="message-meta"]').getByTestId('message-copy');
    await expect(copyBtn).toBeVisible();
    await copyBtn.hover();
    await expect(copyBtn).toHaveCSS('transition-duration', '0s');

    const copyIcon = copyBtn.locator('[data-slot="copy-icon"]');
    const checkIcon = copyBtn.locator('[data-slot="check-icon"]');
    await expect(copyIcon).toHaveCount(1);
    await expect(checkIcon).toHaveCount(1);
    await expect(copyIcon).toHaveCSS('opacity', '1');
    await expect(checkIcon).toHaveCSS('opacity', '0');

    await copyBtn.click();
    await expect(copyBtn).toHaveAttribute('data-copied', '');
    await expect(checkIcon).toHaveCSS('opacity', '1');
    await expect(copyIcon).toHaveCSS('opacity', '0');
  });

  test('segmented tabs glide smoothly with --ease-out-strong', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/app?scenario=home-c&pane=made');

    const panel = page.getByRole('complementary', { name: '成果' });
    const indicator = panel.locator('[data-segmented="indicator"]');
    await expect(indicator).toBeVisible();
    const indicatorStyle = await indicator.evaluate((el) => ({
      timing: getComputedStyle(el).transitionTimingFunction,
      leftBefore: getComputedStyle(el).left,
    }));
    expect(indicatorStyle.timing).toContain(MOTION_OUT_STRONG);

    await panel.getByRole('tab', { name: '已归档' }).click();
    // Wait on the indicator itself, not a timer: it leaves its old place once the tab change has painted.
    await expect
      .poll(() => indicator.evaluate((el) => getComputedStyle(el).left))
      .not.toBe(indicatorStyle.leftBefore);
  });

  test('direct-manipulation SidePanel resize tracks 1:1 with smooth rAF intervals', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/app?scenario=home-c&pane=tasks');

    const panel = page.locator('aside.side-panel').first();
    await expect(panel).toBeVisible();
    const handle = panel.getByRole('separator', { name: '调整面板宽度' });
    const box = await handle.boundingBox();
    if (box === null) throw new Error('Expected resize handle bounding box');

    const startX = box.x + box.width / 2;
    const startY = box.y + box.height / 2;

    await page.evaluate(() => {
      const frames: number[] = [];
      (window as unknown as { __motionPerf?: { active: boolean; frames: number[] } }).__motionPerf = {
        active: true,
        frames,
      };
      const tick = (t: number) => {
        const state = (window as unknown as { __motionPerf?: { active: boolean; frames: number[] } })
          .__motionPerf;
        if (!state?.active) return;
        state.frames.push(t);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    await page.mouse.move(startX, startY);
    await page.mouse.down();
    for (let i = 1; i <= 16; i += 1) {
      await page.mouse.move(startX - i * 8, startY);
    }

    const duringDrag = await panel.evaluate((el) => ({
      resizing: el.hasAttribute('data-resizing'),
      varWidth: el.style.getPropertyValue('--side-panel-w'),
    }));
    expect(duringDrag.resizing).toBe(true);
    expect(duringDrag.varWidth).toMatch(/px$/);

    await page.mouse.up();
    const afterDrag = await page.evaluate(() => {
      const perf = (window as unknown as { __motionPerf?: { active: boolean; frames: number[] } })
        .__motionPerf;
      if (perf) perf.active = false;
      const frames = perf?.frames ?? [];
      const deltas: number[] = [];
      for (let i = 1; i < frames.length; i += 1) {
        deltas.push((frames[i] ?? 0) - (frames[i - 1] ?? 0));
      }
      deltas.sort((a, b) => a - b);
      const p95 = deltas.length > 0 ? (deltas[Math.floor(deltas.length * 0.95)] ?? 0) : 0;
      const aside = document.querySelector('aside.side-panel') as HTMLElement | null;
      return {
        resizingAfterUp: aside?.hasAttribute('data-resizing') ?? true,
        deltaCount: deltas.length,
        p95,
      };
    });
    expect(afterDrag.resizingAfterUp).toBe(false);
    expect(afterDrag.deltaCount).toBeGreaterThan(2);
    expect(afterDrag.p95).toBeLessThan(65);
  });

  test('phone tabs glide cleanly at 390px in light & dark with zero horizontal overflow', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto('/app?scenario=home-c');
      await page.evaluate((v) => {
        sessionStorage.clear();
        localStorage.setItem('cairn-theme', v);
      }, scheme);
      await page.reload();

      const indicator = page.locator('[data-slot="phone-tabs-indicator"]');
      await expect(indicator).toBeVisible();
      const before = await indicator.evaluate((el) => ({
        transform: getComputedStyle(el).transform,
        timing: getComputedStyle(el).transitionTimingFunction,
      }));
      expect(before.timing).toBe(MOTION_OUT_STRONG);

      await page.getByRole('link', { name: /任务/ }).click();
      await expect
        .poll(() => indicator.evaluate((el) => getComputedStyle(el).transform))
        .not.toBe(before.transform);

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBe(0);
    }
  });

  test('long transcript scroll runs smoothly without frame stalls', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const now = Date.now();
    const messages = Array.from({ length: 80 }, (_, index) => ({
      id: `m-${index}`,
      role: (index % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `第 ${index + 1} 条长对话消息，用来验证长列表滚动合成帧率与位置稳定性。`,
      createdAt: now - (80 - index) * 5_000,
    }));
    await mockLive(page, { threads: [THREAD], messages });
    await page.goto('/app');
    const scroller = page.getByTestId('chief-stream');
    await expect(scroller).toContainText('第 80 条');

    const stats = await scroller.evaluate(async (el) => {
      const deltas: number[] = [];
      let prev = performance.now();
      for (let step = 0; step < 18; step += 1) {
        el.scrollTop = Math.max(0, el.scrollTop - 160);
        const cur = await new Promise<number>((r) => requestAnimationFrame(r));
        deltas.push(cur - prev);
        prev = cur;
      }
      deltas.sort((a, b) => a - b);
      return {
        p95: deltas[Math.floor(deltas.length * 0.95)] ?? 0,
      };
    });
    expect(stats.p95).toBeLessThan(65);
  });

  test('V24: under reduced motion every transition is instant and the sidebar and drawer move at once', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    // Every element and pseudo-element, so a transition added later without its own guard is caught too.
    const moving = () =>
      page.evaluate(() => {
        const slow = (cs: CSSStyleDeclaration) =>
          cs.transitionProperty !== 'none' &&
          cs.transitionDuration.split(',').some((d) => Number.parseFloat(d) > 0);
        const hits: string[] = [];
        for (const el of document.querySelectorAll('*')) {
          for (const pseudo of [null, '::before', '::after']) {
            const cs = getComputedStyle(el, pseudo);
            if (slow(cs)) hits.push(`${el.tagName.toLowerCase()}${pseudo ?? ''}.${el.className} ${cs.transitionProperty} ${cs.transitionDuration}`);
          }
        }
        return hits;
      });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/app?scenario=home-c');
    await expect(page.locator('[data-slot="phone-tabs-indicator"]')).toBeVisible();
    expect(await moving()).toEqual([]);

    await page.goto('/app?scenario=sidebar-ref');
    await page.getByRole('button', { name: '展开侧边栏' }).click();
    await expect(page.locator('[data-slot="disclosure"]').first()).toHaveCount(1);
    expect(await moving()).toEqual([]);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/app?scenario=home-c');
    await expect(page.getByTestId('drawer-toggle')).toBeVisible();
    const sidebarWidth = () => page.locator('.board-sidebar').evaluate((el) => el.getBoundingClientRect().width);
    const before = await sidebarWidth();
    await page.getByTestId('sidebar-toggle').click();
    expect(await page.locator('.board-sidebar').evaluate((el) => el.getAnimations().length)).toBe(0);
    expect(await sidebarWidth()).not.toBe(before);
    await page.getByTestId('drawer-toggle').click();
    expect(await page.evaluate(() => document.getAnimations().filter((a) => a instanceof CSSTransition).length)).toBe(0);
  });
});
