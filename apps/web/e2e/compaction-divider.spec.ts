import { expect, test } from '@playwright/test';
import { mockLive, type Row, THREAD } from './chief-home-mock';

const NOW = Date.UTC(2026, 10, 28, 10, 0, 0);
const MARKER_ID = 'compaction-chief-home-41';

const rows: Row[] = [
  { id: 'm1', role: 'user', content: '看板拖完卡片计数不对，修一下', createdAt: NOW - 40_000 },
  {
    id: 'm2',
    role: 'assistant',
    content: '看了 run_builds 的结果：error: 计数没刷新 (src/board/count.ts:42)',
    createdAt: NOW - 30_000,
  },
  {
    id: MARKER_ID,
    role: 'system',
    content: JSON.stringify({ kind: 'compaction' }),
    createdAt: NOW - 20_000,
  },
  { id: 'm3', role: 'assistant', content: '修好了。', createdAt: NOW - 10_000 },
];

const segment = {
  messages: [
    {
      id: 'm1',
      role: 'user',
      text: '看板拖完卡片计数不对，修一下',
      createdAt: NOW - 40_000,
    },
    {
      id: 'm2',
      role: 'assistant',
      text: '看了 run_builds 的结果：error: 计数没刷新 (src/board/count.ts:42)',
      createdAt: NOW - 30_000,
    },
  ],
  truncated: false,
  nextBefore: null,
};

async function open(
  page: import('@playwright/test').Page,
  opts: { theme?: 'light' | 'dark'; segmentStatus?: number } = {},
) {
  if (opts.theme !== undefined) {
    await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), opts.theme);
  }
  await mockLive(page, { threads: [THREAD], messages: rows }, (path, route, json) => {
    if (!path.includes(`/compactions/${MARKER_ID}`)) return undefined;
    if (route.request().method() !== 'GET') return undefined;
    if (opts.segmentStatus !== undefined) {
      return json({ error: 'compaction not found' }, opts.segmentStatus);
    }
    return json(segment);
  });
  await page.goto('/app');
  return page.getByTestId('home-c');
}

test('the divider marks where compaction happened and opens the original', async ({ page }) => {
  const home = await open(page);
  const divider = home.getByTestId('chief-compaction-divider');
  await expect(divider).toBeVisible();
  await expect(divider).toContainText('较早的对话已压缩');
  await expect(home.getByText('较早的对话已压缩')).toHaveCount(1);
  await home.getByTestId('chief-compaction-open').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const original = page.getByTestId('compaction-dialog-text');
  await expect(original.locator('[data-slot=message-bubble][data-side=owner]')).toHaveText(
    '看板拖完卡片计数不对，修一下',
  );
  await expect(original.locator('[data-slot=message-bubble][data-side=coordinator]')).toContainText(
    'src/board/count.ts:42',
  );
  await expect(original).not.toContainText('[user]');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('the divider and dialog read in dark mode', async ({ page }) => {
  const home = await open(page, { theme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(home.getByTestId('chief-compaction-divider')).toBeVisible();
  await home.getByTestId('chief-compaction-open').click();
  await expect(page.getByTestId('compaction-dialog-text')).toBeVisible();
});

test('at 390px the divider and the dialog still fit', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const home = await open(page);
  const divider = home.getByTestId('chief-compaction-divider');
  await expect(divider).toBeVisible();
  const box = await divider.boundingBox();
  expect(box?.width ?? 0).toBeLessThanOrEqual(390);
  await home.getByTestId('chief-compaction-open').click();
  await expect(page.getByTestId('compaction-dialog-text')).toBeVisible();
  const dialogBox = await page.getByRole('dialog').boundingBox();
  expect(dialogBox?.width ?? 0).toBeLessThanOrEqual(390);
});

test('a failed segment read shows an error inside the dialog, not a blank panel', async ({
  page,
}) => {
  const home = await open(page, { segmentStatus: 404 });
  await home.getByTestId('chief-compaction-open').click();
  await expect(page.getByTestId('compaction-dialog-error')).toBeVisible();
});
