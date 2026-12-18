import { expect, type Locator, type Page, test } from '@playwright/test';
import { mockLive, type Row, THREAD, toolRow } from './chief-home-mock';
import { evidenceJson, evidenceShot } from './evidence';

const historyOf = (total: number): Row[] =>
  Array.from({ length: total }, (_, i) => ({
    id: `h-${String(i).padStart(4, '0')}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: i % 2 === 0 ? `question ${i}` : `answer ${i}`,
    createdAt: 1_000 + i,
  }));

const newestPages: { lastId: string | undefined; delivered: boolean }[] = [];

async function mockSlowSend(page: Page, total = 250): Promise<Row[]> {
  const history = historyOf(total);
  newestPages.length = 0;
  let running = false;
  await mockLive(page, { threads: [THREAD], messages: [] }, (path, route, json) => {
    if (path === '/api/teams/t1/chief/threads' && route.request().method() === 'GET')
      return json([{ ...THREAD, activeRun: running ? { phase: 'chief' } : null }]);
    if (path !== `/api/conversations/${THREAD.id}/messages`) return undefined;
    if (route.request().method() === 'POST') {
      const sent = route.request().postDataJSON() as { content: string; clientMessageId: string };
      const message: Row = {
        id: `s-${history.length}`,
        role: 'user',
        content: sent.content,
        createdAt: Date.now(),
      };
      return new Promise<void>((resolve) => {
        setTimeout(() => {
          history.push(message);
          running = true;
          for (const ev of [
            { type: 'message', message, clientMessageId: sent.clientMessageId },
            { type: 'step', step: { id: message.id, status: 'claimed' } },
          ])
            emit(page, ev).catch(() => undefined);
        }, 100);
        setTimeout(() => {
          void json({ thread: THREAD, message }, 201).then(resolve);
        }, 300);
      });
    }
    const before = new URL(route.request().url()).searchParams.get('before');
    const end = before === null ? history.length : history.findIndex((row) => row.id === before);
    const start = Math.max(0, end - 100);
    const served = { lastId: history[end - 1]?.id, delivered: false };
    if (before === null) newestPages.push(served);
    return json({
      messages: history.slice(start, end),
      nextCursor: start > 0 ? (history[start]?.id ?? null) : null,
    }).then(() => {
      served.delivered = true;
    });
  });
  return history;
}

const home = (page: Page) => page.getByTestId('home-c');
const viewport = (page: Page) => home(page).getByTestId('chief-body');
const row = (page: Page, text: string) =>
  home(page).getByTestId('chief-stream').getByText(text, { exact: true });
const opacityOf = (locator: Locator) =>
  locator.evaluate((node) => Number(getComputedStyle(node).opacity));
const messageOf = (page: Page, text: string) =>
  home(page)
    .getByTestId('chief-msg')
    .filter({ has: page.getByText(text, { exact: true }) });

test('C18: a sent message scrolls into view even when the reader was scrolled up', async ({ page }) => {
  const history = await mockSlowSend(page);
  await page.goto('/app');
  await expect(row(page, 'answer 249')).toBeInViewport();
  await viewport(page).hover();
  await page.mouse.wheel(0, -700);
  await expect.poll(() => gapToBottom(page)).toBeGreaterThan(300);
  await expect(row(page, 'answer 249')).not.toBeInViewport();

  const input = home(page).getByTestId('chief-composer-input');
  await input.fill('follow me down');
  await input.press('Enter');

  await expect(row(page, 'follow me down')).toBeInViewport();
  const streamUrl = `/api/conversations/${THREAD.id}/stream`;
  await expect
    .poll(() => page.evaluate((u) => window.__es.some((es) => es.url.includes(u)), streamUrl))
    .toBe(true);
  await landReply(page, history, 'reply landed');
  await expect(home(page).getByText('reply landed')).toBeInViewport();
  await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);
  await expect(row(page, 'follow me down')).toBeInViewport();
  await messageOf(page, 'follow me down')
    .locator('[data-slot="message-meta"]')
    .getByTestId('message-copy')
    .focus();
  await expect
    .poll(() => opacityOf(messageOf(page, 'follow me down').locator('[data-slot="message-meta"]')))
    .toBe(1);
  await evidenceShot(page, 'chief-follow-send.png');
});

test('messages show their actions on hover, including the newest reply', async ({
  page,
}) => {
  await mockSlowSend(page, 6);
  await page.goto('/app');
  await viewport(page).evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await page.mouse.move(0, 0);
  await expect(row(page, 'answer 5')).toBeInViewport();

  const newestFoot = messageOf(page, 'answer 5').locator('[data-slot="message-meta"]');
  const olderFoot = messageOf(page, 'answer 3').locator('[data-slot="message-meta"]');
  const olderUserTools = messageOf(page, 'question 4').locator('[data-slot="message-meta"]');

  await expect.poll(() => opacityOf(newestFoot)).toBe(0);
  await expect.poll(() => opacityOf(olderFoot)).toBe(0);
  await expect.poll(() => opacityOf(olderUserTools)).toBe(0);

  await messageOf(page, 'answer 3').getByTestId('chief-reply').hover();
  await expect.poll(() => opacityOf(olderFoot)).toBe(1);
  await messageOf(page, 'question 4').getByTestId('chief-bubble').hover();
  await expect.poll(() => opacityOf(olderUserTools)).toBe(1);
  await messageOf(page, 'answer 5').getByTestId('chief-reply').hover();
  await expect.poll(() => opacityOf(newestFoot)).toBe(1);
});

const gapToBottom = (page: Page) =>
  viewport(page).evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
const readerTopRow = (page: Page) =>
  viewport(page).evaluate((body) => {
    const top = body.getBoundingClientRect().top;
    const first = [...body.querySelectorAll<HTMLElement>('[data-message-id]')].find(
      (row) => row.getBoundingClientRect().bottom > top,
    );
    return first === undefined
      ? null
      : { id: first.dataset.messageId, offset: Math.round(first.getBoundingClientRect().top - top) };
  });
const heightSettled = (page: Page) =>
  viewport(page).evaluate(
    (node) =>
      new Promise<void>((resolve) => {
        let last = -1;
        let still = 0;
        const tick = () => {
          still = node.scrollHeight === last ? still + 1 : 0;
          last = node.scrollHeight;
          if (still >= 3) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
  );
const streamUrl = `/api/conversations/${THREAD.id}/stream`;
const emit = (page: Page, ev: unknown) =>
  page.evaluate(
    ([u, e]) => window.__es.find((es) => es.url.includes(u as string))?.emit(e),
    [streamUrl, ev] as const,
  );
const paragraph = (n: number) => `line ${n} ${'reply words '.repeat(14)}`;

async function landReply(page: Page, history: Row[], text: string) {
  const message: Row = { id: `reply-${history.length}`, role: 'assistant', content: text, createdAt: 10_000 + history.length };
  history.push(message);
  await emit(page, { type: 'message', message });
}

async function sendAtBottom(page: Page) {
  const history = await mockSlowSend(page);
  await page.goto('/app');
  await expect(row(page, 'answer 249')).toBeInViewport();
  const input = home(page).getByTestId('chief-composer-input');
  await input.fill('stay pinned');
  await input.press('Enter');
  await expect(row(page, 'stay pinned')).toBeInViewport();
  await expect
    .poll(() => page.evaluate((u) => window.__es.some((es) => es.url.includes(u)), streamUrl))
    .toBe(true);
  return history;
}

test('the typing dots after a send are visible without scrolling', async ({ page }) => {
  await sendAtBottom(page);
  await emit(page, { type: 'activity', activity: { phase: 'starting' } });
  const status = home(page).getByTestId('typing-dots');
  await expect(status).toBeInViewport({ ratio: 1 });
  await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);
  await evidenceShot(page, 'chief-stick-status.png');
});

test('landed replies and a tool row stay pinned while the reader is at the bottom', async ({
  page,
}) => {
  const history = await sendAtBottom(page);
  for (let n = 0; n < 6; n++) {
    await landReply(page, history, paragraph(n));
    await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);
  }
  const tool = toolRow('tool-1', 'todo_write', {}, 5_000);
  history.push(tool);
  await emit(page, { type: 'message', message: tool });
  await landReply(page, history, paragraph(99));
  await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);
  await expect(home(page).getByTestId('jump-to-latest')).toHaveAttribute('data-active', 'false');
  await evidenceShot(page, 'chief-stick-replies.png');
});

test('scrolling up stops following, and the jump button resumes it', async ({ page }) => {
  const history = await sendAtBottom(page);
  await landReply(page, history, paragraph(0));
  await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);

  await viewport(page).hover();
  await page.mouse.wheel(0, -700);
  await expect.poll(() => gapToBottom(page)).toBeGreaterThan(300);
  await heightSettled(page);
  const parked = await gapToBottom(page);
  for (let n = 1; n < 4; n++) await landReply(page, history, paragraph(n));
  await expect.poll(() => gapToBottom(page)).toBeGreaterThan(parked);
  const jump = home(page).getByTestId('jump-to-latest');
  await expect(jump).toHaveAttribute('data-active', 'true');

  await jump.click();
  await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);
  await landReply(page, history, paragraph(4));
  await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);
  await expect(jump).toHaveAttribute('data-active', 'false');

  await viewport(page).hover();
  await page.mouse.wheel(0, -700);
  await expect.poll(() => gapToBottom(page)).toBeGreaterThan(300);
  await heightSettled(page);
  const parkedAfterJump = await gapToBottom(page);
  await landReply(page, history, paragraph(5));
  await expect.poll(() => gapToBottom(page)).toBeGreaterThan(parkedAfterJump);
  await expect(jump).toHaveAttribute('data-active', 'true');
});

test.describe('touch', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('a drag back into history that starts on a reply stops following', async ({ page }) => {
    const history = await sendAtBottom(page);
    await landReply(page, history, paragraph(0));
    await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: string, x = 0, y = 0) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: type === 'touchEnd' ? [] : [{ x, y }],
      });
    const pinned = await row(page, 'stay pinned').boundingBox();
    if (pinned === null) throw new Error('the sent message is not laid out');
    await touch('touchStart', pinned.x + 10, pinned.y + pinned.height / 2);
    await touch('touchEnd');
    const reply = messageOf(page, 'answer 249').getByTestId('chief-reply-bubble').first();
    const box = await reply.boundingBox();
    if (box === null) throw new Error('answer 249 is not laid out');
    const x = box.x + 40;
    const y = box.y + 8;
    await touch('touchStart', x, y);
    for (let step = 1; step <= 10; step++) await touch('touchMove', x, y + step * 30);
    await touch('touchEnd');
    await expect.poll(() => gapToBottom(page)).toBeGreaterThan(100);
    await heightSettled(page);
    const parked = await gapToBottom(page);
    for (let n = 1; n < 4; n++) await landReply(page, history, paragraph(n));
    await expect.poll(() => gapToBottom(page)).toBeGreaterThan(parked);
    await expect(home(page).getByTestId('jump-to-latest')).toHaveAttribute('data-active', 'true');
  });
});

test('a scroll up that lands after a reply row re-renders stays where the reader put it', async ({
  page,
}) => {
  const history = await sendAtBottom(page);
  await landReply(page, history, paragraph(0));
  await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);

  const race: Row = {
    id: `reply-${history.length}`,
    role: 'assistant',
    content: paragraph(1),
    createdAt: 10_000 + history.length,
  };
  history.push(race);
  await viewport(page).evaluate(
    (node, [u, message]) => {
      node.dispatchEvent(new WheelEvent('wheel', { deltaY: -700, bubbles: true }));
      window.__es.find((es) => es.url.includes(u))?.emit({ type: 'message', message });
    },
    [streamUrl, race] as const,
  );
  await expect(row(page, paragraph(1).trim())).toBeVisible();
  await heightSettled(page);
  await viewport(page).evaluate((node) => {
    node.scrollTop -= 700;
    node.dispatchEvent(new Event('scroll'));
  });
  await expect.poll(() => gapToBottom(page)).toBeGreaterThan(300);
  await heightSettled(page);
  const parked = await gapToBottom(page);
  const reading = await readerTopRow(page);
  const lastId = `reply-${history.length + 2}`;
  for (let n = 2; n < 5; n++) await landReply(page, history, paragraph(n));
  await expect
    .poll(() => newestPages.some((served) => served.lastId === lastId && served.delivered))
    .toBe(true);
  await heightSettled(page);
  await expect.poll(() => readerTopRow(page)).toEqual(reading);
  await expect.poll(() => gapToBottom(page)).toBeGreaterThan(parked);
  await expect(home(page).getByTestId('jump-to-latest')).toHaveAttribute('data-active', 'true');
});

for (const activation of ['click', 'Enter', 'Space', 'reduced-motion', 'phone-light'] as const) {
  test(`jump to latest is instant with ${activation} through a long lazy history`, async ({
    page,
  }) => {
    if (activation === 'reduced-motion') await page.emulateMedia({ reducedMotion: 'reduce' });
    if (activation === 'phone-light') {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: 'light' });
    }
    const history = historyOf(100);
    for (const [index, message] of history.entries()) {
      message.content = `${index === 99 ? 'Latest delivery report' : `Delivery review ${index}`}\n\n${'The deployment checks passed and the change is ready for review. '.repeat((index % 7) + 1)}`;
    }
    await mockLive(page, { threads: [THREAD], messages: history });
    await page.goto('/app');
    const body = viewport(page);
    const jump = home(page).getByTestId('jump-to-latest');
    await expect(row(page, 'Latest delivery report')).toBeAttached();
    await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);
    await expect
      .poll(async () => {
        await body.evaluate((node) => {
          node.dispatchEvent(new WheelEvent('wheel', { deltaY: -700, bubbles: true }));
          node.scrollTop = 0;
        });
        return row(page, 'Delivery review 0').count();
      })
      .toBe(1);
    if (activation === 'phone-light') {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    }
    await body.evaluate((node) => {
      node.dispatchEvent(new WheelEvent('wheel', { deltaY: -700, bubbles: true }));
      node.scrollTop = 0;
    });
    await expect(jump).toHaveAttribute('data-active', 'true');
    await body.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );
    await body.evaluate((node) => {
      for (const item of node.querySelectorAll<HTMLElement>(
        '[data-slot="message-scroller-item"]',
      )) {
        item.style.contentVisibility = 'auto';
      }
    });
    expect(await body.evaluate((node) => node.scrollHeight / node.clientHeight)).toBeGreaterThan(5);
    expect(
      await body
        .locator('[data-slot="message-scroller-item"]')
        .first()
        .evaluate((node) => getComputedStyle(node).contentVisibility),
    ).toBe('auto');
    await jump.hover();
    // The face is its fill plus the press veil, which the shared press rule paints as a background-image (plan D7).
    const resting = await jump.evaluate((node) => ({
      property: getComputedStyle(node).transitionProperty,
      duration: getComputedStyle(node).transitionDuration,
      background: `${getComputedStyle(node).backgroundColor} ${getComputedStyle(node).backgroundImage}`,
    }));
    await jump.evaluate((button) => {
      button.addEventListener(
        'click',
        () => {
          const started = performance.now();
          const root = button.closest('[data-slot="message-scroller"]');
          const viewport = root?.querySelector('[data-slot="message-scroller-viewport"]');
          if (!(viewport instanceof HTMLElement)) throw new Error('Missing conversation viewport');
          const frames: { t: number; top: number; gap: number; opacity: number }[] = [];
          const sample = () => {
            const t = performance.now() - started;
            frames.push({
              t: Math.round(t * 10) / 10,
              top: Math.round(viewport.scrollTop),
              gap: Math.round(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight),
              opacity: Number(getComputedStyle(button).opacity),
            });
            if (t < 500) return requestAnimationFrame(sample);
            const latest = [...viewport.querySelectorAll('[data-slot="message-scroller-item"]')].at(
              -1,
            );
            const bounds = viewport.getBoundingClientRect();
            const rect = latest?.getBoundingClientRect();
            button.setAttribute(
              'data-jump-measurement',
              JSON.stringify({
                frames,
                latestVisible:
                  rect != null && rect.bottom <= bounds.bottom + 2 && rect.bottom > bounds.top,
              }),
            );
          };
          requestAnimationFrame(sample);
        },
        { once: true },
      );
    });
    if (activation === 'Enter' || activation === 'Space') {
      await jump.focus();
      await jump.press(activation === 'Space' ? 'Space' : 'Enter');
    } else {
      await page.mouse.down();
      const pressed = await jump.evaluate((node) => ({
        duration: getComputedStyle(node).transitionDuration,
        background: `${getComputedStyle(node).backgroundColor} ${getComputedStyle(node).backgroundImage}`,
      }));
      expect.soft(pressed.duration).toBe('0s');
      expect.soft(pressed.background).not.toBe(resting.background);
      await page.mouse.up();
    }
    await jump.evaluate(async (node) => {
      while (!node.hasAttribute('data-jump-measurement')) {
        await new Promise(requestAnimationFrame);
      }
    });
    const measurement = JSON.parse((await jump.getAttribute('data-jump-measurement')) ?? '{}') as {
      frames: { t: number; top: number; gap: number; opacity: number }[];
      latestVisible: boolean;
    };
    if (activation === 'click') {
      await evidenceShot(page, `${process.env.JUMP_EVIDENCE_PHASE ?? 'after'}-window-end.png`);
    }
    await evidenceJson(
      `${process.env.JUMP_EVIDENCE_PHASE ?? 'after'}-frames-${activation}.json`,
      measurement.frames,
    );
    const landed = measurement.frames.findIndex((frame) => frame.gap <= 2);
    const hidden = measurement.frames.findIndex((frame) => frame.opacity === 0);
    expect(landed).toBeGreaterThanOrEqual(0);
    expect(measurement.frames.slice(landed).every((frame) => frame.gap <= 2)).toBe(true);
    expect(hidden).toBeGreaterThanOrEqual(0);
    if (activation === 'phone-light') {
      expect(landed).toBeLessThanOrEqual(1);
      expect(hidden).toBeLessThanOrEqual(1);
    } else {
      expect(measurement.frames[landed]?.t).toBeLessThanOrEqual(150);
      expect(measurement.frames[hidden]?.t).toBeLessThanOrEqual(150);
    }
    expect(measurement.latestVisible).toBe(true);
    expect(resting.property === 'none' || resting.duration.split(',').every((v) => parseFloat(v) === 0)).toBe(true);
    await page.waitForTimeout(250);
    await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);
    await expect(jump).toHaveAttribute('data-active', 'false');
    expect(await body.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  });
}

for (const reduced of [false, true]) {
  test(`a sent message rises in over 160ms, history rows do not (reduced motion: ${reduced})`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
    await mockSlowSend(page, 6);
    await page.goto('/app');
    await expect(row(page, 'answer 5')).toBeVisible();
    const animationOf = (text: string) =>
      messageOf(page, text).evaluate((node) => {
        const style = getComputedStyle(node);
        return { name: style.animationName, duration: style.animationDuration };
      });
    expect((await animationOf('question 4')).name).toBe('none');
    const input = home(page).getByTestId('chief-composer-input');
    await input.fill('rise in');
    await input.press('Enter');
    await expect(row(page, 'rise in')).toBeVisible();
    const shown = await animationOf('rise in');
    if (reduced) expect(shown.name).toBe('none');
    else expect(shown).toEqual({ name: 'message-enter', duration: '0.16s' });
  });
}

for (const width of [1440, 390]) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`a cold send stays measured through confirmation at ${width}px in ${colorScheme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await mockSlowSend(page);
      await page.goto('/app');
      await expect(row(page, 'answer 249')).toBeInViewport();
      await page.reload();
      await expect(row(page, 'answer 249')).toBeInViewport();
      await home(page).getByTestId('chief-composer-input').fill('Send without jumping');
      await viewport(page).evaluate((node) => {
        const frames: { shown: boolean; copies: number; sending: boolean; gap: number; opacity: number; dots: number }[] = [];
        const started = performance.now();
        const sample = () => {
          const copies = [...node.querySelectorAll('[data-testid="chief-bubble"]')].filter(
            (bubble) => bubble.textContent === 'Send without jumping',
          );
          const sent = copies[0];
          const newest = node.querySelector('[data-testid="chief-virtual-rows"]')?.lastElementChild;
          frames.push({
            shown: sent !== undefined,
            copies: copies.length,
            sending: sent?.getAttribute('data-delivery') === 'sending',
            gap:
              newest === null || newest === undefined
                ? 0
                : node.getBoundingClientRect().bottom -
                  parseFloat(getComputedStyle(node).paddingBottom) -
                  newest.getBoundingClientRect().bottom,
            opacity: Number(getComputedStyle(node).opacity),
            dots: node.querySelectorAll('[data-testid="typing-dots"]').length,
          });
          if (performance.now() - started < 1200) requestAnimationFrame(sample);
          else node.setAttribute('data-send-frames', JSON.stringify(frames));
        };
        requestAnimationFrame(sample);
      });
      await home(page).getByTestId('chief-composer-input').press('Enter');
      await expect(viewport(page)).toHaveAttribute('data-send-frames');
      const frames = JSON.parse((await viewport(page).getAttribute('data-send-frames')) ?? '[]') as {
        shown: boolean;
        copies: number;
        sending: boolean;
        gap: number;
        opacity: number;
        dots: number;
      }[];
      await evidenceJson(`send-motion-${width}-${colorScheme}.json`, frames);
      const firstShown = frames.findIndex((frame) => frame.shown);
      expect(firstShown).toBeGreaterThanOrEqual(0);
      const visible = frames.slice(firstShown);
      expect(visible.some((frame) => frame.sending)).toBe(true);
      expect(visible.some((frame) => !frame.sending)).toBe(true);
      expect(visible.every((frame) => frame.shown && frame.copies === 1 && frame.opacity === 1)).toBe(true);
      expect(Math.max(...visible.map((frame) => Math.abs(frame.gap)))).toBeLessThanOrEqual(2);
      const typing = frames.findIndex((frame) => frame.dots > 0);
      expect(typing).toBeGreaterThanOrEqual(0);
      expect(frames.slice(typing).every((frame) => frame.dots > 0)).toBe(true);
      await expect(row(page, 'Send without jumping')).toBeInViewport();
      await expect(home(page).getByTestId('typing-dots')).toBeInViewport();
      expect(await viewport(page).evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      await evidenceShot(page, `send-motion-${width}-${colorScheme}.png`);
    });
  }
}

for (const width of [1440, 390]) {
  test(`a settled reply retires typing after missed completion events at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme: width === 390 ? 'light' : 'dark' });
    await page.clock.install();
    const history = [{ id: 'question', role: 'user', content: 'Test the reply', createdAt: Date.now() }];
    const answer = { id: 'answer', role: 'assistant', content: 'The reply is working.', createdAt: Date.now() + 1 };
    let running = true;
    await mockLive(page, { threads: [THREAD], messages: history }, (path, route, json) => {
      if (path === '/api/teams/t1/chief/threads')
        return json([{ ...THREAD, activeRun: running ? { phase: 'chief' } : null }]);
      if (path === `/api/conversations/${THREAD.id}/messages`)
        return json({ messages: running ? history : [...history, answer], activeRun: running ? { phase: 'chief' } : null, nextCursor: null });
      return undefined;
    });
    await page.goto('/app');
    await expect(row(page, 'Test the reply')).toBeVisible();
    await expect.poll(() => page.evaluate((u) => window.__es.some((es) => es.url.includes(u)), streamUrl)).toBe(true);
    await emit(page, { type: 'text_delta', text: answer.content });
    await expect(home(page).getByTestId('chief-streaming-text')).toContainText(answer.content);
    await expect(row(page, answer.content)).toHaveCount(1);
    running = false;
    for (let i = 0; i < 4; i++) {
      await emit(page, { type: 'ping' });
      await page.clock.fastForward(5_000);
    }
    await expect(row(page, answer.content)).toHaveCount(1);
    await expect(home(page).getByTestId('typing-dots')).toHaveCount(0);
    expect(await viewport(page).evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await evidenceShot(page, `settled-reply-${width}.png`);
  });
}
