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
  await expect(
    messageOf(page, 'follow me down').getByTestId('chief-bubble'),
  ).not.toHaveAttribute('data-delivery', 'sending');
  const streamUrl = `/api/conversations/${THREAD.id}/stream`;
  await expect
    .poll(() => page.evaluate((u) => window.__es.some((es) => es.url.includes(u)), streamUrl))
    .toBe(true);
  await landReply(page, history, 'reply landed');
  await expect(home(page).getByText('reply landed')).toBeInViewport();
  await expect(row(page, 'follow me down')).toBeInViewport();
  await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);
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
const realGapToBottom = (page: Page) =>
  viewport(page).evaluate((node) => {
    const spacer = node.querySelector<HTMLElement>('[data-slot="turn-anchor-spacer"]');
    return node.scrollHeight - (spacer?.offsetHeight ?? 0) - node.scrollTop - node.clientHeight;
  });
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
  const createdAt = Math.max(Date.now(), (history.at(-1)?.createdAt ?? 0) + 1);
  const message: Row = { id: `reply-${history.length}`, role: 'assistant', content: text, createdAt };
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
  await expect(
    messageOf(page, 'stay pinned').getByTestId('chief-bubble'),
  ).not.toHaveAttribute('data-delivery', 'sending');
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

test('landed replies keep turn-top anchor until jumping to bottom, then pin subsequent replies', async ({
  page,
}) => {
  const history = await sendAtBottom(page);
  for (let n = 0; n < 8; n++) {
    await landReply(page, history, paragraph(n));
  }
  await expect(row(page, 'stay pinned')).toBeInViewport();
  await expect(row(page, paragraph(0).trim())).toBeInViewport();
  const tool = toolRow(
    'tool-1',
    'todo_write',
    {},
    Math.max(Date.now(), (history.at(-1)?.createdAt ?? 0) + 1),
  );
  history.push(tool);
  await emit(page, { type: 'message', message: tool });
  await landReply(page, history, paragraph(99));
  const jump = home(page).getByTestId('jump-to-latest');
  await expect(jump).toHaveAttribute('data-active', 'true');
  await jump.click();
  await landReply(page, history, paragraph(100));
  await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);
  await expect(jump).toHaveAttribute('data-active', 'false');
  await evidenceShot(page, 'chief-stick-replies.png');
});

