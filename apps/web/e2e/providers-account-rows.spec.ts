import { expect, test } from '@playwright/test';
import { mockLive } from './chief-home-mock';

const QUOTA_ACTIVITY = {
  fiveHour: { runs: 0, limited: 0 },
  sevenDay: { runs: 0, limited: 0 },
  resetsAt: null,
};

const quotaProvider = (id: string, label: string, createdAt: number) => ({
  id,
  label,
  kind: 'custom',
  providerId: 'openai-codex',
  baseUrl: 'https://chatgpt.com/backend-api',
  api: 'openai-responses',
  authHeader: false,
  compat: {},
  models: [],
  createdBy: 'u1',
  createdAt,
  updatedAt: createdAt,
});

for (const theme of ['light', 'dark'] as const) {
  for (const locale of ['zh', 'en'] as const) {
    test(`R1: long quota names never clip remaining values or reset times at 800px (${theme}, ${locale})`, async ({
      page,
    }) => {
      const now = Date.now();
      const windowName = 'enterprise_international_design_and_engineering_workspace_sonnet_limit';
      const windowLabel = 'Enterprise international design and engineering workspace sonnet limit';
      await page.setViewportSize({ width: 800, height: 900 });
      await page.addInitScript(
        ({ theme, locale }) => {
          localStorage.setItem('cairn-theme', theme);
          localStorage.setItem('cairn.locale', locale);
        },
        { theme, locale },
      );
      await mockLive(page, { threads: [], messages: [] }, (path, _route, json) => {
        if (path === '/api/teams/t1/providers')
          return json({
            presets: [],
            providers: [
              quotaProvider(
                'long-quota-reset',
                'ChatGPT Pro — International Design and Engineering Workspace',
                now,
              ),
            ],
          });
        if (path === '/api/teams/t1/subscription-quota/openai-codex/long-quota-reset')
          return json({
            windows: [
              {
                name: windowName,
                utilization: 0.93,
                resetsAt: now + 73 * 3_600_000,
                observedAt: now,
              },
            ],
            activity: QUOTA_ACTIVITY,
          });
        if (path === '/api/teams/t1/model-sources') return json({ sources: [] });
        return undefined;
      });
      await page.goto('/app/settings/routing?item=provider%3Along-quota-reset');
      const quota = page.getByTestId('provider-editor').getByTestId('provider-key-quota');
      const name = quota.getByTestId('account-usage-label');
      const remaining = quota.getByTestId('account-usage-left');
      const reset = quota.getByTestId('account-usage-reset');
      await expect(name).toHaveText(windowLabel);
      await expect(quota.getByTestId('account-usage-window')).toHaveAttribute(
        'title',
        new RegExp(`^${windowLabel}`),
      );
      await expect(remaining).toHaveText(locale === 'zh' ? '剩 7%' : '7% left');
      await expect(reset).toHaveText(/\S/);
      const nameBox = await name.boundingBox();
      const barBox = await quota.getByTestId('account-usage-bar').boundingBox();
      const remainingBox = await remaining.boundingBox();
      if (nameBox === null || barBox === null || remainingBox === null)
        throw new Error('R1: the name, bar and remaining value must have measurable geometry');
      for (const box of [nameBox, barBox]) {
        expect(box.width, 'R1: the name and bar retain visible width').toBeGreaterThan(0);
        expect(
          box.y + box.height / 2,
          'R1: name, bar and remaining share one line',
        ).toBeCloseTo(remainingBox.y + remainingBox.height / 2, 0);
      }
      expect(nameBox.x + nameBox.width, 'R1: the name never overlaps the bar').toBeLessThanOrEqual(
        barBox.x,
      );
      expect(barBox.x + barBox.width, 'R1: the bar never overlaps the value').toBeLessThanOrEqual(
        remainingBox.x,
      );
      await expect(name).toHaveCSS('text-overflow', 'ellipsis');
      for (const target of [remaining, reset]) {
        await expect(target).toHaveCSS('white-space', 'nowrap');
        const geometry = await target.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const box = element.getBoundingClientRect();
          const text = range.getBoundingClientRect();
          return {
            left: box.left,
            right: box.right,
            textLeft: text.left,
            textRight: text.right,
            width: element.clientWidth,
            scrollWidth: element.scrollWidth,
            overflow: getComputedStyle(element).textOverflow,
          };
        });
        expect(geometry.overflow, 'R1: numbers are never ellipsized').not.toBe('ellipsis');
        expect(geometry.scrollWidth, 'R1: numbers are not clipped').toBeLessThanOrEqual(geometry.width);
        expect(geometry.textLeft, 'R1: glyphs fit inside their box').toBeGreaterThanOrEqual(
          geometry.left - 1,
        );
        expect(geometry.textRight, 'R1: glyphs fit inside their box').toBeLessThanOrEqual(
          geometry.right + 1,
        );
        expect(geometry.left, 'R1: numbers stay inside the viewport').toBeGreaterThanOrEqual(0);
        expect(geometry.right, 'R1: numbers stay inside the viewport').toBeLessThanOrEqual(800);
      }
      const resetBox = await reset.boundingBox();
      if (resetBox === null) throw new Error('R1: the reset time must have measurable geometry');
      expect(
        remainingBox.y + remainingBox.height / 2,
        'R1: remaining and reset share one line',
      ).toBeCloseTo(resetBox.y + resetBox.height / 2, 0);
      expect(
        remainingBox.x + remainingBox.width,
        'R1: values do not overlap',
      ).toBeLessThanOrEqual(resetBox.x);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
        'R1: no horizontal scroll at 800px',
      ).toBeLessThanOrEqual(800);
    });
  }
}

