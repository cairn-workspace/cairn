import { expect, type Page, test } from '@playwright/test';

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const LOAD_CLS_BUDGET = 0.1;

interface LcpRecord {
  startTime: number;
  size: number;
  tag: string;
  testId: string | null;
}

interface SurfaceVitalsRecord {
  lcp: LcpRecord | null;
  fcpMs: number | null;
  cls: number;
}

async function installSurfaceVitalsObserver(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __c37Lcp?: LcpRecord | null;
      __c37Fcp?: number | null;
      __c37Cls?: number;
      __c37LcpObserver?: PerformanceObserver;
      __c37PaintObserver?: PerformanceObserver;
      __c37ClsObserver?: PerformanceObserver;
    };
    w.__c37Lcp = null;
    w.__c37Fcp = null;
    w.__c37Cls = 0;

    const lcpObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const lcp = entry as PerformanceEntry & { size?: number; element?: Element | null };
        w.__c37Lcp = {
          startTime: lcp.startTime,
          size: lcp.size ?? 0,
          tag: lcp.element?.tagName.toLowerCase() ?? 'unknown',
          testId: lcp.element?.getAttribute('data-testid') ?? null,
        };
      }
    });
    lcpObserver.observe({ type: 'largest-contentful-paint', buffered: true });
    w.__c37LcpObserver = lcpObserver;

    const paintObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.name === 'first-contentful-paint') {
          w.__c37Fcp = entry.startTime;
        }
      }
    });
    paintObserver.observe({ type: 'paint', buffered: true });
    w.__c37PaintObserver = paintObserver;

    const clsObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const shift = entry as PerformanceEntry & { value?: number; hadRecentInput?: boolean };
        if (!(shift.hadRecentInput ?? false)) {
          w.__c37Cls = (w.__c37Cls ?? 0) + (shift.value ?? 0);
        }
      }
    });
    clsObserver.observe({ type: 'layout-shift', buffered: true });
    w.__c37ClsObserver = clsObserver;
  });
}

async function readSurfaceVitals(page: Page, surface: string): Promise<number> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  const vitals = await page.evaluate((): SurfaceVitalsRecord & { ttfbMs: number } => {
    const w = window as unknown as {
      __c37Lcp?: LcpRecord | null;
      __c37Fcp?: number | null;
      __c37Cls?: number;
      __c37LcpObserver?: PerformanceObserver;
      __c37PaintObserver?: PerformanceObserver;
      __c37ClsObserver?: PerformanceObserver;
    };
    for (const entry of w.__c37LcpObserver?.takeRecords() ?? []) {
      const item = entry as PerformanceEntry & { size?: number; element?: Element | null };
      w.__c37Lcp = {
        startTime: item.startTime,
        size: item.size ?? 0,
        tag: item.element?.tagName.toLowerCase() ?? 'unknown',
        testId: item.element?.getAttribute('data-testid') ?? null,
      };
    }
    for (const entry of w.__c37PaintObserver?.takeRecords() ?? []) {
      if (entry.name === 'first-contentful-paint') {
        w.__c37Fcp = entry.startTime;
      }
    }
    for (const entry of w.__c37ClsObserver?.takeRecords() ?? []) {
      const shift = entry as PerformanceEntry & { value?: number; hadRecentInput?: boolean };
      if (!(shift.hadRecentInput ?? false)) {
        w.__c37Cls = (w.__c37Cls ?? 0) + (shift.value ?? 0);
      }
    }
    const nav = performance.getEntriesByType('navigation')[0] as
      | PerformanceNavigationTiming
      | undefined;
    return {
      lcp: w.__c37Lcp ?? null,
      fcpMs: w.__c37Fcp ?? null,
      cls: w.__c37Cls ?? 0,
      ttfbMs: nav?.responseStart ?? 0,
    };
  });
  expect(vitals.lcp, `C37: ${surface} produced no largest-contentful-paint entry`).not.toBeNull();
  const fcpLabel = vitals.fcpMs !== null ? `${vitals.fcpMs.toFixed(1)}ms` : 'n/a';
  console.log(
    `[C37] ${surface}: LCP=${vitals.lcp!.startTime.toFixed(1)}ms, CLS=${vitals.cls.toFixed(4)}, FCP=${fcpLabel}, TTFB=${vitals.ttfbMs.toFixed(1)}ms (tag=${vitals.lcp!.tag}, testId=${vitals.lcp!.testId ?? 'none'})`,
  );
  expect(
    vitals.cls,
    `C37: ${surface} load CLS=${vitals.cls.toFixed(4)} exceeded ${LOAD_CLS_BUDGET}`,
  ).toBeLessThanOrEqual(LOAD_CLS_BUDGET);
  return vitals.lcp!.startTime;
}

test.describe('C37: load CLS <= 0.1 on fixture stack', () => {
  test('opening Coordinator home, tasks panel, settings and thread panel keeps load CLS under budget', async ({
    page,
  }) => {
    await installSurfaceVitalsObserver(page);

    await page.goto('/app?scenario=home-c');
    await expect(page.getByTestId('home-c').getByTestId('chief-stream')).toBeVisible();
    await expect(page.getByTestId('home-c').locator('.chief-composer')).toBeVisible();
    await readSurfaceVitals(page, 'Coordinator home');

    await page.goto('/app?scenario=home-c&pane=tasks');
    await expect(page.getByRole('complementary', { name: '任务' }).getByTestId('tasks-section').first()).toBeVisible();
    await readSurfaceVitals(page, 'Tasks panel');

    await page.goto('/app/settings/routing?scenario=model-routing');
    await expect(page.getByTestId('provider-instance').first()).toBeVisible();
    await readSurfaceVitals(page, 'Settings routing');

    await page.goto('/app/settings/account?scenario=01');
    await expect(page.getByTestId('account-appearance')).toBeVisible();
    await readSurfaceVitals(page, 'Settings account');
  });
});