test('scrolling up stops following, and the jump button resumes it', async ({ page }) => {
  const history = await sendAtBottom(page);
  await landReply(page, history, paragraph(0));
  await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);

  await viewport(page).hover();
  await page.mouse.wheel(0, -1000);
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
    const reply = messageOf(page, paragraph(0).trim()).getByTestId('chief-reply-bubble').first();
    const box = await reply.boundingBox();
    if (box === null) throw new Error('landed reply is not laid out');
    const x = box.x + 40;
    const y = box.y + 8;
    await touch('touchStart', x, y);
    for (let step = 1; step <= 14; step++) await touch('touchMove', x, y + step * 40);
    await touch('touchEnd');
    await expect.poll(() => realGapToBottom(page)).toBeGreaterThan(100);
    await heightSettled(page);
    const parked = await realGapToBottom(page);
    for (let n = 1; n < 4; n++) await landReply(page, history, paragraph(n));
    await expect.poll(() => realGapToBottom(page)).toBeGreaterThan(parked);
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
      const expectedTopInset = width === 390 ? 120 : 32;
      await home(page).getByTestId('chief-composer-input').fill('Send without jumping');
      await viewport(page).evaluate((node) => {
        const frames: { shown: boolean; copies: number; sending: boolean; top: number | null; opacity: number; dots: number }[] = [];
        const started = performance.now();
        const sample = () => {
          const copies = [...node.querySelectorAll('[data-testid="chief-bubble"]')].filter(
            (bubble) => bubble.textContent === 'Send without jumping',
          );
          const sent = copies[0];
          const nodeRect = node.getBoundingClientRect();
          const sentTop = sent ? Math.round(sent.getBoundingClientRect().top - nodeRect.top) : null;
          frames.push({
            shown: sent !== undefined,
            copies: copies.length,
            sending: sent?.getAttribute('data-delivery') === 'sending',
            top: sentTop,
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
        top: number | null;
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
      const settledIndex = visible.findIndex(
        (frame) => frame.top !== null && Math.abs(frame.top - expectedTopInset) <= 2,
      );
      expect(settledIndex).toBeGreaterThanOrEqual(0);
      const postAnchor = visible.slice(settledIndex).map((frame) => frame.top ?? -1);
      expect(
        postAnchor.every((top) => Math.abs(top - expectedTopInset) <= 2),
      ).toBe(true);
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

for (const { width, colorScheme } of [
  { width: 1440, colorScheme: 'dark' as const },
  { width: 390, colorScheme: 'light' as const },
]) {
  test(`sending stays flicker-free through POST confirmation, streaming, and seg-0 tool seal at ${width}px in ${colorScheme}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme });
    type ThreadShape = typeof THREAD & {
      turnRunning?: boolean;
      turnQueue?: unknown;
      waitingRerun?: string | null;
      activeRun?: { phase: string; tool?: { toolName: string } } | null;
    };
    const messages = historyOf(60);
    let currentThread: ThreadShape = { ...THREAD };
    const state = {
      threads: [currentThread],
      messages: [...messages],
    };
    let postReturned!: () => void;
    const postDone = new Promise<void>((resolve) => {
      postReturned = resolve;
    });
    await mockLive(page, state, (p, route, json) => {
      if (p === `/api/conversations/${THREAD.id}/messages` && route.request().method() === 'POST') {
        return (async () => {
          const body = route.request().postDataJSON() as {
            content: string;
            clientMessageId?: string;
          };
          await new Promise((resolve) => setTimeout(resolve, 140));
          const userMsg = {
            id: 'u-live-1',
            role: 'user',
            content: body.content,
            ...(body.clientMessageId ? { clientMessageId: body.clientMessageId } : {}),
            createdAt: 10_000,
          };
          state.messages = [...state.messages, userMsg];
          currentThread = {
            ...THREAD,
            updatedAt: 10_000,
            activeRun: { phase: 'chief' },
            turnRunning: false,
            turnQueue: null,
            waitingRerun: null,
          };
          state.threads = [currentThread];
          postReturned();
          await json({ thread: currentThread, message: userMsg }, 201);
        })();
      }
      return undefined;
    });

    await page.goto('/app');
    await expect(row(page, 'answer 59')).toBeInViewport();
    await expect
      .poll(() => page.evaluate((u) => window.__es.some((es) => es.url.includes(u)), streamUrl))
      .toBe(true);
    const sentText = '验证发消息全过程无闪烁';
    const input = home(page).getByTestId('chief-composer-input');
    await expect(input).toBeVisible();
    await input.fill(sentText);

    await page.evaluate((textToSend) => {
      type ProbeWindow = Window & {
        __sendProbeMarkSealed?: () => void;
        __sendProbeStop?: () => {
          vanishedSendFrames: number;
          idleOrQueuedFrames: number;
          ghostCount: number;
          replyEnterCount: number;
          sameDotsAcrossDelta: boolean;
          dotsBeforeDeltaSeen: boolean;
          dotsDuringDeltaSeen: boolean;
          activeSamples: number;
        };
      };
      const host = document.querySelector('[data-testid="chief-home"]') ?? document.body;
      let vanishedSendFrames = 0;
      let idleOrQueuedFrames = 0;
      let ghostCount = host.querySelectorAll('[data-slot="typing-morph-ghost"]').length;
      let replyEnterCount = 0;
      let started = false;
      let sealed = false;
      let ended = false;
      let dotsBeforeDelta: Element | null = null;
      let dotsDuringDelta: Element | null = null;
      let sameDotsAcrossDelta = true;
      let activeSamples = 0;
      (window as ProbeWindow).__sendProbeMarkSealed = () => {
        sealed = true;
      };
      const queuedOrIdlePlaceholders = new Set([
        '给 Coordinator 发消息',
        'Message the Coordinator',
        '尚未开始，新消息会排在后面',
        'New messages queue behind it',
      ]);

      const onAnimationStart = (ev: Event) => {
        const anim = ev as AnimationEvent;
        const target = anim.target as Element | null;
        if (
          anim.animationName === 'reply-enter' &&
          target?.closest('[data-testid="typing-dots"]') !== null
        ) {
          replyEnterCount += 1;
        }
      };
      host.addEventListener('animationstart', onAnimationStart, true);

      const observer = new MutationObserver(() => {
        const ghosts = host.querySelectorAll('[data-slot="typing-morph-ghost"]').length;
        if (ghosts > 0) ghostCount += ghosts;
      });
      observer.observe(host, { childList: true, subtree: true });

      let rafId = 0;
      const tick = () => {
        const drafts = (
          host.querySelector('[data-testid="chief-composer-input"]')?.textContent ?? ''
        ).trim();
        const userMatched = Array.from(host.querySelectorAll('[data-testid="chief-msg"]')).some(
          (node) => node.textContent?.includes(textToSend),
        );
        const settled = Array.from(host.querySelectorAll('[data-testid="chief-msg"]')).some((node) =>
          node.textContent?.includes('已完成全部核查'),
        );
        if (!started && drafts.length === 0) started = true;
        if (started && !ended) {
          if (settled) {
            ended = true;
          } else {
            activeSamples += 1;
            if (!userMatched) vanishedSendFrames += 1;
            const sendBtnCount = host.querySelectorAll('[data-testid="chief-composer-send"]').length;
            const stopBtnCount = host.querySelectorAll('[data-testid="chief-composer-stop"]').length;
            const ph =
              host.querySelector('[data-testid="chief-composer-placeholder"]')?.textContent?.trim() ??
              host.querySelector('[data-testid="chief-composer-input"]')?.getAttribute('aria-placeholder')?.trim() ??
              '';
            if (sendBtnCount > 0 || stopBtnCount === 0 || queuedOrIdlePlaceholders.has(ph)) {
              idleOrQueuedFrames += 1;
            }
            const dotsEl = host.querySelector('[data-testid="typing-dots"]');
            const hasStreamText = Array.from(
              host.querySelectorAll('[data-testid="chief-streaming-text"]'),
            ).some((node) => (node.textContent ?? '').trim().length > 0);
            if (!sealed && dotsEl !== null && !hasStreamText) {
              dotsBeforeDelta ??= dotsEl;
            }
            if (!sealed && dotsEl !== null && hasStreamText) {
              dotsDuringDelta ??= dotsEl;
              if (dotsBeforeDelta !== null && dotsEl !== dotsBeforeDelta) {
                sameDotsAcrossDelta = false;
              }
            }
          }
        }
        const ghosts = host.querySelectorAll('[data-slot="typing-morph-ghost"]').length;
        if (ghosts > 0) ghostCount += ghosts;
        if (!ended) rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);

      (window as ProbeWindow).__sendProbeStop = () => {
        ended = true;
        cancelAnimationFrame(rafId);
        observer.disconnect();
        host.removeEventListener('animationstart', onAnimationStart, true);
        return {
          vanishedSendFrames,
          idleOrQueuedFrames,
          ghostCount,
          replyEnterCount,
          sameDotsAcrossDelta,
          dotsBeforeDeltaSeen: dotsBeforeDelta !== null,
          dotsDuringDeltaSeen: dotsDuringDelta !== null,
          activeSamples,
        };
      };
    }, sentText);

    await input.press('Enter');
    await postDone;
    await page.waitForTimeout(80);

    currentThread = {
      ...THREAD,
      updatedAt: 10_005,
      activeRun: { phase: 'chief' },
      turnRunning: true,
      turnQueue: null,
      waitingRerun: null,
    };
    state.threads = [currentThread];
    await page.evaluate(() => {
      window.__es.find((es) => !es.url.includes('/conversations/'))?.emit({ type: 'chief.updated' });
    });
    await emit(page, { type: 'activity', activity: { phase: 'thinking' } });
    await page.waitForTimeout(50);
    await emit(page, { type: 'text_delta', text: '先检查前置状态，' });
    await expect(home(page).getByTestId('chief-streaming-text')).toContainText('先检查前置状态');
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );

    const seg0Msg = {
      id: 'chief-msg-step-live-1-seg-0',
      role: 'assistant',
      content: '先检查前置状态，',
      createdAt: 10_010,
    };
    const toolMsg = {
      id: 't-seg0',
      role: 'assistant',
      content: {
        kind: 'toolcall',
        call: {
          id: 'call-seg0',
          name: 'read_file',
          arguments: { path: 'a.ts' },
          result: { ok: true },
          startedAt: 10_011,
          endedAt: 10_012,
        },
      },
      createdAt: 10_012,
    };
    await page.evaluate(() => {
      (window as Window & { __sendProbeMarkSealed?: () => void }).__sendProbeMarkSealed?.();
    });
    state.messages = [...state.messages, seg0Msg, toolMsg];
    await emit(page, { type: 'message', message: seg0Msg });
    await emit(page, { type: 'message', message: toolMsg });
    await emit(page, { type: 'activity', activity: { phase: 'tool', tool: 'read_file' } });
    await page.waitForTimeout(60);
    await emit(page, { type: 'text_delta', text: '开始汇总结论。' });
    await expect(home(page).getByTestId('chief-streaming-text')).toContainText('开始汇总结论');

    const finalMsg = {
      id: 'a-final',
      role: 'assistant',
      content: '已完成全部核查。',
      createdAt: 10_020,
    };
    state.messages = [...state.messages, finalMsg];
    currentThread = {
      ...THREAD,
      updatedAt: 10_020,
      activeRun: null,
    };
    state.threads = [currentThread];
    await emit(page, { type: 'message', message: finalMsg });
    await emit(page, {
      type: 'step',
      step: {
        id: 'step-live-1',
        buildId: THREAD.id,
        kind: 'chief',
        machineId: null,
        createdAt: 10_000,
        status: 'done',
        checkpointCommit: null,
        skillInjection: null,
      },
    });
    await page.evaluate(() => {
      window.__es.find((es) => !es.url.includes('/conversations/'))?.emit({ type: 'chief.updated' });
    });

    await expect(home(page).getByTestId('typing-dots')).toHaveCount(0);
    await expect(
      home(page).getByTestId('chief-msg').filter({ hasText: '已完成全部核查。' }),
    ).toHaveCount(1);

    const probe = await page.evaluate(() =>
      (window as Window & { __sendProbeStop: () => Record<string, unknown> }).__sendProbeStop(),
    );
    expect(probe.activeSamples).toBeGreaterThan(3);
    expect(probe.vanishedSendFrames).toBe(0);
    expect(probe.idleOrQueuedFrames).toBe(0);
    expect(probe.ghostCount).toBe(0);
    expect(probe.dotsBeforeDeltaSeen).toBe(true);
    expect(probe.dotsDuringDeltaSeen).toBe(true);
    expect(probe.sameDotsAcrossDelta).toBe(true);
    expect(probe.replyEnterCount).toBeLessThanOrEqual(1);
    expect(await viewport(page).evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await evidenceShot(page, `send-no-flicker-${width}-${colorScheme}.png`);
  });
}

const LONG_ANCHOR_REPLY = Array.from(
  { length: 22 },
  (_, n) => `第 ${n} 段：诊断结论与详细步骤说明。${'检查上下文锚定与滚动位置稳定性。'.repeat(2)}`,
).join('\n\n');

for (const { width, colorScheme, expectedTop } of [
  { width: 1440, colorScheme: 'dark' as const, expectedTop: 32 },
  { width: 390, colorScheme: 'light' as const, expectedTop: 120 },
]) {
  test(`Turn-Top Anchor keeps sent message and reply start visible on long reply at ${width}px in ${colorScheme}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme });
    const history = historyOf(60);
    let running = false;
    await mockLive(page, { threads: [THREAD], messages: history }, (path, route, json) => {
      if (path === '/api/teams/t1/chief/threads' && route.request().method() === 'GET')
        return json([{ ...THREAD, activeRun: running ? { phase: 'chief' } : null }]);
      if (path === `/api/conversations/${THREAD.id}/messages` && route.request().method() === 'POST') {
        const sent = route.request().postDataJSON() as { content: string; clientMessageId?: string };
        const message = {
          id: `u-${history.length}`,
          role: 'user',
          content: sent.content,
          ...(sent.clientMessageId ? { clientMessageId: sent.clientMessageId } : {}),
          createdAt: Date.now(),
        };
        history.push(message);
        running = true;
        return json({ thread: { ...THREAD, activeRun: { phase: 'chief' }, turnRunning: true }, message }, 201);
      }
      return undefined;
    });
    await page.goto('/app');
    await expect(row(page, 'answer 59')).toBeInViewport();
    await expect
      .poll(() => page.evaluate((u) => window.__es.some((es) => es.url.includes(u)), streamUrl))
      .toBe(true);

    const input = home(page).getByTestId('chief-composer-input');
    const prompt = '验证长回复不直接弹到最底下';
    await input.fill(prompt);
    await input.press('Enter');

    await expect(row(page, prompt)).toBeInViewport();
    await expect
      .poll(async () =>
        viewport(page).evaluate(
          (vpEl, text) => {
            const rect = vpEl.getBoundingClientRect();
            const bubble = [...vpEl.querySelectorAll<HTMLElement>('[data-testid="chief-bubble"]')].findLast(
              (el) => el.textContent?.includes(text),
            );
            return bubble ? Math.round(bubble.getBoundingClientRect().top - rect.top) : null;
          },
          prompt,
        ),
      )
      .toBeGreaterThanOrEqual(expectedTop - 2);
    await expect
      .poll(async () =>
        viewport(page).evaluate((vpEl) => {
          const rect = vpEl.getBoundingClientRect();
          const bubble = [...vpEl.querySelectorAll<HTMLElement>('[data-testid="chief-bubble"]')].at(-1);
          return bubble ? Math.round(bubble.getBoundingClientRect().top - rect.top) : 999;
        }),
      )
      .toBeLessThanOrEqual(expectedTop + 2);

    await emit(page, { type: 'activity', activity: { phase: 'thinking' } });
    await page.waitForTimeout(80);
    await emit(page, { type: 'text_delta', text: '第 0 段：先定位锚点。' });
    await expect(home(page).getByTestId('chief-streaming-text')).toContainText('第 0 段');

    const replyRow: Row = {
      id: `a-${history.length}`,
      role: 'assistant',
      content: LONG_ANCHOR_REPLY,
      createdAt: Date.now() + 10,
    };
    history.push(replyRow);
    running = false;
    await emit(page, { type: 'message', message: replyRow });
    await emit(page, {
      type: 'step',
      step: {
        id: replyRow.id,
        buildId: THREAD.id,
        kind: 'chief',
        machineId: null,
        createdAt: Date.now(),
        status: 'done',
        checkpointCommit: null,
        skillInjection: null,
      },
    });
    await expect(home(page).getByText('第 0 段', { exact: false })).toBeVisible();
    await expect(home(page).getByText('第 21 段', { exact: false })).not.toBeInViewport();
    const sentTopAfter = await viewport(page).evaluate((vpEl) => {
      const rect = vpEl.getBoundingClientRect();
      const bubble = [...vpEl.querySelectorAll<HTMLElement>('[data-testid="chief-bubble"]')].at(-1);
      return bubble ? Math.round(bubble.getBoundingClientRect().top - rect.top) : -1;
    });
    expect(Math.abs(sentTopAfter - expectedTop)).toBeLessThanOrEqual(2);
    const jump = home(page).getByTestId('jump-to-latest');
    await expect(jump).toHaveAttribute('data-active', 'true');

    await jump.click();
    await expect(home(page).getByText('第 21 段', { exact: false })).toBeInViewport();
    await expect.poll(() => gapToBottom(page)).toBeLessThanOrEqual(2);
    await expect(jump).toHaveAttribute('data-active', 'false');
    expect(await viewport(page).evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  });
}

test('Zero upward UI lift during model wait in long threads', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 844 });
  const longHistory = historyOf(60);
  let longRunning = false;
  await mockLive(page, { threads: [THREAD], messages: longHistory }, (path, route, json) => {
    if (path === '/api/teams/t1/chief/threads' && route.request().method() === 'GET')
      return json([{ ...THREAD, activeRun: longRunning ? { phase: 'chief' } : null }]);
    if (path === `/api/conversations/${THREAD.id}/messages` && route.request().method() === 'POST') {
      const sent = route.request().postDataJSON() as { content: string; clientMessageId?: string };
      const message = {
        id: `u-wait-${longHistory.length}`,
        role: 'user',
        content: sent.content,
        ...(sent.clientMessageId ? { clientMessageId: sent.clientMessageId } : {}),
        createdAt: Date.now(),
      };
      longHistory.push(message);
      longRunning = true;
      return json({ thread: { ...THREAD, activeRun: { phase: 'chief' }, turnRunning: true }, message }, 201);
    }
    return undefined;
  });
  await page.goto('/app');
  await expect(row(page, 'answer 59')).toBeInViewport();
  await expect
    .poll(() => page.evaluate((u) => window.__es.some((es) => es.url.includes(u)), streamUrl))
    .toBe(true);

  const input = home(page).getByTestId('chief-composer-input');
  await input.fill('等待回复期间不能往上提');
  await input.press('Enter');
  await expect
    .poll(() =>
      viewport(page).evaluate((vpEl) => {
        const rect = vpEl.getBoundingClientRect();
        const bubble = [...vpEl.querySelectorAll<HTMLElement>('[data-testid="chief-bubble"]')].at(-1);
        return bubble ? Math.round(bubble.getBoundingClientRect().top - rect.top) : -1;
      }),
    )
    .toBe(32);

  await viewport(page).evaluate((vpEl) => {
    const tops: number[] = [];
    let running = true;
    const sample = () => {
      const rect = vpEl.getBoundingClientRect();
      const bubble = [...vpEl.querySelectorAll<HTMLElement>('[data-testid="chief-bubble"]')].at(-1);
      if (bubble) tops.push(Math.round(bubble.getBoundingClientRect().top - rect.top));
      if (running) requestAnimationFrame(sample);
      else vpEl.setAttribute('data-wait-tops', JSON.stringify(tops));
    };
    (vpEl as HTMLElement & { __stopWaitTrace?: () => void }).__stopWaitTrace = () => {
      running = false;
    };
    requestAnimationFrame(sample);
  });

  await emit(page, { type: 'activity', activity: { phase: 'thinking' } });
  await page.waitForTimeout(80);
  await emit(page, { type: 'text_delta', text: '第 0 段：先定位原因。' });
  await page.waitForTimeout(80);
  const seg0: Row = {
    id: `seg0-${longHistory.length}`,
    role: 'assistant',
    content: '第 0 段：先定位原因。',
    createdAt: Date.now() + 5,
  };
  const finalLong: Row = {
    id: `final-${longHistory.length}`,
    role: 'assistant',
    content: LONG_ANCHOR_REPLY,
    createdAt: Date.now() + 10,
  };
  longHistory.push(seg0, finalLong);
  longRunning = false;
  await emit(page, { type: 'message', message: finalLong });
  await emit(page, {
    type: 'step',
    step: {
      id: finalLong.id,
      buildId: THREAD.id,
      kind: 'chief',
      machineId: null,
      createdAt: Date.now(),
      status: 'done',
      checkpointCommit: null,
      skillInjection: null,
    },
  });
  await expect(home(page).getByText('第 0 段', { exact: false })).toBeVisible();
  await page.waitForTimeout(120);
  await viewport(page).evaluate((vpEl) => {
    (vpEl as HTMLElement & { __stopWaitTrace?: () => void }).__stopWaitTrace?.();
  });
  await expect(viewport(page)).toHaveAttribute('data-wait-tops');
  const longTops = JSON.parse((await viewport(page).getAttribute('data-wait-tops')) ?? '[]') as number[];
  expect(longTops.length).toBeGreaterThan(3);
  expect(Math.max(...longTops.map((top) => Math.abs(top - 32)))).toBeLessThanOrEqual(2);
});

test('Zero upward UI lift during model wait in short threads', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 844 });
  const shortHistory = historyOf(4);
  let shortRunning = false;
  await mockLive(page, { threads: [THREAD], messages: shortHistory }, (path, route, json) => {
    if (path === '/api/teams/t1/chief/threads' && route.request().method() === 'GET')
      return json([{ ...THREAD, activeRun: shortRunning ? { phase: 'chief' } : null }]);
    if (path === `/api/conversations/${THREAD.id}/messages` && route.request().method() === 'POST') {
      const sent = route.request().postDataJSON() as { content: string; clientMessageId?: string };
      const message = {
        id: `u-short-${shortHistory.length}`,
        role: 'user',
        content: sent.content,
        ...(sent.clientMessageId ? { clientMessageId: sent.clientMessageId } : {}),
        createdAt: Date.now(),
      };
      shortHistory.push(message);
      shortRunning = true;
      return json({ thread: { ...THREAD, activeRun: { phase: 'chief' }, turnRunning: true }, message }, 201);
    }
    return undefined;
  });
  await page.goto('/app');
  await expect(row(page, 'answer 3')).toBeInViewport();
  await expect
    .poll(() => page.evaluate((u) => window.__es.some((es) => es.url.includes(u)), streamUrl))
    .toBe(true);
  const firstQuestionTopBefore = await viewport(page).evaluate((vpEl) => {
    const rect = vpEl.getBoundingClientRect();
    const first = vpEl.querySelector<HTMLElement>('[data-testid="chief-bubble"]');
    return first ? Math.round(first.getBoundingClientRect().top - rect.top) : -1;
  });
  const shortInput = home(page).getByTestId('chief-composer-input');
  await shortInput.fill('短对话发消息也不上提');
  await shortInput.press('Enter');
  await expect(row(page, '短对话发消息也不上提')).toBeVisible();
  await expect(
    messageOf(page, '短对话发消息也不上提').getByTestId('chief-bubble'),
  ).not.toHaveAttribute('data-delivery', 'sending');
  await expect
    .poll(() =>
      messageOf(page, '短对话发消息也不上提').evaluate((el) =>
        el.getAnimations().every((a) => a.playState === 'finished'),
      ),
    )
    .toBe(true);
  const firstQuestionTopAfterSend = await viewport(page).evaluate((vpEl) => {
    const rect = vpEl.getBoundingClientRect();
    const first = vpEl.querySelector<HTMLElement>('[data-testid="chief-bubble"]');
    return first ? Math.round(first.getBoundingClientRect().top - rect.top) : -1;
  });
  const sentBubbleTopBefore = await viewport(page).evaluate((vpEl) => {
    const rect = vpEl.getBoundingClientRect();
    const sent = [...vpEl.querySelectorAll<HTMLElement>('[data-testid="chief-bubble"]')].at(-1);
    return sent ? Math.round(sent.getBoundingClientRect().top - rect.top) : -1;
  });
  await emit(page, { type: 'activity', activity: { phase: 'thinking' } });
  await page.waitForTimeout(80);
  const sentBubbleTopWait = await viewport(page).evaluate((vpEl) => {
    const rect = vpEl.getBoundingClientRect();
    const sent = [...vpEl.querySelectorAll<HTMLElement>('[data-testid="chief-bubble"]')].at(-1);
    return sent ? Math.round(sent.getBoundingClientRect().top - rect.top) : -1;
  });
  await emit(page, { type: 'text_delta', text: '正在输出第一段结论。' });
  await page.waitForTimeout(80);
  const sentBubbleTopDelta = await viewport(page).evaluate((vpEl) => {
    const rect = vpEl.getBoundingClientRect();
    const sent = [...vpEl.querySelectorAll<HTMLElement>('[data-testid="chief-bubble"]')].at(-1);
    return sent ? Math.round(sent.getBoundingClientRect().top - rect.top) : -1;
  });
  const firstQuestionTopAfter = await viewport(page).evaluate((vpEl) => {
    const rect = vpEl.getBoundingClientRect();
    const first = vpEl.querySelector<HTMLElement>('[data-testid="chief-bubble"]');
    return first ? Math.round(first.getBoundingClientRect().top - rect.top) : -1;
  });
  expect(Math.abs(firstQuestionTopAfterSend - firstQuestionTopBefore)).toBeLessThanOrEqual(2);
  expect(Math.abs(firstQuestionTopAfter - firstQuestionTopBefore)).toBeLessThanOrEqual(2);
  expect(Math.abs(sentBubbleTopWait - sentBubbleTopBefore)).toBeLessThanOrEqual(2);
  expect(Math.abs(sentBubbleTopDelta - sentBubbleTopBefore)).toBeLessThanOrEqual(2);

  const shortOverflowReply: Row = {
    id: `a-short-${shortHistory.length}`,
    role: 'assistant',
    content: LONG_ANCHOR_REPLY,
    createdAt: Date.now() + 10,
  };
  shortHistory.push(shortOverflowReply);
  shortRunning = false;
  await emit(page, { type: 'message', message: shortOverflowReply });
  await expect(home(page).getByText('第 0 段', { exact: false })).toBeVisible();
  const firstQuestionTopFinal = await viewport(page).evaluate((vpEl) => {
    const rect = vpEl.getBoundingClientRect();
    const first = vpEl.querySelector<HTMLElement>('[data-testid="chief-bubble"]');
    return first ? Math.round(first.getBoundingClientRect().top - rect.top) : -1;
  });
  expect(Math.abs(firstQuestionTopFinal - firstQuestionTopBefore)).toBeLessThanOrEqual(2);
});

