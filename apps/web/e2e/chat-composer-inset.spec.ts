import { expect, type Page, test } from '@playwright/test';
import { type MockState, mockLive, type Row, THREAD } from './chief-home-mock';
import { evidenceShot } from './evidence';

const STREAM = `/api/conversations/${THREAD.id}/stream`;
const REPLY = '你想测试什么？可以试着问我一个问题，或让我查执行机、技能、任务状态。';
const LONG_REPLY = Array.from({ length: 24 }, (_, n) => `第 ${n} 段 ${'流式文字 '.repeat(18)}`).join(
  '\n\n',
);

const history = (total: number): Row[] =>
  Array.from({ length: total }, (_, i) => ({
    id: `h-${String(i).padStart(4, '0')}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: i % 2 === 0 ? `question ${i}` : `answer ${i}`,
    createdAt: 1_000 + i,
  }));

type Surface = { name: string; scope: (page: Page) => ReturnType<Page['locator']> };

const SURFACES: Surface[] = [
  { name: 'home', scope: (page) => page.getByTestId('home-c') },
];

const VIEWPORTS = [
  { name: 'desktop 1440x900', width: 1440, height: 900 },
  { name: 'mobile 375x812', width: 375, height: 812 },
];

async function open(page: Page, surface: Surface, activeAfterSend = false) {
  const state: MockState = { threads: [THREAD], messages: history(30) };
  let running = false;
  await mockLive(page, state, (path, route, json) => {
    if (path === '/api/teams/t1/chief/threads' && route.request().method() === 'GET')
      return json([{ ...THREAD, activeRun: running ? { phase: 'chief' } : null }]);
    if (path === `/api/conversations/${THREAD.id}/messages` && route.request().method() === 'POST') {
      const sent = route.request().postDataJSON() as { content: string; clientMessageId?: string };
      running = activeAfterSend;
      const message: Row = {
        id: `n${state.messages.length + 1}`,
        role: 'user',
        content: sent.content,
        createdAt: Date.now(),
        ...(sent.clientMessageId ? { clientMessageId: sent.clientMessageId } : {}),
      };
      state.messages = [...state.messages, message];
      return json({ thread: { ...THREAD, activeRun: running ? { phase: 'chief' } : null }, message }, 201);
    }
    return undefined;
  });
  await page.route('**/api/uploads/grant', (route) =>
    route.fulfill({
      json: { uploadUrl: '/api/uploads', grant: 'g1', key: 't1/att-1.txt', attachmentId: 'att-1' },
    }),
  );
  await page.route('**/api/uploads/upload', (route) =>
    route.fulfill({ json: { id: 'x', key: 'x', sizeBytes: 3 } }),
  );
  await page.goto('/app');
  const scope = surface.scope(page);
  await expect(scope.getByTestId('chief-body')).toBeVisible();
  await expect(scope.getByText('answer 29', { exact: true })).toBeAttached();
  return { state, scope };
}

async function send(page: Page, scope: ReturnType<Surface['scope']>) {
  const input = scope.getByTestId('chief-composer-input');
  await input.fill('测试');
  await input.press('Enter');
  const sentBubble = scope.getByTestId('chief-bubble').filter({ hasText: '测试' });
  await expect(sentBubble).toBeVisible();
  await expect(sentBubble).not.toHaveAttribute('data-delivery', 'sending');
  await expect
    .poll(() => page.evaluate((u) => window.__es.some((es) => es.url.includes(u)), STREAM))
    .toBe(true);
}

async function sendAndReply(
  page: Page,
  scope: ReturnType<Surface['scope']>,
  state: MockState,
  reply: string,
) {
  await send(page, scope);
  const row: Row = { id: 'reply-1', role: 'assistant', content: reply, createdAt: Date.now() + 10 };
  state.messages = [...state.messages, row];
  await page.evaluate(
    ([u, message]) =>
      window.__es.find((es) => es.url.includes(u as string))?.emit({ type: 'message', message }),
    [STREAM, row] as const,
  );
}

async function clearance(page: Page, scope: ReturnType<Surface['scope']>) {
  return scope.evaluate((root) => {
    const messages = root.querySelectorAll('[data-testid="chief-msg"]');
    const last = messages[messages.length - 1];
    const composer = root.querySelector('.chief-composer');
    const body = root.querySelector('[data-testid="chief-body"]');
    if (!last || !composer || !body) throw new Error('chat surfaces missing');
    const fade = Number.parseFloat(getComputedStyle(body as HTMLElement).getPropertyValue('--scroll-fade-bottom')) || 0;
    const next = composer;
    return {
      room: next.getBoundingClientRect().top - fade - last.getBoundingClientRect().bottom,
      gap: body.scrollHeight - body.scrollTop - body.clientHeight,
    };
  });
}

async function expectClear(page: Page, scope: ReturnType<Surface['scope']>) {
  const spacerPresent = await scope.evaluate((root) => {
    const spacer = root.querySelector<HTMLElement>('[data-slot="turn-anchor-spacer"]');
    return (spacer?.offsetHeight ?? 0) > 0;
  });
  if (spacerPresent) {
    const body = scope.getByTestId('chief-body');
    await body.hover();
    await page.mouse.wheel(0, -1200);
    const jump = scope.getByTestId('jump-to-latest');
    await expect(jump).toHaveAttribute('data-active', 'true');
    await jump.click();
  }
  await expect.poll(async () => (await clearance(page, scope)).gap).toBeLessThanOrEqual(2);
  await expect.poll(async () => (await clearance(page, scope)).room).toBeGreaterThanOrEqual(0);
  await expect.poll(async () => (await clearance(page, scope)).room).toBeLessThanOrEqual(40);
}

for (const viewport of VIEWPORTS) {
  for (const surface of SURFACES) {
    test.describe(`${surface.name} at ${viewport.name}`, () => {
      test.use({ viewport: { width: viewport.width, height: viewport.height } });

      test('the reply after a send sits fully above the composer fade', async ({ page }) => {
        const { state, scope } = await open(page, surface);
        await sendAndReply(page, scope, state, REPLY);
        await expect(scope.getByText(REPLY, { exact: true })).toBeVisible();
        await evidenceShot(page, `inset-${surface.name}-${viewport.width}-reply.png`);
        await expectClear(page, scope);
      });

      test('a five-line draft keeps the reply above the composer fade', async ({ page }) => {
        const { state, scope } = await open(page, surface);
        await sendAndReply(page, scope, state, REPLY);
        await expect(scope.getByText(REPLY, { exact: true })).toBeVisible();
        const input = scope.getByTestId('chief-composer-input');
        await input.fill(['一', '二', '三', '四', '五'].join('\n'));
        await evidenceShot(page, `inset-${surface.name}-${viewport.width}-five-lines.png`);
        await expectClear(page, scope);
      });

      test('an attachment chip keeps the reply above the composer fade', async ({ page }) => {
        const { state, scope } = await open(page, surface);
        await sendAndReply(page, scope, state, REPLY);
        await expect(scope.getByText(REPLY, { exact: true })).toBeVisible();
        await scope
          .locator('input[type="file"]')
          .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('abc') });
        await expect(scope.getByTestId('composer-attachments')).toBeVisible();
        await evidenceShot(page, `inset-${surface.name}-${viewport.width}-attachment.png`);
        await expectClear(page, scope);
      });

      test('a long landed reply keeps the reply start above the composer fade and ends clear after jumping', async ({
        page,
      }) => {
        const { state, scope } = await open(page, surface, true);
        await send(page, scope);
        const row: Row = { id: 'reply-long', role: 'assistant', content: LONG_REPLY, createdAt: Date.now() + 10 };
        state.messages = [...state.messages, row];
        await page.evaluate(
          ([u, message]) =>
            window.__es.find((es) => es.url.includes(u as string))?.emit({ type: 'message', message }),
          [STREAM, row] as const,
        );
        await expect(scope.getByText('第 0 段', { exact: false })).toBeInViewport();
        await expect(scope.getByText('第 23 段', { exact: false })).not.toBeInViewport();
        const jump = scope.getByTestId('jump-to-latest');
        await expect(jump).toHaveAttribute('data-active', 'true');
        await jump.click();
        await expect(scope.getByText('第 23 段', { exact: false })).toBeVisible();
        await expectClear(page, scope);
      });
    });
  }
}

const MASK_CASES = [
  { name: '1440x900 at DPR 1', width: 1440, height: 900, dpr: 1 },
  { name: '1440x900 at DPR 2', width: 1440, height: 900, dpr: 2 },
  { name: '1600x1000 at DPR 2', width: 1600, height: 1000, dpr: 2 },
];

for (const mask of MASK_CASES) {
  for (const surface of SURFACES) {
    test.describe(`mask on ${surface.name} at ${mask.name}`, () => {
      test.use({
        viewport: { width: mask.width, height: mask.height },
        deviceScaleFactor: mask.dpr,
      });

      test('C50: the list fades softly at both edges and shares the composer column', async ({ page }) => {
        const { state, scope } = await open(page, surface);
        await sendAndReply(page, scope, state, REPLY);
        await expect(scope.getByText(REPLY, { exact: true })).toBeVisible();
        const body = scope.getByTestId('chief-body');
        await body.evaluate((node) => {
          const content = node.querySelector('[data-testid="chief-stream"]') as HTMLElement;
          content.style.paddingBottom = '600px';
        });
        const edge = scope.locator('[data-slot="scroll-edge-fade"]');
        await body.evaluate((node) => {
          node.scrollTop = 0;
        });
        await expect.poll(() => edge.evaluate((node) => getComputedStyle(node).opacity)).toBe('0');
        await body.evaluate((node) => {
          node.scrollTop = 300;
        });
        await expect.poll(() => edge.evaluate((node) => getComputedStyle(node).opacity)).toBe('1');
        const read = await scope.evaluate((root) => {
          const body = root.querySelector('[data-testid="chief-body"]') as HTMLElement;
          const edge = root.querySelector('[data-slot="scroll-edge-fade"]') as HTMLElement;
          const column = root.querySelector('[data-testid="chief-msg"]');
          const composer = root.querySelector('.chief-composer');
          if (!column || !composer) throw new Error('chat surfaces missing');
          const c = column.getBoundingClientRect();
          const k = composer.getBoundingClientRect();
          const b = body.getBoundingClientRect();
          const e = edge.getBoundingClientRect();
          return {
            bodyMask: getComputedStyle(body).maskImage,
            edge: getComputedStyle(edge).backgroundImage,
            edgeBox: [e.top - b.top, e.height, e.left - b.left, b.right - e.right],
            bodyBottomPastComposer: b.bottom - k.bottom,
            left: Math.abs(c.left - k.left),
            right: Math.abs(c.right - k.right),
          };
        });
        expect(read.bodyMask).toBe('none');
        expect(read.edge).toContain('linear-gradient');
        // The list starts under the pane header, so nothing hides behind it: the fade starts at the list's top.
        expect(read.edgeBox).toEqual([0, 24, 0, 0]);
        expect(read.bodyBottomPastComposer).toBeGreaterThanOrEqual(-1);
        expect(read.left).toBeLessThan(1);
        expect(read.right).toBeLessThan(1);
      });
    });
  }
}
