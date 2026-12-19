import { expect, type Page, test } from '@playwright/test';
import { dockedSidebar, foldSidebar } from './helpers';

const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36 CairnDesktop/mac';

const TRAFFIC_LIGHT_ZONE = { x: 0, y: 0, width: 80, height: 32 };

function overlapsTrafficLights(box: { x: number; y: number; width: number; height: number }): boolean {
  const xOverlap = box.x < TRAFFIC_LIGHT_ZONE.x + TRAFFIC_LIGHT_ZONE.width && box.x + box.width > TRAFFIC_LIGHT_ZONE.x;
  const yOverlap = box.y < TRAFFIC_LIGHT_ZONE.y + TRAFFIC_LIGHT_ZONE.height && box.y + box.height > TRAFFIC_LIGHT_ZONE.y;
  return xOverlap && yOverlap;
}

async function expectClearsTrafficLights(page: Page, locator: ReturnType<Page['locator']>, label: string) {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  expect(box, `${label} must have a bounding box`).not.toBeNull();
  expect(overlapsTrafficLights(box!), `${label} (${JSON.stringify(box)}) overlaps traffic lights`).toBe(false);
}

// On a wide window the Settings header is the top of the content sheet, which sits `--sheet-inset` (8px) inside the
// Settings window: no titlebar inset is added on top of that.
async function headerOffsets(page: Page) {
  const [dialog, sheet, header] = await Promise.all([
    page.getByRole('dialog', { name: '设置' }).boundingBox(),
    page.getByTestId('settings-content').boundingBox(),
    page.getByTestId('settings-title').boundingBox(),
  ]);
  if (!dialog || !sheet || !header) return { inSheet: 999, sheetInset: 999 };
  return { inSheet: Math.abs(header.y - sheet.y), sheetInset: sheet.y - dialog.y };
}

test.describe('mac-desktop titlebar inset', () => {
  test.describe('windowed desktop shell', () => {
    test.use({ userAgent: DESKTOP_UA });

    test('wide 1280x800: centered Settings modal has no extra top inset; sidebar clears traffic lights', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto('/app/settings?scenario=providers-fleet');

      const dialog = page.getByRole('dialog', { name: '设置' });
      const header = page.getByTestId('settings-title');
      await expect(header).toBeVisible();
      const offsets = await headerOffsets(page);
      expect(offsets.inSheet).toBeLessThanOrEqual(2);
      expect(Math.abs(offsets.sheetInset - 8)).toBeLessThanOrEqual(0.5);

      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);

      await expectClearsTrafficLights(
        page,
        page.getByTestId('sidebar-place-switcher'),
        'Sidebar top row',
      );
      await foldSidebar(page);
      await expectClearsTrafficLights(
        page,
        dockedSidebar(page).getByRole('button', { name: 'Coordinator', exact: true }),
        'Sidebar rail Coordinator tile',
      );
    });

    test('wide 1280x800: a full-width artifact head clears traffic lights when the sidebar is collapsed', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto('/app?scenario=01&artifact=att-2.html&artifactName=pricing.html');

      const pane = page.getByTestId('artifact-panel');
      await expect(pane).toBeVisible();
      await foldSidebar(page);
      await pane.getByTestId('artifact-full').click();
      await expectClearsTrafficLights(
        page,
        pane.getByTestId('artifact-name'),
        'Full-width artifact head',
      );
    });

    test('900x800: a leftmost artifact panel keeps its head controls clear of the traffic lights', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 900, height: 800 });
      await page.goto('/app?scenario=01&artifact=att-2.html&artifactName=pricing.html');

      const pane = page.getByTestId('artifact-panel');
      await expect(pane).toBeVisible();
      await foldSidebar(page);
      await expectClearsTrafficLights(
        page,
        pane.getByTestId('artifact-focus-artifact'),
        '900px artifact switch',
      );
      await expectClearsTrafficLights(page, pane.getByTestId('artifact-name'), '900px artifact head');
      const covered = await page.evaluate((zone) => {
        const hits: string[] = [];
        for (let x = zone.x + 4; x < zone.x + zone.width; x += 4)
          for (let y = zone.y + 4; y < zone.y + zone.height; y += 4)
            for (const el of document.elementsFromPoint(x, y))
              if (el.closest('button, a, [role="tab"], [role="radio"], input, textarea') !== null)
                hits.push(el.closest('button, a, [role="tab"], [role="radio"], input, textarea')!.outerHTML.slice(0, 80));
        return [...new Set(hits)];
      }, TRAFFIC_LIGHT_ZONE);
      expect(covered).toEqual([]);
    });
  });

  test.describe('fullscreen desktop shell', () => {
    test.use({ userAgent: DESKTOP_UA });

    test('wide 1280x800: fullscreen hides traffic lights and removes the sidebar inset dynamically', async ({ page }) => {
      await page.addInitScript(() => {
        let fullScreen = true;
        const listeners = new Set<(next: boolean) => void>();
        (
          window as Window & {
            __setMockFullScreen?: (next: boolean) => void;
            cairnDesktop?: Record<string, unknown>;
          }
        ).__setMockFullScreen = (next: boolean) => {
          fullScreen = next;
          for (const listener of listeners) listener(next);
        };
        (
          window as Window & {
            cairnDesktop?: Record<string, unknown>;
          }
        ).cairnDesktop = {
          shell: {
            isFullScreen: async () => fullScreen,
            onFullScreenChange: (listener: (next: boolean) => void) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          },
        };
      });

      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto('/app?scenario=providers-fleet');

      await expect(page.locator('html')).toHaveAttribute('data-fullscreen', '');
      const teamRowPadding = await page
        .getByTestId('team-row')
        .evaluate((el) => getComputedStyle(el).paddingLeft);
      expect(Number.parseFloat(teamRowPadding)).toBeLessThanOrEqual(16);
      await expect(page.locator('.sidebar-team-name')).toBeVisible();

      await page.evaluate(() => {
        (window as Window & { __setMockFullScreen?: (next: boolean) => void }).__setMockFullScreen?.(
          false,
        );
      });
      await expect(page.locator('html')).not.toHaveAttribute('data-fullscreen', '');
      await expectClearsTrafficLights(page, page.getByTestId('sidebar-place-switcher'), 'Exited fullscreen sidebar top row');

      await page.evaluate(() => {
        (window as Window & { __setMockFullScreen?: (next: boolean) => void }).__setMockFullScreen?.(
          true,
        );
      });
      await expect(page.locator('html')).toHaveAttribute('data-fullscreen', '');
    });
  });
});