for (const theme of ['light', 'dark'] as const) {
  for (const locale of ['zh', 'en'] as const) {
    for (const width of [1440, 800]) {
      test(`C1 R1: quota tracks and readings share columns with mixed resets (${theme}, ${locale}, ${width}px)`, async ({ page }) => {
        const now = Date.now();
        await page.setViewportSize({ width, height: 900 });
        await page.addInitScript(({ theme, locale }) => {
          localStorage.setItem('cairn-theme', theme);
          localStorage.setItem('cairn.locale', locale);
        }, { theme, locale });
        await mockLive(page, { threads: [], messages: [] }, (path, _route, json) => {
          if (path === '/api/teams/t1/providers')
            return json({
              presets: [],
              providers: [quotaProvider('shared-quota', 'ChatGPT engineering', now)],
            });
          if (path === '/api/teams/t1/subscription-quota/openai-codex/shared-quota') return json({
            windows: [
              { name: 'five_hour', utilization: 0.7, resetsAt: now + 2 * 3_600_000, observedAt: now },
              { name: 'seven_day', utilization: 0.7, resetsAt: null, observedAt: now },
              { name: 'billing_period', utilization: 0.93, resetsAt: now + 73 * 3_600_000, observedAt: now },
            ],
            activity: QUOTA_ACTIVITY,
          });
          if (path === '/api/teams/t1/model-sources') return json({ sources: [] });
          return undefined;
        });
        await page.goto('/app/settings/routing?item=provider%3Ashared-quota');
        const quota = page.getByTestId('provider-editor').getByTestId('provider-key-quota');
        const rows = quota.getByTestId('account-usage-window');
        await expect(rows).toHaveCount(3);
        const geometry = await rows.evaluateAll((elements) => elements.map((row) => {
          const rect = (selector: string) => {
            const element = row.querySelector(selector);
            if (element === null) return null;
            const box = element.getBoundingClientRect();
            return { x: box.x, width: box.width };
          };
          return {
            bar: rect('[data-testid=account-usage-bar]'),
            remaining: rect('[data-testid=account-usage-left]'),
            reset: rect('[data-testid=account-usage-reset]'),
          };
        }));
        for (const row of geometry) {
          expect(row.bar?.width, 'R1: the track retains visible width').toBeGreaterThan(0);
          for (const column of ['bar', 'remaining'] as const) {
            expect(row[column]?.x, `C1: ${column} has a shared leading edge`).toBeCloseTo(geometry[0]![column]!.x, 1);
            expect(row[column]?.width, `C1: ${column} has a shared width`).toBeCloseTo(geometry[0]![column]!.width, 1);
          }
        }
        await expect(rows.nth(1).getByTestId('account-usage-reset')).toHaveText('');
        expect(geometry[2]?.reset?.x, 'C1: reset times have a fixed column').toBeCloseTo(geometry[0]!.reset!.x, 1);
        const fills = await quota.getByTestId('account-usage-bar').evaluateAll((bars) => bars.map((bar) => bar.firstElementChild!.getBoundingClientRect().width));
        expect(fills[0], 'C1: equal percentages paint equal lengths').toBeCloseTo(fills[1]!, 1);
        expect(fills[2], 'C1: less quota paints a shorter length').toBeLessThan(fills[0]!);
        expect(await page.evaluate(() => document.documentElement.scrollWidth), 'R1: no horizontal scroll').toBeLessThanOrEqual(width);
      });
    }
  }
}

