import { expect, type Locator, type Page, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock.js';
import { pressOpenCoordinator } from './helpers.js';

const HOME = '/app?scenario=home-c';

const panel = (page: Page) => page.getByRole('complementary', { name: '任务' });

test('a drag abandoned by leaving the panel with Cmd+J does not resize the next panel', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await mockLive(page, { threads: [THREAD], messages: [] });
  await page.goto('/app?pane=tasks');
  const handle = page.getByTestId('side-panel-resize');
  await expect(handle).toHaveAttribute('aria-valuenow', '360');
  const box = await handle.boundingBox();
  if (box === null) throw new Error('resize handle has no box');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 50, y);
  await page.mouse.move(x - 100, y);
  await expect(handle).toHaveAttribute('aria-valuenow', '460');
  await pressOpenCoordinator(page);
  await expect(panel(page)).toHaveCount(0);
  await page.mouse.up();
  await page.goBack();
  await expect(panel(page)).toBeVisible();
  await expect(page.getByTestId('side-panel-resize')).toHaveAttribute('aria-valuenow', '360');
});

// The drawer keeps a width the user dragged it to across a reload (it rested at 360 again on every visit).
test('a dragged drawer width is still there after a reload', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await mockLive(page, { threads: [THREAD], messages: [] });
  await page.goto('/app?pane=tasks');
  const handle = page.getByTestId('side-panel-resize');
  await expect(handle).toHaveAttribute('aria-valuenow', '360');
  const box = await handle.boundingBox();
  if (box === null) throw new Error('resize handle has no box');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 100, box.y + box.height / 2);
  await page.mouse.up();
  await expect(handle).toHaveAttribute('aria-valuenow', '460');
  await page.reload();
  await expect(page.getByTestId('side-panel-resize')).toHaveAttribute('aria-valuenow', '460');
  expect(
    await page.getByRole('complementary', { name: '任务' }).evaluate((el) => Math.round(el.getBoundingClientRect().width)),
  ).toBeGreaterThanOrEqual(450);
});

async function handleCenter(page: Page) {
  const box = await page.getByTestId('side-panel-resize').boundingBox();
  if (box === null) throw new Error('resize handle has no box');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test('pressing the resize handle without moving it stores nothing', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.addInitScript(() => {
    if (sessionStorage.getItem('seeded') === null) {
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('cairn.side-panel-width', '2000');
    }
    const writes: string[] = [];
    Object.assign(window, { widthWrites: writes });
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === 'cairn.side-panel-width') writes.push(value);
      setItem.call(this, key, value);
    };
  });
  await mockLive(page, { threads: [THREAD], messages: [] });
  await page.goto('/app?pane=tasks');
  const handle = page.getByTestId('side-panel-resize');
  await expect(handle).toHaveAttribute('aria-valuenow', '864');
  const { x, y } = await handleCenter(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.up();
  expect(await page.evaluate(() => (window as unknown as { widthWrites: string[] }).widthWrites)).toEqual(
    [],
  );
  expect(await page.evaluate(() => localStorage.getItem('cairn.side-panel-width'))).toBe('2000');
});

test('a drag that ends back where it started keeps the width it started at', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await mockLive(page, { threads: [THREAD], messages: [] });
  await page.goto('/app?pane=tasks');
  const handle = page.getByTestId('side-panel-resize');
  await expect(handle).toHaveAttribute('aria-valuenow', '360');
  const { x, y } = await handleCenter(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 100, y);
  await expect(handle).toHaveAttribute('aria-valuenow', '460');
  await page.mouse.move(x, y);
  await expect(handle).toHaveAttribute('aria-valuenow', '360');
  await page.mouse.up();
  await page.reload();
  await expect(page.getByTestId('side-panel-resize')).toHaveAttribute('aria-valuenow', '360');
});

test('a keyboard resize made during a drag stands when the drag is abandoned with Cmd+J', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await mockLive(page, { threads: [THREAD], messages: [] });
  await page.goto('/app?pane=tasks');
  const handle = page.getByTestId('side-panel-resize');
  await expect(handle).toHaveAttribute('aria-valuenow', '360');
  const { x, y } = await handleCenter(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 100, y);
  await expect(handle).toHaveAttribute('aria-valuenow', '460');
  await handle.focus();
  await page.keyboard.press('End');
  await expect(handle).toHaveAttribute('aria-valuenow', '864');
  await pressOpenCoordinator(page);
  await expect(panel(page)).toHaveCount(0);
  await page.mouse.up();
  await page.goBack();
  await expect(panel(page)).toBeVisible();
  await expect(page.getByTestId('side-panel-resize')).toHaveAttribute('aria-valuenow', '864');
});

