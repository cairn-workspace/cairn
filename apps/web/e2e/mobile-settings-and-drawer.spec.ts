import { expect, type Page, test } from '@playwright/test';

const DRAWER_ICON_TEST_IDS = [
  'sidebar-toggle',
  'sidebar-place-switcher',
  'sidebar-search-btn',
  'sidebar-new-top',
  'sidebar-settings',
] as const;

const VIEWPORTS = [
  { name: '390x844', width: 390, height: 844 },
  { name: '375x667', width: 375, height: 667 },
] as const;

async function hitTestAt(page: Page, x: number, y: number) {
  return page.evaluate(
    ([px, py]) => {
      const el = document.elementFromPoint(px, py);
      if (!el) return { tag: null, testId: null, text: null, inDialog: false };
      return {
        tag: el.tagName.toLowerCase(),
        testId: el.closest('[data-testid]')?.getAttribute('data-testid') ?? null,
        text: el.textContent?.trim() ?? null,
        inDialog: el.closest('[role="dialog"]') !== null,
      };
    },
    [x, y] as const,
  );
}

for (const vp of VIEWPORTS) {
  test.describe(`mobile Settings & drawer touch targets at ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('Settings header is above narrow-chrome and <h1>设置</h1> is not obscured by narrow-menu', async ({
      page,
    }) => {
      await page.goto('/app/settings/account?scenario=home-c');
      const dialog = page.getByRole('dialog', { name: '设置' });
      await expect(dialog).toBeVisible();

      const heading = page.getByTestId('settings-title').locator('h1');
      await expect(heading).toHaveText('设置');
      const h1Box = await heading.boundingBox();
      expect(h1Box).not.toBeNull();

      const leftHit = await hitTestAt(page, h1Box!.x + 4, h1Box!.y + h1Box!.height / 2);
      const centerHit = await hitTestAt(
        page,
        h1Box!.x + h1Box!.width / 2,
        h1Box!.y + h1Box!.height / 2,
      );
      expect(leftHit.testId, `left of <h1> hit ${JSON.stringify(leftHit)}`).not.toBe('narrow-menu');
      expect(leftHit.inDialog, `left of <h1> must hit inside Settings dialog`).toBe(true);
      expect(centerHit.testId, `center of <h1> hit ${JSON.stringify(centerHit)}`).not.toBe(
        'narrow-menu',
      );
      expect(centerHit.inDialog, `center of <h1> must hit inside Settings dialog`).toBe(true);

      const zOrder = await page.evaluate(() => {
        const narrowTop = document.querySelector('[data-slot="narrow-top"]');
        const settingsDialog = document.querySelector('[role="dialog"].settings-sheet-panel');
        return {
          narrowTopZ: narrowTop ? Number(getComputedStyle(narrowTop).zIndex) : 0,
          settingsZ: settingsDialog ? Number(getComputedStyle(settingsDialog).zIndex) : 0,
        };
      });
      expect(zOrder.settingsZ).toBeGreaterThan(zOrder.narrowTopZ);

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBe(0);
    });

    test('mobile sidebar drawer header and footer icon controls meet >=44px touch target floor', async ({
      page,
    }) => {
      await page.goto('/app?scenario=home-c');
      await page.getByTestId('narrow-menu').click();
      const drawer = page.locator('.app-drawer');
      await expect(drawer).toBeVisible();
      await expect
        .poll(async () => (await drawer.boundingBox())?.x ?? -999)
        .toBeGreaterThanOrEqual(-1);

      const drawerBox = await drawer.boundingBox();
      expect(drawerBox).not.toBeNull();

      const boxes: Array<{ id: string; x: number; y: number; width: number; height: number }> = [];
      for (const testId of DRAWER_ICON_TEST_IDS) {
        const control = drawer.getByTestId(testId);
        await expect(control, `drawer control ${testId}`).toBeVisible();
        const box = await control.boundingBox();
        expect(box, `${testId} boundingBox`).not.toBeNull();
        expect(box!.width, `${testId} width`).toBeGreaterThanOrEqual(44);
        expect(box!.height, `${testId} height`).toBeGreaterThanOrEqual(44);
        expect(box!.x, `${testId} left inside drawer`).toBeGreaterThanOrEqual(drawerBox!.x - 1);
        expect(box!.x + box!.width, `${testId} right inside drawer`).toBeLessThanOrEqual(
          drawerBox!.x + drawerBox!.width + 1,
        );
        boxes.push({ id: testId, ...box! });
      }

      for (let i = 0; i < boxes.length; i += 1) {
        for (let j = i + 1; j < boxes.length; j += 1) {
          const a = boxes[i]!;
          const b = boxes[j]!;
          const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
          const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
          expect(
            overlapX > 1 && overlapY > 1,
            `${a.id} overlaps ${b.id} (${overlapX}x${overlapY})`,
          ).toBe(false);
        }
      }
    });
  });
}
