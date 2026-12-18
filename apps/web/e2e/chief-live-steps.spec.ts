import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
});

test('the working row shows the animated Cairn logo loader with concise live status text and offers no steps control', async ({
  page,
}) => {
  await page.goto('/app?scenario=chief-draft');
  const stream = page.getByTestId('chief-stream');
  const dots = stream.getByTestId('typing-dots');
  await expect(dots).toBeVisible();
  await expect(dots.getByTestId('logo-loader')).toHaveCount(1);
  await expect(dots.locator('[data-slot="live-activity"]')).toHaveCount(1);
  await expect(dots.locator('[data-slot="live-activity"]')).not.toHaveText('');
  await expect(dots).toHaveAttribute('aria-label', /.+/);
  await expect(dots).toHaveAttribute('role', 'status');
  await expect(stream.getByRole('button', { name: 'View steps' })).toHaveCount(0);
  await expect(stream.getByTestId('chief-live-notice')).toHaveCount(0);
  await expect(stream.getByTestId('chief-turn-tools')).toHaveCount(0);
  // The channel glyph in the header carries the running state, the same at every width.
  const glyph = page.getByTestId('channel-glyph').locator('[data-chief-mark]');
  await expect(glyph).toHaveAttribute('data-chief-mark', 'run');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(glyph).toHaveAttribute('data-chief-mark', 'run');
});

const WEBKIT_WHOLE_LAYER_PX = 4096;
const RETINA_AT_200_PERCENT_ZOOM = 2 * 2;

test('while the Coordinator thinks, every looping animation moves only transform or opacity on a layer WebKit paints whole', async ({
  page,
}) => {
  await page.goto('/app?scenario=chief-draft');
  const dots = page.getByTestId('chief-stream').getByTestId('typing-dots');
  await expect(dots.getByTestId('logo-loader')).toHaveCount(1);
  await expect(dots.locator('[data-slot="live-activity"]')).toHaveCount(1);
  const properties = await page.evaluate(() => [
    ...new Set(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations === Infinity)
        .flatMap((animation) => (animation.effect as KeyframeEffect).getKeyframes())
        .flatMap((frame) => Object.keys(frame))
        .filter((key) => !['offset', 'computedOffset', 'easing', 'composite'].includes(key)),
    ),
  ]);
  expect(properties).toContain('transform');
  expect(properties.filter((key) => key !== 'transform' && key !== 'opacity')).toEqual([]);
  const widestLoopingLayer = await page.evaluate(() =>
    Math.max(
      ...document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations === Infinity)
        .map((animation) => (animation.effect as KeyframeEffect).target?.getBoundingClientRect().width ?? 0),
    ),
  );
  expect(widestLoopingLayer).toBeLessThanOrEqual(WEBKIT_WHOLE_LAYER_PX / RETINA_AT_200_PERCENT_ZOOM);

  const shimmerState = await page.evaluate(() => {
    const act = document.querySelector('[data-slot="live-activity"]');
    const band = act?.querySelector('.shimmer-band');
    const sweep = band?.querySelector('.shimmer-sweep');
    if (act == null || band == null || sweep == null) return null;
    const actRect = act.getBoundingClientRect();
    const bandRect = band.getBoundingClientRect();
    return {
      bandAnim: getComputedStyle(band).animationName,
      bandTf: getComputedStyle(band).transform,
      beforeAnim: getComputedStyle(band, '::before').animationName,
      beforeTf: getComputedStyle(band, '::before').transform,
      sweepAnim: getComputedStyle(sweep).animationName,
      deltaX: Math.abs(bandRect.left - actRect.left),
      deltaY: Math.abs(bandRect.top - actRect.top),
    };
  });
  expect(shimmerState).not.toBeNull();
  expect(shimmerState?.bandAnim).toBe('none');
  expect(shimmerState?.bandTf).toBe('none');
  expect(shimmerState?.beforeAnim).toBe('none');
  expect(shimmerState?.beforeTf).toBe('none');
  expect(shimmerState?.sweepAnim).toBe('shimmer-band-sweep');
  expect(shimmerState?.deltaX ?? 99).toBeLessThanOrEqual(0.5);
  expect(shimmerState?.deltaY ?? 99).toBeLessThanOrEqual(0.5);

  const liveUpdateAlignment = await page.evaluate(async () => {
    const dotsEl = document.querySelector('[data-testid="typing-dots"]');
    const act = dotsEl?.querySelector('[data-slot="live-activity"]');
    const band = act?.querySelector('.shimmer-band');
    if (dotsEl == null || act == null || band == null) return null;
    if (act.firstChild != null) act.firstChild.textContent = 'Waiting for the model…';
    band.setAttribute('data-text', 'Waiting for the model…');
    const elapsed = document.createElement('span');
    elapsed.setAttribute('data-slot', 'live-elapsed');
    elapsed.textContent = '· 7s';
    dotsEl.appendChild(elapsed);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const actRect = act.getBoundingClientRect();
    const bandRect = band.getBoundingClientRect();
    return {
      beforeTf: getComputedStyle(band, '::before').transform,
      deltaX: Math.abs(bandRect.left - actRect.left),
      deltaY: Math.abs(bandRect.top - actRect.top),
      deltaW: Math.abs(bandRect.width - actRect.width),
    };
  });
  expect(liveUpdateAlignment?.beforeTf).toBe('none');
  expect(liveUpdateAlignment?.deltaX ?? 99).toBeLessThanOrEqual(0.5);
  expect(liveUpdateAlignment?.deltaY ?? 99).toBeLessThanOrEqual(0.5);
  expect(liveUpdateAlignment?.deltaW ?? 99).toBeLessThanOrEqual(0.5);
});

test('looping animations pause while the window is in the background and resume on focus', async ({ page }) => {
  await page.goto('/app?scenario=chief-draft');
  await expect(page.getByTestId('chief-stream').getByTestId('typing-dots')).toBeVisible();
  const playStates = () =>
    page.evaluate(() => [
      ...new Set(
        document
          .getAnimations()
          .filter((animation) => animation.effect?.getComputedTiming().iterations === Infinity)
          .map((animation) => animation.playState),
      ),
    ]);
  await expect.poll(playStates).toEqual(['running']);
  await page.evaluate(() => {
    document.hasFocus = () => false;
    window.dispatchEvent(new Event('blur'));
  });
  await expect.poll(playStates).toEqual(['paused']);
  await page.evaluate(() => {
    document.hasFocus = () => true;
    window.dispatchEvent(new Event('focus'));
  });
  await expect.poll(playStates).toEqual(['running']);
});

test('a running task word carries the spinner ring and inline Running status without duplicating the started task', async ({
  page,
}) => {
  await page.goto('/app?scenario=chief-draft');
  const stream = page.getByTestId('chief-stream');
  const word = stream.locator('a[data-slot="task-mention"]').filter({ has: page.locator('[data-glyph="working"]') });
  await expect(word).toHaveCount(1);
  await expect(word.locator('[data-slot="task-mention-status"]')).toHaveText('Running');
  await expect(word).toHaveAccessibleName(/Running/);
});
