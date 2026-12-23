import { mkdirSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { mockLive } from './chief-home-mock';

const SHOT_DIR = '/Users/alice/Pictures/cairn-review/copy-as-markdown';

async function saveShot(page: Page, name: string) {
  if (process.env.CI || process.platform !== 'darwin') return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: `${SHOT_DIR}/${name}` });
}

test('markdown file artifact labels preview copy as Copy as Markdown and copies raw source', async ({
  page,
}) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(
    '/app?scenario=chief-files-markdown&artifact=team-files/att-release-notes.md&artifactName=release-notes.md',
  );

  const panel = page.getByTestId('artifact-panel');
  await expect(panel.getByTestId('file-preview-markdown')).toBeVisible();
  const copy = panel.getByTestId('artifact-copy');
  await expect(copy).toHaveAccessibleName('复制为 Markdown');
  await copy.hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText('复制为 Markdown');
  await saveShot(page, 'artifact-markdown-light.png');

  await copy.click();
  await expect(copy).toHaveAttribute('data-copied', '');
  await expect(copy).toHaveAccessibleName('已复制');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain('# 发布检查清单');
  expect(copied).toContain('- 跑完 `pnpm prepush`');
  expect(copied).toContain('[发布流程](https://example.com/release)');
  expect(copied).toContain('```sh');

  await page.emulateMedia({ colorScheme: 'dark' });
  await saveShot(page, 'artifact-markdown-dark.png');

  await panel.getByTestId('artifact-mode-source').click();
  await expect(copy).toHaveAccessibleName('复制');
});