test('a drag the system cancels goes back to the width from before it and stores nothing', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await mockLive(page, { threads: [THREAD], messages: [] });
  await page.goto('/app?pane=tasks');
  const handle = page.getByTestId('side-panel-resize');
  await expect(handle).toHaveAttribute('aria-valuenow', '360');
  const { x, y } = await handleCenter(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 100, y);
  await expect(handle).toHaveAttribute('aria-valuenow', '460');
  await handle.dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse', bubbles: true });
  await expect(handle).toHaveAttribute('aria-valuenow', '360');
  await page.mouse.up();
  expect(await page.evaluate(() => localStorage.getItem('cairn.side-panel-width'))).toBeNull();
  await page.reload();
  await expect(page.getByTestId('side-panel-resize')).toHaveAttribute('aria-valuenow', '360');
});

test.describe('a touch screen', () => {
  test.use({ hasTouch: true });

  async function touchScreen(page: Page) {
    const cdp = await page.context().newCDPSession(page);
    return {
      press: (x: number, y: number) =>
        cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }),
      move: (x: number, y: number) =>
        cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] }),
      lift: () => cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }),
    };
  }

  type TouchWindow = Window & { touchPointer?: number };

  async function watchFingerCapture(handle: Locator) {
    await handle.evaluate((el) => {
      el.addEventListener('pointerdown', (event) => {
        if (event.pointerType === 'touch') (window as TouchWindow).touchPointer = event.pointerId;
      });
    });
    return () =>
      handle.evaluate((el) => {
        const id = (window as TouchWindow).touchPointer;
        return id !== undefined && el.hasPointerCapture(id);
      });
  }

  async function openPanel(page: Page) {
    await page.setViewportSize({ width: 1440, height: 800 });
    await mockLive(page, { threads: [THREAD], messages: [] });
    await page.goto('/app?pane=tasks');
    const handle = page.getByTestId('side-panel-resize');
    await expect(handle).toHaveAttribute('aria-valuenow', '360');
    return handle;
  }

  test('a finger pressed during a mouse drag neither takes over nor leaves a width behind', async ({
    page,
  }) => {
    const handle = await openPanel(page);
    const finger = await touchScreen(page);
    const { x, y } = await handleCenter(page);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 100, y);
    await expect(handle).toHaveAttribute('aria-valuenow', '460');
    const moved = await handleCenter(page);
    await finger.press(moved.x, moved.y);
    await finger.lift();
    await expect(handle).toHaveAttribute('aria-valuenow', '460');
    await page.mouse.move(x - 60, y);
    await expect(handle).toHaveAttribute('aria-valuenow', '420');
    await pressOpenCoordinator(page);
    await expect(panel(page)).toHaveCount(0);
    await page.mouse.up();
    await page.goBack();
    await expect(panel(page)).toBeVisible();
    await expect(page.getByTestId('side-panel-resize')).toHaveAttribute('aria-valuenow', '360');
    expect(await page.evaluate(() => localStorage.getItem('cairn.side-panel-width'))).toBeNull();
  });

  test('a double-click reset ends a finger drag, so the finger cannot overwrite it', async ({
    page,
  }) => {
    const handle = await openPanel(page);
    const finger = await touchScreen(page);
    const fingerCaptured = await watchFingerCapture(handle);
    const { x, y } = await handleCenter(page);
    await finger.press(x, y);
    await finger.move(x - 100, y);
    await expect(handle).toHaveAttribute('aria-valuenow', '460');
    expect(await fingerCaptured()).toBe(true);
    const moved = await handleCenter(page);
    await page.mouse.dblclick(moved.x, moved.y);
    await expect(handle).toHaveAttribute('aria-valuenow', '360');
    expect(await fingerCaptured()).toBe(false);
    await finger.move(x - 150, y);
    await finger.lift();
    await expect(handle).toHaveAttribute('aria-valuenow', '360');
    expect(await page.evaluate(() => localStorage.getItem('cairn.side-panel-width'))).toBe('360');
  });

  test('a keyboard resize ends a finger drag, so the finger cannot overwrite it', async ({
    page,
  }) => {
    const handle = await openPanel(page);
    const finger = await touchScreen(page);
    const fingerCaptured = await watchFingerCapture(handle);
    const { x, y } = await handleCenter(page);
    await finger.press(x, y);
    await finger.move(x - 100, y);
    await expect(handle).toHaveAttribute('aria-valuenow', '460');
    expect(await fingerCaptured()).toBe(true);
    await handle.focus();
    await page.keyboard.press('Home');
    await expect(handle).toHaveAttribute('aria-valuenow', '360');
    expect(await fingerCaptured()).toBe(false);
    await finger.move(x - 150, y);
    await finger.lift();
    await expect(handle).toHaveAttribute('aria-valuenow', '360');
    expect(await page.evaluate(() => localStorage.getItem('cairn.side-panel-width'))).toBe('360');
  });
});