test('Scrolled-up 120-message paginated thread stays top-anchored without yankback or overshoot', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 844 });
  const history = historyOf(120);
  let running = false;
  await mockLive(page, { threads: [THREAD], messages: [] }, (path, route, json) => {
    if (path === '/api/teams/t1/chief/threads' && route.request().method() === 'GET')
      return json([{ ...THREAD, activeRun: running ? { phase: 'chief' } : null }]);
    if (path !== `/api/conversations/${THREAD.id}/messages`) return undefined;
    if (route.request().method() === 'POST') {
      const sent = route.request().postDataJSON() as { content: string; clientMessageId?: string };
      const message = {
        id: `u-paginated-${history.length}`,
        role: 'user',
        content: sent.content,
        ...(sent.clientMessageId ? { clientMessageId: sent.clientMessageId } : {}),
        createdAt: Date.now(),
      };
      history.push(message);
      running = true;
      return json({ thread: { ...THREAD, activeRun: { phase: 'chief' }, turnRunning: true }, message }, 201);
    }
    const before = new URL(route.request().url()).searchParams.get('before');
    const end = before === null ? history.length : history.findIndex((entry) => entry.id === before);
    const start = Math.max(0, end - 100);
    return json({
      messages: history.slice(start, end),
      nextCursor: start > 0 ? (history[start]?.id ?? null) : null,
    });
  });
  await page.goto('/app');
  await expect(row(page, 'answer 119')).toBeInViewport();
  await expect
    .poll(() => page.evaluate((u) => window.__es.some((es) => es.url.includes(u)), streamUrl))
    .toBe(true);
  await viewport(page).hover();
  await page.mouse.wheel(0, -1200);
  await expect.poll(() => realGapToBottom(page)).toBeGreaterThan(800);

  const input = home(page).getByTestId('chief-composer-input');
  await input.fill('从长历史翻看处发起新一轮');
  await input.press('Enter');
  await expect
    .poll(async () =>
      viewport(page).evaluate((vpEl) => {
        const rect = vpEl.getBoundingClientRect();
        const bubble = [...vpEl.querySelectorAll<HTMLElement>('[data-testid="chief-bubble"]')].at(-1);
        return bubble ? Math.round(bubble.getBoundingClientRect().top - rect.top) : -1;
      }),
    )
    .toBe(32);

  await page.waitForTimeout(250);
  const replyRow: Row = {
    id: `a-paginated-${history.length}`,
    role: 'assistant',
    content: LONG_ANCHOR_REPLY,
    createdAt: Date.now() + 10,
  };
  history.push(replyRow);
  running = false;
  await emit(page, { type: 'message', message: replyRow });
  await emit(page, {
    type: 'step',
    step: {
      id: replyRow.id,
      buildId: THREAD.id,
      kind: 'chief',
      machineId: null,
      createdAt: Date.now(),
      status: 'done',
      checkpointCommit: null,
      skillInjection: null,
    },
  });
  await expect(home(page).getByText('第 0 段', { exact: false })).toBeInViewport();
  await page.waitForTimeout(150);
  const sentTopAfter = await viewport(page).evaluate((vpEl) => {
    const rect = vpEl.getBoundingClientRect();
    const bubble = [...vpEl.querySelectorAll<HTMLElement>('[data-testid="chief-bubble"]')].at(-1);
    return bubble ? Math.round(bubble.getBoundingClientRect().top - rect.top) : -1;
  });
  expect(Math.abs(sentTopAfter - 32)).toBeLessThanOrEqual(2);
  await expect(home(page).getByTestId('jump-to-latest')).toHaveAttribute('data-active', 'true');
});