for (const width of [1440, 800]) {
  for (const accountLine of [true, false]) {
    test(`OAuth and API-key provider rows share one height ${accountLine ? 'with' : 'without'} an account line (${width}px)`, async ({
      page,
    }) => {
      const now = Date.now();
      await page.setViewportSize({ width, height: 900 });
      await mockLive(page, { threads: [], messages: [] }, (path, _route, json) => {
        if (path === '/api/teams/t1/providers')
          return json({
            presets: [],
            providers: [
              {
                ...quotaProvider('chatgpt', 'ChatGPT', now),
                ...(accountLine ? { accountName: 'owner@example.com' } : {}),
              },
              {
                id: 'copilot',
                providerId: 'github-copilot',
                label: 'GitHub Copilot',
                kind: 'preset',
                baseUrl: 'https://api.githubcopilot.com',
                api: 'openai-completions',
                ...(accountLine ? { accountName: 'owner@example.org' } : {}),
                models: [{ id: 'gpt-4o', name: 'gpt-4o' }],
              },
              {
                id: 'metered',
                providerId: 'anthropic',
                label: 'Anthropic',
                kind: 'preset',
                baseUrl: 'https://api.anthropic.com',
                api: 'anthropic-messages',
                models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
              },
            ],
          });
        if (path === '/api/teams/t1/model-sources') return json({ sources: [] });
        return undefined;
      });
      await page.goto('/app/settings/routing');
      const rows = page.locator('[data-testid="provider-instance"][data-instance-id^="provider:"]');
      await expect(rows).toHaveCount(3);
      const row = (id: string) => page.locator(`[data-instance-id="provider:${id}"]`);
      await expect(row('chatgpt').getByTestId('provider-secondary')).toHaveText(
        accountLine ? 'owner@example.com · 订阅' : '订阅',
      );
      await expect(row('copilot').getByTestId('provider-secondary')).toHaveText(
        accountLine ? 'owner@example.org · 订阅' : '订阅',
      );
      await expect(row('metered').getByTestId('provider-secondary')).toHaveText('API key');
      // The settings dialog scales in; rows measured mid-scale differ in the fifth decimal.
      await page.evaluate(() =>
        Promise.all(
          document
            .getAnimations()
            .filter((a) => a.timeline === document.timeline && Number.isFinite(Number(a.effect?.getComputedTiming().endTime)))
            .map((a) => a.finished.catch(() => undefined)),
        ),
      );
      const heights = await rows.evaluateAll((list) =>
        list.map((item) => item.getBoundingClientRect().height),
      );
      expect(new Set(heights).size, `row heights ${heights.join(', ')}`).toBe(1);
    });
  }
}
