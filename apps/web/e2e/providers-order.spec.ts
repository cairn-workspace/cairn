import { expect, type Page, test } from '@playwright/test';
import { mockLive } from './chief-home-mock';

// The subscription vendors sit above the API key rows; a taller window keeps the dragged rows on screen.
test.use({ viewport: { width: 1440, height: 1000 } });

const provider = (id: string, label: string, models = [{ id: 'glm', name: 'glm' }]) => ({
  id,
  providerId: label,
  label,
  kind: 'custom',
  baseUrl: 'http://127.0.0.1:8798/v1',
  api: 'openai-completions',
  models,
});

const PROVIDERS = [
  provider('p-c', 'r3-gateway'),
  provider('p-a', 'workbuddy'),
  provider('p-b', 'anthropic-max'),
];

const leadNames = (page: Page) =>
  page
    .locator('[data-testid="provider-list-lead"] [data-testid="provider-instance"]')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-instance-id')));

const names = (page: Page) =>
  page
    .locator('[data-testid="provider-instance"][data-instance-id^="provider:"]')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-instance-id')));

async function waitForKeyboardDragReady(page: Page) {
  await expect(page.locator('[id^="DndLiveRegion-"]', { hasText: '移到第' })).toHaveCount(1);
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
}

function mount(
  page: Page,
  saved: string[][],
  failSave = false,
  options?: {
    providers?: ReturnType<typeof provider>[];
    initialOrder?: string[] | null;
  },
) {
  let order: string[] | null = options?.initialOrder ?? null;
  return mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    if (path === '/api/teams/t1/model-sources') return json({ sources: [] });
    if (path === '/api/teams/t1/providers')
      return json({ presets: [], providers: options?.providers ?? PROVIDERS, order });
    if (path === '/api/teams/t1/provider-order' && route.request().method() === 'PUT') {
      const body = route.request().postDataJSON() as { order: string[] };
      saved.push(body.order);
      if (failSave) return route.fulfill({ status: 500, body: '{"error":"boom"}' });
      order = body.order;
      return json({ order });
    }
    return undefined;
  });
}

const DEFAULT = ['provider:p-c', 'provider:p-a', 'provider:p-b'];

test('dragging a provider row moves it and the order survives a reload', async ({ page }) => {
  const saved: string[][] = [];
  await mount(page, saved);
  await page.goto('/app/resources/providers');
  await expect.poll(() => names(page)).toEqual(DEFAULT);

  const target = await page.locator('[data-instance-id="provider:p-c"]').boundingBox();
  const from = await page.locator('[data-instance-id="provider:p-b"]').boundingBox();
  if (target === null || from === null) throw new Error('rows not laid out');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 400, target.y - 300, { steps: 12 });
  const held = await page.locator('[data-instance-id="provider:p-b"]').boundingBox();
  expect(held?.x ?? 0, 'the dragged row stays in its column').toBeCloseTo(from.x, 0);
  expect(held?.y ?? 0, 'the dragged row stops at the top of the list').toBeCloseTo(target.y, 0);
  await page.mouse.up();

  const moved = ['provider:p-b', 'provider:p-c', 'provider:p-a'];
  await expect.poll(() => names(page)).toEqual(moved);
  expect(saved).toEqual([moved]);
  await page.reload();
  await expect.poll(() => names(page)).toEqual(moved);
});

