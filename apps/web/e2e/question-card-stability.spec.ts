import { expect, type Page, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock';

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

function buildQuestionRow(
  requestId: string,
  createdAt: number,
  questions: Array<{
    header: string;
    question: string;
    multiSelect?: boolean;
    options: Array<{ label: string; description?: string; recommended?: boolean }>;
  }>,
) {
  return {
    id: `row-${requestId}`,
    role: 'assistant',
    createdAt,
    content: JSON.stringify({
      kind: 'ask_user_question',
      requestId,
      status: 'pending',
      questions,
      answers: null,
      provenance: 'watch:todo-1',
    }),
  };
}

function delayedAnswerRoute(
  state: { messages: Array<{ id: string; role: string; createdAt: number; content: unknown }> },
  delayMs: number,
  answered: Array<{ path: string; body: unknown }>,
) {
  return (
    path: string,
    route: { request: () => { method: () => string; postDataJSON: () => unknown } },
    json: (body: unknown, status?: number) => Promise<void>,
  ): Promise<void> | undefined => {
    const match = /\/chief\/threads\/([^/]+)\/questions\/([^/]+)\/answer$/.exec(path);
    if (match === null || route.request().method() !== 'POST') return undefined;
    const requestId = match[2] ?? '';
    const body = route.request().postDataJSON() as { answers: unknown[] };
    answered.push({ path, body });
    return (async () => {
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      state.messages = state.messages.map((row) =>
        row.id === `row-${requestId}`
          ? {
              ...row,
              content: JSON.stringify({
                ...JSON.parse(row.content as string),
                status: 'answered',
                answers: body.answers,
              }),
            }
          : row,
      );
      const updated = state.messages.find((row) => row.id === `row-${requestId}`);
      await json(JSON.parse((updated?.content as string) ?? '{}'));
    })();
  };
}

async function waitRaf(page: Page, count = 2) {
  await page.evaluate(
    (n) =>
      new Promise<void>((resolve) => {
        let left = n;
        const step = () => {
          left -= 1;
          if (left <= 0) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    count,
  );
}

async function installStabilityProbe(page: Page, requestId: string) {
  return page.evaluate((targetRequestId) => {
    const w = window as unknown as {
      __stabilityProbe?: {
        anchorTop0: number;
        slotHeight0: number;
        cardHeight0: number;
        maxAnchorDriftPx: number;
        minSlotHeight: number;
        minCardHeight: number;
        collapseFrames: number;
        emptySlotFrames: number;
        whiteFlashFrames: number;
        frames: number;
        active: boolean;
        stop: () => void;
      };
    };
    const anchors = document.querySelectorAll('[data-testid="chief-bubble"]');
    const anchor = anchors[anchors.length - 1] as HTMLElement | undefined;
    const card = document.querySelector(
      `[data-testid="chief-question"][data-request-id="${targetRequestId}"]`,
    ) as HTMLElement | null;
    const slot = card?.closest('[data-slot="question-transition-slot"]') as HTMLElement | null;
    if (!anchor || !card || !slot) {
      throw new Error(`Probe targets missing for ${targetRequestId}`);
    }
    const anchorTop0 = anchor.getBoundingClientRect().top;
    const slotHeight0 = slot.getBoundingClientRect().height;
    const cardHeight0 = card.getBoundingClientRect().height;
    const probe = {
      anchorTop0,
      slotHeight0,
      cardHeight0,
      maxAnchorDriftPx: 0,
      minSlotHeight: slotHeight0,
      minCardHeight: cardHeight0,
      collapseFrames: 0,
      emptySlotFrames: 0,
      whiteFlashFrames: 0,
      frames: 0,
      active: true,
      stop: () => {
        probe.active = false;
      },
    };
    w.__stabilityProbe = probe;
    const tick = () => {
      if (!probe.active) return;
      probe.frames += 1;
      const aTop = anchor.getBoundingClientRect().top;
      const drift = Math.abs(aTop - anchorTop0);
      if (drift > probe.maxAnchorDriftPx) probe.maxAnchorDriftPx = drift;

      const sHeight = slot.getBoundingClientRect().height;
      if (sHeight < probe.minSlotHeight) probe.minSlotHeight = sHeight;
      if (sHeight < slotHeight0 - 1) probe.collapseFrames += 1;

      const liveCard = slot.querySelector('[data-testid="chief-question"]') as HTMLElement | null;
      const liveReceipt = slot.querySelector('[data-testid="chief-question-receipt"]');
      if (liveCard === null && liveReceipt === null) {
        probe.emptySlotFrames += 1;
      }
      if (liveCard !== null) {
        const cHeight = liveCard.getBoundingClientRect().height;
        if (cHeight < probe.minCardHeight) probe.minCardHeight = cHeight;
      }

      const bg = getComputedStyle(document.body).backgroundColor;
      if (bg === 'rgb(255, 255, 255)' && document.documentElement.classList.contains('dark')) {
        probe.whiteFlashFrames += 1;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return { anchorTop0, slotHeight0, cardHeight0 };
  }, requestId);
}

async function readStabilityProbe(page: Page) {
  return page.evaluate(() => {
    const w = window as unknown as {
      __stabilityProbe?: {
        anchorTop0: number;
        slotHeight0: number;
        cardHeight0: number;
        maxAnchorDriftPx: number;
        minSlotHeight: number;
        minCardHeight: number;
        collapseFrames: number;
        emptySlotFrames: number;
        whiteFlashFrames: number;
        frames: number;
        stop: () => void;
      };
    };
    const p = w.__stabilityProbe;
    if (!p) throw new Error('Stability probe not initialized');
    p.stop();
    return {
      anchorTop0: p.anchorTop0,
      slotHeight0: p.slotHeight0,
      cardHeight0: p.cardHeight0,
      maxAnchorDriftPx: p.maxAnchorDriftPx,
      minSlotHeight: p.minSlotHeight,
      minCardHeight: p.minCardHeight,
      collapseFrames: p.collapseFrames,
      emptySlotFrames: p.emptySlotFrames,
      whiteFlashFrames: p.whiteFlashFrames,
      frames: p.frames,
    };
  });
}

test('multi-step QuestionCard locks high-water height and keeps zero anchor drift across steps', async ({
  page,
}) => {
  const answered: Array<{ path: string; body: unknown }> = [];
  const state = {
    threads: [THREAD],
    messages: [
      { id: 'm1', role: 'user', content: 'Review architecture and merge timing', createdAt: 10 },
      { id: 'm2', role: 'assistant', content: 'Completed analysis of the module and test suite.', createdAt: 11 },
      { id: 'm3', role: 'user', content: 'Please give me structured choices', createdAt: 12 },
      {
        id: 'm4',
        role: 'assistant',
        content: 'Two decisions are needed before proceeding with integration.',
        createdAt: 13,
      },
      buildQuestionRow('ask-multistep-1', 20, [
        {
          header: '架构方案',
          question: 'Which state boundary should own the session cursor?',
          options: [
            {
              label: 'Server control plane',
              description: 'Stores cursor durability in SQLite and broadcasts delta snapshots.',
              recommended: true,
            },
            {
              label: 'Daemon local cache',
              description: 'Maintains cursor locally and reconciles on reconnect.',
            },
            {
              label: 'Hybrid dual lease',
              description: 'Uses fenced lease tokens across both daemon and server processes.',
            },
            {
              label: 'External KV store',
              description: 'Routes cursor reads through shared transactional KV storage.',
            },
          ],
        },
        {
          header: '合并时机',
          question: 'Merge now?',
          options: [{ label: 'Yes', recommended: true }, { label: 'No' }],
        },
      ]),
    ],
    todos: [],
  };
  await mockLive(page, structuredClone(state), delayedAnswerRoute(state, 0, answered));
  await page.goto('/app');

  const card = page
    .getByTestId('chief-stream')
    .locator('[data-testid="chief-question"][data-request-id="ask-multistep-1"]');
  await expect(card).toBeVisible();
  await waitRaf(page, 3);

  const baseline = await installStabilityProbe(page, 'ask-multistep-1');
  await card.getByTestId('chief-question-option-0-0').click();
  await expect(card.getByTestId('chief-question-text')).toContainText('Merge now?');
  await waitRaf(page, 4);
  await card.getByTestId('chief-question-step-0').click();
  await expect(card.getByTestId('chief-question-text')).toContainText('Which state boundary');
  await waitRaf(page, 4);
  await card.getByTestId('chief-question-step-1').click();
  await expect(card.getByTestId('chief-question-text')).toContainText('Merge now?');
  await waitRaf(page, 4);

  const metrics = await readStabilityProbe(page);
  expect(metrics.frames).toBeGreaterThan(2);
  expect(metrics.maxAnchorDriftPx).toBeLessThanOrEqual(2);
  expect(metrics.minCardHeight).toBeGreaterThanOrEqual(baseline.cardHeight0 - 1);
  expect(metrics.collapseFrames).toBe(0);
  expect(metrics.whiteFlashFrames).toBe(0);
});

test('waiting_merge ask_user card switches to optimistic receipt in-place without collapse frames or drift', async ({
  page,
}) => {
  const answered: Array<{ path: string; body: unknown }> = [];
  const state = {
    threads: [THREAD],
    messages: [
      { id: 'm1', role: 'user', content: '修一下问答卡片抖动和等待合并提示', createdAt: 10 },
      {
        id: 'm2',
        role: 'assistant',
        content: '已完成改动与本地 E2E 验证，改动目前位于待合并分支。',
        createdAt: 11,
      },
      buildQuestionRow('ask-waiting-merge-1', 20, [
        {
          header: '合并确认',
          question: '本地验证已全部通过，请选择后续处理方式：',
          options: [
            { label: '合并到主干并验收上线', recommended: true },
            { label: '仅提 PR 暂不合并' },
            { label: '暂不合并，继续修改' },
          ],
        },
      ]),
    ],
    todos: [],
  };
  await mockLive(page, state, delayedAnswerRoute(state, 250, answered));
  await page.goto('/app');

  const card = page
    .getByTestId('chief-stream')
    .locator('[data-testid="chief-question"][data-request-id="ask-waiting-merge-1"]');
  await expect(card).toBeVisible();
  await waitRaf(page, 3);

  await installStabilityProbe(page, 'ask-waiting-merge-1');
  await card.getByTestId('chief-question-option-0-0').click();

  const receipt = page.getByTestId('chief-stream').getByTestId('chief-question-receipt');
  await expect(receipt).toBeVisible({ timeout: 150 });
  await expect(receipt.getByTestId('chief-question-receipt-question')).toHaveText('合并确认');
  await expect(receipt.getByTestId('chief-question-receipt-answer')).toHaveText('合并到主干并验收上线');

  await expect.poll(() => answered.length).toBe(1);
  await waitRaf(page, 5);

  const metrics = await readStabilityProbe(page);
  expect(metrics.emptySlotFrames).toBe(0);
  expect(metrics.collapseFrames).toBe(0);
  expect(metrics.maxAnchorDriftPx).toBeLessThanOrEqual(2);
  expect(metrics.whiteFlashFrames).toBe(0);
  await expect(receipt.getByTestId('chief-question-receipt-answer')).toHaveText('合并到主干并验收上线');
});

test('stacked two pending cards keep second card top within 2px when first submits', async ({
  page,
}) => {
  const answered: Array<{ path: string; body: unknown }> = [];
  const state = {
    threads: [THREAD],
    messages: [
      { id: 'm1', role: 'user', content: 'Handle both pending approvals', createdAt: 10 },
      { id: 'm2', role: 'assistant', content: 'Please confirm both items below.', createdAt: 11 },
      buildQuestionRow('ask-stack-a', 20, [
        {
          header: '合并确认',
          question: 'Confirm task A merge strategy?',
          options: [
            { label: '合并到主干并验收上线', recommended: true },
            { label: '仅提 PR 暂不合并' },
            { label: '暂不合并，继续修改' },
          ],
        },
      ]),
      buildQuestionRow('ask-stack-b', 21, [
        {
          header: '发布环境',
          question: 'Select target environment',
          options: [
            { label: 'Staging', recommended: true },
            { label: 'Production' },
          ],
        },
      ]),
    ],
    todos: [],
  };
  await mockLive(page, state, delayedAnswerRoute(state, 200, answered));
  await page.goto('/app');

  const cardA = page
    .getByTestId('chief-stream')
    .locator('[data-testid="chief-question"][data-request-id="ask-stack-a"]');
  const cardB = page
    .getByTestId('chief-stream')
    .locator('[data-testid="chief-question"][data-request-id="ask-stack-b"]');
  await expect(cardA).toBeVisible();
  await expect(cardB).toBeVisible();
  await waitRaf(page, 3);

  await page.evaluate(() => {
    const cardBEl = document.querySelector(
      '[data-testid="chief-question"][data-request-id="ask-stack-b"]',
    ) as HTMLElement | null;
    const slotAEl = document
      .querySelector('[data-testid="chief-question"][data-request-id="ask-stack-a"]')
      ?.closest('[data-slot="question-transition-slot"]') as HTMLElement | null;
    if (!cardBEl || !slotAEl) throw new Error('Missing stacked card targets');
    const bTop0 = cardBEl.getBoundingClientRect().top;
    const slotAHeight0 = slotAEl.getBoundingClientRect().height;
    const w = window as unknown as {
      __stackProbe?: {
        bTop0: number;
        slotAHeight0: number;
        maxCardBDriftPx: number;
        collapseFrames: number;
        active: boolean;
      };
    };
    const probe = {
      bTop0,
      slotAHeight0,
      maxCardBDriftPx: 0,
      collapseFrames: 0,
      active: true,
    };
    w.__stackProbe = probe;
    const tick = () => {
      if (!probe.active) return;
      const bDrift = Math.abs(cardBEl.getBoundingClientRect().top - bTop0);
      if (bDrift > probe.maxCardBDriftPx) probe.maxCardBDriftPx = bDrift;
      if (slotAEl.getBoundingClientRect().height < slotAHeight0 - 1) {
        probe.collapseFrames += 1;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  await cardA.getByTestId('chief-question-option-0-0').click();
  await expect.poll(() => answered.length).toBe(1);
  await waitRaf(page, 5);

  const stackMetrics = await page.evaluate(() => {
    const w = window as unknown as {
      __stackProbe?: {
        maxCardBDriftPx: number;
        collapseFrames: number;
        active: boolean;
      };
    };
    const p = w.__stackProbe!;
    p.active = false;
    return { maxCardBDriftPx: p.maxCardBDriftPx, collapseFrames: p.collapseFrames };
  });
  expect(stackMetrics.collapseFrames).toBe(0);
  expect(stackMetrics.maxCardBDriftPx).toBeLessThanOrEqual(2);
  await expect(page.getByTestId('chief-stream').getByTestId('chief-question-receipt')).toBeVisible();
});

test('800x667 viewport multi-step card clamps height lock below 60dvh with zero clipping', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 667 });
  const answered: Array<{ path: string; body: unknown }> = [];
  const state = {
    threads: [THREAD],
    messages: [
      { id: 'm1', role: 'user', content: 'Check compact viewport fit', createdAt: 10 },
      buildQuestionRow('ask-800-cap', 20, [
        {
          header: 'Long list',
          question: 'Pick a subsystem to inspect before continuing on compact viewports',
          options: [
            { label: 'Option 1', description: 'First detailed explanation filling row height on step one.' },
            { label: 'Option 2', description: 'Second detailed explanation filling row height on step one.' },
            { label: 'Option 3', description: 'Third detailed explanation filling row height on step one.' },
            { label: 'Option 4', description: 'Fourth detailed explanation filling row height on step one.' },
            { label: 'Option 5', description: 'Fifth detailed explanation filling row height on step one.' },
            { label: 'Option 6', description: 'Sixth detailed explanation filling row height on step one.' },
          ],
        },
        {
          header: 'Confirm',
          question: 'Proceed?',
          options: [{ label: 'Yes', recommended: true }, { label: 'No' }],
        },
      ]),
    ],
    todos: [],
  };
  await mockLive(page, structuredClone(state), delayedAnswerRoute(state, 0, answered));
  await page.goto('/app');

  const card = page
    .getByTestId('chief-stream')
    .locator('[data-testid="chief-question"][data-request-id="ask-800-cap"]');
  await expect(card).toBeVisible();
  await card.getByTestId('chief-question-option-0-0').click();
  await expect(card.getByTestId('chief-question-text')).toContainText('Proceed?');
  await waitRaf(page, 3);

  const cardBox = (await card.boundingBox())!;
  const composerBox = (await page.getByTestId('home-c').locator('.chief-composer').boundingBox())!;
  expect(cardBox.height).toBeLessThanOrEqual(Math.ceil(667 * 0.6) + 2);
  expect(cardBox.x).toBeGreaterThanOrEqual(0);
  expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(800);
  expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(composerBox.y + 1);
  const overflowX = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflowX).toBe(false);
});
