import { expect, test } from '@playwright/test';
import { AGENT, mockLive, TASK, THREAD } from './chief-home-mock';

test('the context meter sits inside the status pill before send in the composer, hides percent below 75%, and opens its reading', async ({
  page,
}) => {
  await page.goto('/app?scenario=chief-draft');
  const home = page.getByTestId('home-c');
  const composer = home.locator('.chief-composer');
  const pill = composer.getByTestId('composer-status-pill');
  const meter = composer.getByTestId('composer-context-meter');
  await expect(pill).toBeVisible();
  await expect(meter).toBeVisible();
  await expect(meter).toHaveAttribute('data-percent', '12');
  await expect(meter).toHaveAttribute('data-show-percent', 'false');
  await expect(composer.getByTestId('composer-context-percent')).toHaveCount(0);
  await expect(composer.getByTestId('composer-model-chip')).toHaveCount(0);
  const composerBox = await composer.boundingBox();
  expect(Math.round(composerBox?.height ?? 0)).toBeGreaterThanOrEqual(44);
  expect(Math.round(composerBox?.height ?? 0)).toBeLessThanOrEqual(48);
  const meterBox = await meter.boundingBox();
  const sendBox = await composer.getByTestId('chief-composer-send').boundingBox();
  expect(meterBox).not.toBeNull();
  expect(sendBox).not.toBeNull();
  expect((meterBox?.x ?? 0) + (meterBox?.width ?? 0)).toBeLessThanOrEqual((sendBox?.x ?? 0) + 1);

  await meter.click();
  const panel = page.getByTestId('context-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('context-panel-reading')).toHaveText('24K / 200K');
  await expect(panel.getByTestId('context-panel-compact')).toContainText('70K');
});

test('the context meter expands the percent readout at or above 75% and keeps full details in its popover', async ({
  page,
}) => {
  await mockLive(page, { threads: [THREAD], messages: [] }, (path, _route, json) => {
    if (path === '/api/teams/t1/chief') {
      return json({
        chief: {
          id: 'chief-u1-t1',
          userId: 'u1',
          teamId: 't1',
          agent: { agentId: 'agent-1' },
          lastTurnAt: null,
          createdAt: 0,
          tz: null,
        },
        agentActor: AGENT,
        context: { tokens: 164_000, contextWindow: 200_000, compactAt: 180_000 },
        watches: [],
        wakes: [],
      });
    }
    return undefined;
  });
  await page.goto('/app');
  const composer = page.getByTestId('home-c').locator('.chief-composer');
  const pill = composer.getByTestId('composer-status-pill');
  const meter = composer.getByTestId('composer-context-meter');
  await expect(pill).toBeVisible();
  await expect(meter).toHaveAttribute('data-percent', '82');
  await expect(meter).toHaveAttribute('data-show-percent', 'true');
  await expect(composer.getByTestId('composer-context-percent')).toHaveText('82%');
  await meter.click();
  const panel = page.getByTestId('context-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('context-panel-reading')).toHaveText('164K / 200K');
  await expect(panel.getByTestId('context-panel-compact')).toContainText('16K');
});

test('the narrow plus menu lists context above the model row', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/app?scenario=chief-draft');
  await page.getByTestId('composer-plus').click();
  const meter = page.getByTestId('composer-context-meter');
  await expect(meter).toBeVisible();
  await expect(meter.getByTestId('context-panel-reading')).toHaveText('24K / 200K');
  const meterBox = await meter.boundingBox();
  const modelBox = await page.getByTestId('composer-model-row').boundingBox();
  expect(meterBox).not.toBeNull();
  expect(modelBox).not.toBeNull();
  expect((meterBox?.y ?? 0) + (meterBox?.height ?? 0)).toBeLessThanOrEqual((modelBox?.y ?? 0) + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('the status pill omits the down chevron, keeps 24px concentric geometry, and glides its hover highlight', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c-models');
  const composer = page.getByTestId('home-c').locator('.chief-composer');
  const pill = composer.getByTestId('composer-status-pill');
  const modelBtn = pill.getByTestId('composer-model-pill');
  const meterBtn = pill.getByTestId('composer-context-meter');
  const indicator = pill.locator('[data-slot="composer-pill-indicator"]');
  const divider = pill.locator('[data-slot="composer-pill-divider"]');

  await expect(pill).toBeVisible();
  await expect(modelBtn).toBeVisible();
  await expect(modelBtn.locator('svg.lucide-chevron-down')).toHaveCount(0);
  await expect(meterBtn).toBeVisible();

  const pillBox = await pill.boundingBox();
  const modelBox = await modelBtn.boundingBox();
  const meterBox = await meterBtn.boundingBox();
  expect(pillBox).not.toBeNull();
  expect(modelBox).not.toBeNull();
  expect(meterBox).not.toBeNull();
  expect(Math.round(pillBox?.height ?? 0)).toBe(28);
  expect(Math.round(modelBox?.height ?? 0)).toBe(24);
  expect(Math.round(meterBox?.height ?? 0)).toBe(24);
  expect(Math.abs((meterBox?.width ?? 0) - (meterBox?.height ?? 0))).toBeLessThanOrEqual(1);
  expect(Math.abs((modelBox?.y ?? 0) - (pillBox?.y ?? 0) - 2)).toBeLessThanOrEqual(0.5);

  await expect(pill).not.toHaveAttribute('data-engaged', 'true');
  await expect(indicator).toHaveAttribute('data-visible', 'false');
  await expect.poll(() => indicator.evaluate((el) => Number(getComputedStyle(el).opacity))).toBe(0);
  await expect
    .poll(() => divider.evaluate((el) => Number(getComputedStyle(el).opacity)))
    .toBeGreaterThan(0.5);

  await modelBtn.hover();
  await expect(pill).toHaveAttribute('data-engaged', 'true');
  await expect(indicator).toHaveAttribute('data-visible', 'true');
  await expect.poll(() => indicator.evaluate((el) => Number(getComputedStyle(el).opacity))).toBe(1);
  await expect.poll(() => divider.evaluate((el) => Number(getComputedStyle(el).opacity))).toBe(0);
  const modelIndBox = await indicator.boundingBox();
  expect(Math.abs((modelIndBox?.x ?? 0) - (modelBox?.x ?? 0))).toBeLessThanOrEqual(1.5);
  expect(Math.abs((modelIndBox?.width ?? 0) - (modelBox?.width ?? 0))).toBeLessThanOrEqual(1.5);

  const sampleGlide = () =>
    page.evaluate(
      () =>
        new Promise<Array<{ width: number; height: number; right: number; pillRight: number; left: number; pillLeft: number }>>(
          (resolve) => {
            const track = document.querySelector('[data-testid="composer-status-pill"]');
            const ind = track?.querySelector('[data-slot="composer-pill-indicator"]');
            if (track == null || ind == null) {
              resolve([]);
              return;
            }
            const samples: Array<{
              width: number;
              height: number;
              right: number;
              pillRight: number;
              left: number;
              pillLeft: number;
            }> = [];
            const start = performance.now();
            const step = () => {
              const p = track.getBoundingClientRect();
              const r = ind.getBoundingClientRect();
              samples.push({
                width: r.width,
                height: r.height,
                right: r.right,
                pillRight: p.right,
                left: r.left,
                pillLeft: p.left,
              });
              if (performance.now() - start < 280) requestAnimationFrame(step);
              else resolve(samples);
            };
            requestAnimationFrame(step);
          },
        ),
    );

  const glideToMeterPromise = sampleGlide();
  await page.mouse.move(
    (meterBox?.x ?? 0) + (meterBox?.width ?? 0) / 2,
    (meterBox?.y ?? 0) + (meterBox?.height ?? 0) / 2,
  );
  await expect(indicator).toHaveAttribute('data-glide', 'true');
  await expect(indicator).toHaveAttribute('data-visible', 'true');
  const transitionProps = await indicator.evaluate((el) => getComputedStyle(el).transitionProperty);
  expect(transitionProps).toContain('left');
  expect(transitionProps).toContain('right');
  expect(transitionProps).not.toContain('width');
  await expect.poll(() => divider.evaluate((el) => Number(getComputedStyle(el).opacity))).toBe(0);
  await expect
    .poll(async () => {
      const box = await indicator.boundingBox();
      return Math.abs((box?.x ?? 0) - (meterBox?.x ?? 0)) + Math.abs((box?.width ?? 0) - (meterBox?.width ?? 0));
    })
    .toBeLessThanOrEqual(1);
  const toMeterFrames = await glideToMeterPromise;
  expect(toMeterFrames.length).toBeGreaterThan(0);
  for (let i = 0; i < toMeterFrames.length; i += 1) {
    const f = toMeterFrames[i]!;
    expect(f.right).toBeLessThanOrEqual(f.pillRight - 1);
    expect(f.left).toBeGreaterThanOrEqual(f.pillLeft + 1);
    if (i > 0) expect(f.width).toBeLessThanOrEqual(toMeterFrames[i - 1]!.width + 0.5);
  }
  const settledMeterInd = await indicator.boundingBox();
  expect(Math.abs((settledMeterInd?.width ?? 0) - 24)).toBeLessThanOrEqual(0.5);
  expect(Math.abs((settledMeterInd?.height ?? 0) - 24)).toBeLessThanOrEqual(0.5);

  const glideToModelPromise = sampleGlide();
  await page.mouse.move(
    (modelBox?.x ?? 0) + (modelBox?.width ?? 0) / 2,
    (modelBox?.y ?? 0) + (modelBox?.height ?? 0) / 2,
  );
  await expect
    .poll(async () => {
      const box = await indicator.boundingBox();
      return Math.abs((box?.x ?? 0) - (modelBox?.x ?? 0)) + Math.abs((box?.width ?? 0) - (modelBox?.width ?? 0));
    })
    .toBeLessThanOrEqual(1.5);
  const toModelFrames = await glideToModelPromise;
  for (const f of toModelFrames) {
    expect(f.right).toBeLessThanOrEqual(f.pillRight - 1);
    expect(f.left).toBeGreaterThanOrEqual(f.pillLeft + 1);
  }

  await page.mouse.move(10, 10);
  await expect(pill).not.toHaveAttribute('data-engaged', 'true');
  await expect(indicator).toHaveAttribute('data-visible', 'false');
  await expect.poll(() => indicator.evaluate((el) => Number(getComputedStyle(el).opacity))).toBe(0);
  await expect
    .poll(() => divider.evaluate((el) => Number(getComputedStyle(el).opacity)))
    .toBeGreaterThan(0.5);

  await modelBtn.click();
  await expect(pill).toHaveAttribute('data-open', 'true');
  await expect(pill).toHaveAttribute('data-engaged', 'true');
  await expect(indicator).toHaveAttribute('data-visible', 'true');
  await meterBtn.hover();
  const openIndBox = await indicator.boundingBox();
  expect(Math.abs((openIndBox?.x ?? 0) - (modelBox?.x ?? 0))).toBeLessThanOrEqual(1.5);
  expect(Math.abs((openIndBox?.width ?? 0) - (modelBox?.width ?? 0))).toBeLessThanOrEqual(1.5);
  await page.keyboard.press('Escape');
  await expect(pill).not.toHaveAttribute('data-open', 'true');
});

test('narrow composer containers collapse the status pill model name and preserve editor typing room even at 82%', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      todos: [
        {
          ...TASK,
          phase: 'building',
        },
      ],
    },
    (path, route, json) => {
      if (path === `/api/oar/sessions/${TASK.latestBuildId}/records`) {
        return json({
          sessionId: TASK.latestBuildId,
          records: [
            {
              sessionId: TASK.latestBuildId,
              runEpoch: 1,
              oarSeq: 1,
              globalSeq: 1,
              at: 1000,
              kind: 'usage',
              payload: { usage: { context: { tokens: 164_000, contextWindow: 200_000, compactAt: 180_000 } } },
            },
          ],
          checkpoint: null,
          latestGlobalSeq: 1,
          nextBeforeSeq: null,
          summary: { throughSeq: 1, gitReceipt: null, subagentPaths: [], editedFiles: [] },
        });
      }
      if (path === `/api/todos/${TASK.id}/model`) {
        return json({
          choice: null,
          next: { provider: 'r3-gw', modelId: 'claude-sonnet-5' },
          projectDefault: { provider: 'r3-gw', modelId: 'claude-sonnet-5' },
          fromNextTurn: false,
          out: null,
        });
      }
      if (path === '/api/teams/t1/model-sources') {
        return json({
          sources: [
            {
              runtime: 'pi',
              provider: 'r3-gw',
              providerLabel: 'R3 网关',
              installed: true,
              models: [{ id: 'claude-sonnet-5', name: 'Claude Sonnet 5 (Very Long Name)' }],
            },
          ],
        });
      }
      return undefined;
    },
  );
  await page.addInitScript(() => localStorage.setItem('cairn.side-panel-width', '360'));
  await page.goto(`/app?pane=tasks&task=${TASK.id}`);
  const taskView = page.getByTestId('task-stream-view');
  const composer = taskView.locator('.chief-composer');
  const input = composer.getByTestId('chief-composer-input');
  const pill = composer.getByTestId('composer-status-pill');
  const modelBtn = pill.getByTestId('composer-model-pill');
  await expect(input).toBeVisible();
  await expect(pill.getByTestId('composer-context-percent')).toHaveText('82%');

  const narrowMetrics = await composer.evaluate((root) => {
    const inputEl = root.querySelector('[data-testid="chief-composer-input"]');
    const modelEl = root.querySelector('[data-testid="composer-model-pill"]');
    const labelSpan = modelEl?.querySelector('span[title]');
    return {
      composerW: root.getBoundingClientRect().width,
      inputW: inputEl?.getBoundingClientRect().width ?? 0,
      modelW: modelEl?.getBoundingClientRect().width ?? 0,
      labelHidden: labelSpan ? getComputedStyle(labelSpan).display === 'none' : false,
    };
  });
  expect(narrowMetrics.composerW).toBeLessThan(416);
  expect(narrowMetrics.labelHidden).toBe(true);
  expect(Math.round(narrowMetrics.modelW)).toBe(24);
  expect(narrowMetrics.inputW).toBeGreaterThanOrEqual(140);

  await page.setViewportSize({ width: 1680, height: 900 });
  const dockedComposer = page.getByTestId('docked-task-panel').locator('.chief-composer');
  await expect(dockedComposer).toBeVisible();
  await dockedComposer.getByTestId('composer-model-pill').hover();
  await expect(dockedComposer.getByTestId('composer-status-pill')).toHaveAttribute('data-engaged', 'true');
  const dockedMetrics = await dockedComposer.evaluate((root) => {
    const inputEl = root.querySelector('[data-testid="chief-composer-input"]');
    const modelEl = root.querySelector('[data-testid="composer-model-pill"]');
    const labelSpan = modelEl?.querySelector('span[title]');
    return {
      composerW: root.getBoundingClientRect().width,
      inputW: inputEl?.getBoundingClientRect().width ?? 0,
      labelVisible: labelSpan ? getComputedStyle(labelSpan).display !== 'none' : false,
    };
  });
  expect(dockedMetrics.composerW).toBeGreaterThanOrEqual(416);
  expect(dockedMetrics.labelVisible).toBe(true);
  expect(dockedMetrics.inputW).toBeGreaterThanOrEqual(160);
});