test('small pointer jitter at a row boundary does not reverse the displaced row', async ({ page }) => {
  const saved: string[][] = [];
  await mount(page, saved);
  await page.goto('/app/resources/providers');
  await expect.poll(() => names(page)).toEqual(DEFAULT);

  await page.evaluate(() => {
    const target = window as unknown as {
      __dragOrderSamples: { firstTransform: string }[];
      __dragOrderRecording: boolean;
    };
    target.__dragOrderSamples = [];
    target.__dragOrderRecording = true;
    const tick = () => {
      if (!target.__dragOrderRecording) return;
      const first = document.querySelector('[data-instance-id="provider:p-c"]');
      target.__dragOrderSamples.push({
        firstTransform: first instanceof HTMLElement ? first.style.transform : '',
      });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  const first = await page.locator('[data-instance-id="provider:p-c"]').boundingBox();
  const second = await page.locator('[data-instance-id="provider:p-a"]').boundingBox();
  const dragged = await page.locator('[data-instance-id="provider:p-b"]').boundingBox();
  if (first === null || second === null || dragged === null) throw new Error('rows not laid out');
  const x = dragged.x + dragged.width / 2;
  const grabY = dragged.y + dragged.height / 2;
  const firstCenter = first.y + first.height / 2;
  const secondCenter = second.y + second.height / 2;
  const boundaryY = (firstCenter + secondCenter) / 2;

  await page.mouse.move(x, grabY);
  await page.mouse.down();
  for (let i = 0; i <= 16; i++) {
    await page.mouse.move(x, grabY + ((boundaryY - 6 - grabY) * i) / 16, { steps: 1 });
    await page.waitForTimeout(12);
  }
  await page.mouse.move(x, boundaryY, { steps: 1 });
  await page.waitForTimeout(40);
  for (let i = 0; i < 12; i++) {
    await page.mouse.move(x, boundaryY + (i % 2 === 0 ? -2 : 2), { steps: 1 });
    await page.waitForTimeout(35);
  }
  await page.evaluate(() => {
    (window as unknown as { __dragOrderRecording: boolean }).__dragOrderRecording = false;
  });
  await page.mouse.up();

  const samples = await page.evaluate(
    () =>
      (window as unknown as { __dragOrderSamples: { firstTransform: string }[] })
        .__dragOrderSamples,
  );
  const displaced = samples.map((sample) =>
    /translate3d\(0px, [1-9]\d*px/.test(sample.firstTransform),
  );
  const reversals = displaced.filter((value, index) => index > 0 && value !== displaced[index - 1]);
  expect(displaced.some(Boolean)).toBe(true);
  expect(reversals.length).toBeLessThanOrEqual(1);
});

test('the keyboard moves a provider with Space and the arrow keys', async ({ page }) => {
  const saved: string[][] = [];
  await mount(page, saved);
  await page.goto('/app/resources/providers');
  await expect.poll(() => names(page)).toEqual(DEFAULT);

  await page
    .locator('[data-instance-id="provider:p-c"]')
    .locator('button')
    .first()
    .focus();
  await page.keyboard.press('Space');
  await expect(page.locator('[data-dragging="true"]')).toHaveCount(1);
  await waitForKeyboardDragReady(page);
  const dragged = page.locator('[data-instance-id="provider:p-a"]');
  await page.keyboard.press('ArrowDown');
  await expect.poll(() => dragged.getAttribute('style')).toMatch(/translate3d\(0px, -/);
  await page.keyboard.press('Space');

  const moved = ['provider:p-a', 'provider:p-c', 'provider:p-b'];
  await expect.poll(() => names(page)).toEqual(moved);
  expect(saved).toEqual([moved]);
});

test('a failed save puts the previous order back and says so', async ({ page }) => {
  const saved: string[][] = [];
  await mount(page, saved, true);
  await page.goto('/app/resources/providers');
  await expect.poll(() => names(page)).toEqual(DEFAULT);

  await page
    .locator('[data-instance-id="provider:p-a"]')
    .locator('button')
    .first()
    .focus();
  await page.keyboard.press('Space');
  await expect(page.locator('[data-dragging="true"]')).toHaveCount(1);
  await waitForKeyboardDragReady(page);
  const shifted = page.locator('[data-instance-id="provider:p-c"]');
  await page.keyboard.press('ArrowUp');
  await expect.poll(() => shifted.getAttribute('style')).toMatch(/translate3d\(0px, [1-9]/);
  await page.keyboard.press('Space');

  await expect(page.getByText('顺序未能保存，已恢复原来的顺序。')).toBeVisible();
  await expect.poll(() => names(page)).toEqual(DEFAULT);
  expect(saved).toHaveLength(1);
});

test('A10: hovering or focusing a provider row adds no move buttons and leaves its status unobstructed', async ({
  page,
}) => {
  const saved: string[][] = [];
  await mount(page, saved, false, {
    providers: [
      provider('p-a', 'workbuddy'),
      provider('p-b', 'anthropic-max'),
      provider('p-empty', 'no-models', []),
    ],
    initialOrder: ['provider:p-a', 'provider:p-empty', 'provider:p-b'],
  });
  await page.goto('/app/settings/routing');

  const row = page.locator('[data-instance-id="provider:p-empty"]');
  await expect(row.getByTestId('provider-status-mark')).toBeVisible();

  await row.hover();
  await expect(row.getByTestId('sortable-move-up')).toHaveCount(0);
  await expect(row.getByTestId('sortable-move-down')).toHaveCount(0);
  await expect(row.getByTestId('provider-status-mark')).toBeVisible();
  const overflow = await row.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
  expect(overflow).toBe(false);

  const rowButton = row.locator('button').first();
  await rowButton.focus();
  await page.keyboard.press('Space');
  await expect(page.locator('[data-dragging="true"]')).toHaveCount(1);
  await waitForKeyboardDragReady(page);
  const shifted = page.locator('[data-instance-id="provider:p-a"]');
  await page.keyboard.press('ArrowUp');
  await expect.poll(() => shifted.getAttribute('style')).toMatch(/translate3d\(0px, [1-9]/);
  await page.keyboard.press('Space');

  const moved = ['provider:p-empty', 'provider:p-a', 'provider:p-b'];
  await expect.poll(() => names(page)).toEqual(moved);
  expect(saved).toEqual([moved]);
  await page.reload();
  await expect.poll(() => names(page)).toEqual(moved);
});

test('dragging a subscription row moves it, preserves API key order, and survives a reload', async ({
  page,
}) => {
  const saved: string[][] = [];
  await mount(page, saved);
  await page.goto('/app/resources/providers');
  await expect.poll(() => leadNames(page)).toEqual([
    'account:claude',
    'account:codex',
    'account:devin',
    'account:opencode',
    'account:antigravity',
    'account:codebuddy',
  ]);

  const target = await page.locator('[data-instance-id="account:claude"]').boundingBox();
  const from = await page.locator('[data-instance-id="account:codex"]').boundingBox();
  if (target === null || from === null) throw new Error('subscription rows not laid out');

  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2, target.y - 20, { steps: 12 });
  await page.mouse.up();

  const movedLead = [
    'account:codex',
    'account:claude',
    'account:devin',
    'account:opencode',
    'account:antigravity',
    'account:codebuddy',
  ];
  await expect.poll(() => leadNames(page)).toEqual(movedLead);
  expect(saved).toEqual([[...movedLead, ...DEFAULT]]);

  await page.reload();
  await expect.poll(() => leadNames(page)).toEqual(movedLead);
  await expect.poll(() => names(page)).toEqual(DEFAULT);
});

test('A10: keyboard Space + arrow moves a subscription row', async ({ page }) => {
  const saved: string[][] = [];
  await mount(page, saved);
  await page.goto('/app/resources/providers');
  await expect(
    page.locator('[data-instance-id="account:claude"] [data-testid="provider-drag-grip"]'),
  ).toHaveCount(1);

  await page.locator('[data-instance-id="account:claude"] button').first().focus();
  await page.keyboard.press('Space');
  await expect(page.locator('[data-dragging="true"]')).toHaveCount(1);
  await waitForKeyboardDragReady(page);
  const displaced = page.locator('[data-instance-id="account:codex"]');
  await page.keyboard.press('ArrowDown');
  await expect.poll(() => displaced.getAttribute('style')).toMatch(/translate3d\(0px, -/);
  await page.keyboard.press('Space');

  await expect.poll(() => leadNames(page)).toEqual([
    'account:codex',
    'account:claude',
    'account:devin',
    'account:opencode',
    'account:antigravity',
    'account:codebuddy',
  ]);
  expect(saved).toHaveLength(1);
});

test('C24: post-drop 500ms rAF frames have zero snap-back bounce on API key and subscription rows', async ({
  page,
}) => {
  const saved: string[][] = [];
  await mount(page, saved);
  await page.goto('/app/resources/providers');
  await expect.poll(() => names(page)).toEqual(DEFAULT);
  await expect.poll(() => leadNames(page)).toEqual([
    'account:claude',
    'account:codex',
    'account:devin',
    'account:opencode',
    'account:antigravity',
    'account:codebuddy',
  ]);

  const measureZeroSnapBack = async (draggedSelector: string, targetSelector: string) => {
    const targetBox = await page.locator(targetSelector).boundingBox();
    const fromBox = await page.locator(draggedSelector).boundingBox();
    if (targetBox === null || fromBox === null) throw new Error('rows not laid out');

    await page.mouse.move(fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(fromBox.x + fromBox.width / 2, targetBox.y - 20, { steps: 12 });

    await page.evaluate((sel) => {
      const frames: Array<{ t: number; top: number }> = [];
      let stop = false;
      Object.assign(window, { __dropFrames: frames, __stopDropFrames: () => { stop = true; } });
      const t0 = performance.now();
      const tick = () => {
        const el = document.querySelector(sel);
        const top = el ? el.getBoundingClientRect().top : -1;
        frames.push({ t: performance.now() - t0, top });
        if (!stop && performance.now() - t0 < 520) {
          requestAnimationFrame(tick);
        }
      };
      requestAnimationFrame(tick);
    }, draggedSelector);

    await page.mouse.up();
    await page.waitForTimeout(540);

    const frames = await page.evaluate(() => {
      (Reflect.get(window, '__stopDropFrames') as (() => void) | undefined)?.();
      return (Reflect.get(window, '__dropFrames') as Array<{ t: number; top: number }>) ?? [];
    });

    expect(frames.length).toBeGreaterThanOrEqual(10);
    const snapBackFrames = frames.filter((f) => Math.abs(f.top - targetBox.y) > 8);
    expect(
      snapBackFrames,
      `Expected 0 snap-back frames for ${draggedSelector} (targetY=${targetBox.y}, fromY=${fromBox.y}), got: ${JSON.stringify(snapBackFrames)}`,
    ).toEqual([]);
  };

  await measureZeroSnapBack('[data-instance-id="account:codex"]', '[data-instance-id="account:claude"]');
  await measureZeroSnapBack('[data-instance-id="provider:p-b"]', '[data-instance-id="provider:p-c"]');
});