test('User upward wheel scroll interrupts turn anchor smoothly without backward jump', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 844 });
  const history = historyOf(60);
  let running = false;
  await mockLive(page, { threads: [THREAD], messages: history }, (path, route, json) => {
    if (path === '/api/teams/t1/chief/threads' && route.request().method() === 'GET')
      return json([{ ...THREAD, activeRun: running ? { phase: 'chief' } : null }]);
    if (path === `/api/conversations/${THREAD.id}/messages` && route.request().method() === 'POST') {
      const sent = route.request().postDataJSON() as { content: string; clientMessageId?: string };
      const message = {
        id: `u-interrupt-${history.length}`,
        role: 'user',
        content: sent.content,
        ...(sent.clientMessageId ? { clientMessageId: sent.clientMessageId } : {}),
        createdAt: Date.now(),
      };
      history.push(message);
      running = true;
      return json({ thread: { ...THREAD, activeRun: { phase: 'chief' }, turnRunning: true }, message }, 201);
    }
    return undefined;
  });
  await page.goto('/app');
  await expect(row(page, 'answer 59')).toBeInViewport();
  await expect
    .poll(() => page.evaluate((u) => window.__es.some((es) => es.url.includes(u)), streamUrl))
    .toBe(true);

  const input = home(page).getByTestId('chief-composer-input');
  await input.fill('测试向上滚轮顺滑打断锚点');
  await input.press('Enter');
  await expect
    .poll(() =>
      viewport(page).evaluate((vpEl) => {
        const rect = vpEl.getBoundingClientRect();
        const bubble = [...vpEl.querySelectorAll<HTMLElement>('[data-testid="chief-bubble"]')].at(-1);
        return bubble ? Math.round(bubble.getBoundingClientRect().top - rect.top) : -1;
      }),
    )
    .toBe(32);

  await viewport(page).hover();
  await page.mouse.wheel(0, -400);
  await heightSettled(page);
  const sentTopAfterWheel = await viewport(page).evaluate((vpEl) => {
    const rect = vpEl.getBoundingClientRect();
    const bubble = [...vpEl.querySelectorAll<HTMLElement>('[data-testid="chief-bubble"]')].at(-1);
    return bubble ? Math.round(bubble.getBoundingClientRect().top - rect.top) : -1;
  });
  expect(sentTopAfterWheel).toBeGreaterThan(250);

  const replyRow: Row = {
    id: `a-interrupt-${history.length}`,
    role: 'assistant',
    content: LONG_ANCHOR_REPLY,
    createdAt: Date.now() + 10,
  };
  history.push(replyRow);
  running = false;
  await emit(page, { type: 'message', message: replyRow });
  await page.waitForTimeout(150);
  const sentTopAfterReply = await viewport(page).evaluate((vpEl) => {
    const rect = vpEl.getBoundingClientRect();
    const bubble = [...vpEl.querySelectorAll<HTMLElement>('[data-testid="chief-bubble"]')].at(-1);
    return bubble ? Math.round(bubble.getBoundingClientRect().top - rect.top) : -1;
  });
  expect(Math.abs(sentTopAfterReply - sentTopAfterWheel)).toBeLessThanOrEqual(4);
});