for (const theme of ['light', 'dark'] as const) {
  test(`Scheme A Liquid Glass layers and zero-bounce status pill glide hold in ${theme}`, async ({
    page,
  }) => {
    await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), theme);
    await page.goto('/app?scenario=home-c-models');
    const composer = page.getByTestId('home-c').locator('[data-slot="composer-glass"]');
    const pill = composer.getByTestId('composer-status-pill');
    const modelBtn = pill.getByTestId('composer-model-pill');
    const meterBtn = pill.getByTestId('composer-context-meter');
    const indicator = pill.locator('[data-slot="composer-pill-indicator"]');
    const sendBtn = composer.getByTestId('chief-composer-send');

    await expect(composer).toBeVisible();
    await expect(composer.locator('[data-slot="composer-glass-rim"]')).toBeAttached();
    await expect(composer.locator('[data-slot="composer-glass-core"]')).toBeAttached();
    await expect(composer.locator('[data-slot="composer-glass-specular"]')).toBeAttached();

    const glassStyles = await composer.evaluate((root) => {
      const core = root.querySelector('[data-slot="composer-glass-core"]') as HTMLElement;
      const rim = root.querySelector('[data-slot="composer-glass-rim"]') as HTMLElement;
      const csRoot = getComputedStyle(root);
      const csCore = getComputedStyle(core);
      const csRim = getComputedStyle(rim);
      return {
        radius: Number.parseFloat(csRoot.borderTopLeftRadius),
        coreFilter: csCore.backdropFilter || csCore.getPropertyValue('-webkit-backdrop-filter'),
        rimFilter: csRim.backdropFilter || csRim.getPropertyValue('-webkit-backdrop-filter'),
      };
    });
    expect(glassStyles.radius).toBeGreaterThanOrEqual(20);
    expect(glassStyles.coreFilter).toContain('blur(');
    expect(glassStyles.rimFilter).toContain('blur(');

    const readBoxes = async () => ({
      composer: await composer.boundingBox(),
      pill: await pill.boundingBox(),
      model: await modelBtn.boundingBox(),
      meter: await meterBtn.boundingBox(),
      send: await sendBtn.boundingBox(),
    });
    const base = await readBoxes();

    const assertZeroBounce = async () => {
      const cur = await readBoxes();
      for (const key of ['composer', 'pill', 'model', 'meter', 'send'] as const) {
        for (const prop of ['x', 'y', 'width', 'height'] as const) {
          expect(Math.abs((cur[key]?.[prop] ?? 0) - (base[key]?.[prop] ?? 0))).toBeLessThanOrEqual(
            0.5,
          );
        }
      }
      const ind = await indicator.boundingBox();
      expect(ind?.x ?? 0).toBeGreaterThanOrEqual((base.pill?.x ?? 0) + 1);
      expect((ind?.x ?? 0) + (ind?.width ?? 0)).toBeLessThanOrEqual(
        (base.pill?.x ?? 0) + (base.pill?.width ?? 0) - 1,
      );
    };

    await modelBtn.hover();
    await page.waitForTimeout(30);
    await assertZeroBounce();
    await page.waitForTimeout(210);
    await assertZeroBounce();

    await page.mouse.move(
      (base.meter?.x ?? 0) + (base.meter?.width ?? 0) / 2,
      (base.meter?.y ?? 0) + (base.meter?.height ?? 0) / 2,
      { steps: 4 },
    );
    for (let step = 0; step < 6; step += 1) {
      await page.waitForTimeout(35);
      await assertZeroBounce();
    }

    await page.mouse.move(
      (base.model?.x ?? 0) + (base.model?.width ?? 0) / 2,
      (base.model?.y ?? 0) + (base.model?.height ?? 0) / 2,
      { steps: 4 },
    );
    for (let step = 0; step < 6; step += 1) {
      await page.waitForTimeout(35);
      await assertZeroBounce();
    }

    await page.mouse.move(10, 10);
    await expect.poll(() => indicator.evaluate((el) => Number(getComputedStyle(el).opacity))).toBe(0);
  });
}
