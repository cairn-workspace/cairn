import { expect, test } from '@playwright/test';
import { mockLive } from './chief-home-mock';
import { findLowContrast } from './contrast-probe';

const NOW = Date.now();
const MODELS = [{ id: 'current-model', name: 'Current model' }];
const PROVIDERS = [
  { id: 'unchecked', models: MODELS },
  { id: 'failed', models: MODELS },
  { id: 'passed', models: MODELS },
  { id: 'empty', models: [] },
].map(({ id, models }) => ({
  id,
  label: `Team ${id}`,
  kind: 'custom',
  providerId: 'relay-fixture',
  baseUrl: 'https://models.example.test/v1',
  api: 'openai-completions',
  authHeader: false,
  compat: {},
  models,
  configurationFingerprint: id.repeat(8),
  createdBy: 'fixture-owner',
  createdAt: NOW,
  updatedAt: NOW,
}));
const fingerprintOf = (id: string) => PROVIDERS.find((record) => record.id === id)!.configurationFingerprint;

for (const width of [1440, 800]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`A3 R1 V29: every provider status at once, fixture screenshots (${width}px, ${theme})`, async ({ page }) => {
      await page.setViewportSize({ width, height: 1100 });
      await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), theme);
      await mockLive(page, { threads: [], messages: [] }, (path, _route, json) => {
        if (path === '/api/teams/t1/providers')
          return json({ presets: [], providers: PROVIDERS, canTestConnection: true });
        if (path === '/api/teams/t1/model-sources') return json({ sources: [] });
        if (path === '/api/teams/t1/model-routing') return json({ connections: [] });
        if (path === '/api/teams/t1/providers/failed/test') return json({
          configurationFingerprint: fingerprintOf('failed'),
          status: 'failed', failure: 'network', reason: null,
          detail: null, httpStatus: null, latencyMs: null,
        });
        if (path === '/api/teams/t1/providers/passed/test') return json({
          configurationFingerprint: fingerprintOf('passed'),
          status: 'ok', failure: null, reason: null,
          detail: null, httpStatus: 200, latencyMs: 120,
        });
        return undefined;
      });
      await page.goto('/app/resources/providers');
      const list = page.getByTestId('provider-list');
      const row = (id: string) => list.locator(`[data-instance-id="provider:${id}"]`);
      const editor = page.getByTestId('provider-editor');
      for (const [id, phase] of [['failed', 'failed'], ['passed', 'passed']] as const) {
        await row(id).getByRole('button').first().click();
        await expect(editor.getByRole('heading', { name: `Team ${id}` })).toBeVisible();
        await editor.getByRole('button', { name: '测试 current-model' }).click();
        await expect(page.getByTestId('model-test-result')).toHaveAttribute('data-phase', phase);
        await page.keyboard.press('Escape');
      }
      await row('unchecked').getByRole('button').first().click();
      const providerRows = list.locator('[data-instance-id^="provider:"]');
      const marks = providerRows.getByTestId('provider-status-mark');
      await expect(marks).toHaveCount(2);
      expect(await marks.evaluateAll((elements) => elements.map((element) => element.getAttribute('data-status')).sort())).toEqual(['fail', 'warn']);
      const glyphs = await marks.evaluateAll((elements) => elements.map((element) => ({
        glyph: [...element.querySelector('svg')!.classList].find((name) => name.startsWith('lucide-')),
        name: element.getAttribute('aria-label'),
      })));
      expect(new Set(glyphs.map(({ glyph }) => glyph)).size, 'A3: the two actionable statuses have two glyphs').toBe(2);
      expect(glyphs.every(({ glyph, name }) => glyph !== undefined && Boolean(name))).toBe(true);
      for (const instance of await providerRows.all()) {
        await expect(instance.getByTestId('provider-subtitle')).toHaveCount(0);
        await expect(instance).not.toContainText(/更新|新版|最近使用|尚未使用/);
        const markCount = await instance.getByTestId('provider-status-mark').count();
        const tone = await instance.getAttribute('data-tone');
        if (markCount === 0) {
          expect(tone === 'ok' || tone === 'off').toBe(true);
          continue;
        }
        const box = await instance.boundingBox();
        const mark = await instance.getByTestId('provider-status-mark').boundingBox();
        if (box === null || mark === null) throw new Error('V29: row and status need measurable geometry');
        expect(mark.width, 'V29: the status glyph uses the 16px slot').toBe(16);
        expect(mark.x, 'V29: the status stays on the right of the row').toBeGreaterThan(box.x + box.width / 2);
      }
      const available = row('passed');
      for (const state of ['normal', 'hover', 'selected'] as const) {
        if (state === 'normal') await row('unchecked').hover();
        if (state === 'hover') await available.hover();
        if (state === 'selected') {
          await available.getByRole('button').first().click();
          await row('unchecked').hover();
        }
        await expect(available).toHaveAttribute('data-tone', 'ok');
        await expect(available.getByTestId('provider-status-mark')).toHaveCount(0);
        expect(await findLowContrast(page, '[data-instance-id="provider:passed"]'), `A3: Available row contrast (${theme})`).toEqual([]);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth), 'R1: no horizontal overflow').toBeLessThanOrEqual(width);
      const prefix = `/tmp/tidy-r17-shots/statuses-${width}-${theme}`;
      await page.screenshot({ path: `${prefix}-page.png`, fullPage: true });
      await list.screenshot({ path: `${prefix}-list.png` });
    });
  }
}
