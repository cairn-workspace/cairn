import { expect, type Page, test } from '@playwright/test';
import { HISTORY, mockLive, PROJECT, TASK, THREAD } from './chief-home-mock';

const SITE = { ...PROJECT, id: 'proj-2', name: 'cairn-site', repoName: 'cairn-site' };

const composer = (page: Page) => page.getByTestId('home-c').getByTestId('chief-composer-input');

async function mockWorld(page: Page, messages: typeof HISTORY = []) {
  await mockLive(page, {
    threads: [THREAD],
    messages,
    todos: [TASK],
    projects: [PROJECT, SITE],
  });
}

async function raiseToast(page: Page) {
  await composer(page).click();
  await page.evaluate(() => {
    const input = document.querySelector('[data-testid=home-c] [data-testid=chief-composer-input]');
    if (!(input instanceof HTMLElement) || !input.isContentEditable) throw new Error('no home composer');
    const files = new DataTransfer();
    files.items.add(new File([new Uint8Array(3)], 'evil.exe', { type: 'application/x-msdownload' }));
    input.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: files, bubbles: true, cancelable: true }),
    );
  });
  await page.getByRole('button', { name: '移除附件：evil.exe' }).click();
  await expect(page.getByRole('button', { name: '移除附件：evil.exe' })).toHaveCount(0);
}

test('the home composer is one text box: no project chip and no save-as-draft', async ({
  page,
}) => {
  await mockWorld(page);
  await page.goto('/app');
  await expect(composer(page)).toBeVisible();
  await expect(page.getByTestId('home-c').getByTestId('chief-project-chip')).toHaveCount(0);
  await expect(page.getByTestId('composer-save-draft')).toHaveCount(0);
});

test('a toast lands over the main column, clear of the sidebar and the composer', async ({
  page,
}) => {
  await mockWorld(page, HISTORY);
  await page.goto('/app');
  await raiseToast(page);
  const toast = page.locator('[data-sonner-toast]').first();
  await expect(toast).toBeVisible();
  await page.waitForTimeout(500);
  const box = (await toast.boundingBox())!;
  const sidebar = (await page.locator('.board-sidebar').boundingBox())!;
  const composerBox = (await page.getByTestId('home-c').locator('.chief-composer').boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(sidebar.x + sidebar.width);
  expect(box.y + box.height).toBeLessThanOrEqual(composerBox.y);
  const toaster = page.locator('[data-sonner-toaster]');
  await expect(toaster).toHaveAttribute('data-y-position', 'bottom');
  await expect(toaster).toHaveAttribute('data-x-position', 'right');
  expect(page.viewportSize()!.width - (box.x + box.width)).toBeCloseTo(16, 0);
  await expect(toast.locator('[data-close-button]')).toBeVisible();
});
