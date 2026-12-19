import { expect, test } from '@playwright/test';
import { HISTORY, mockLive, THREAD } from './chief-home-mock';

function interactivePrototypeHtml(label: string, tall = false) {
  const spacer = tall
    ? '<div style="height: 820px; padding-top: 24px; color: #6b7280; font-size: 13px;">长页面滚动区</div>'
    : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 24px; background: #fafafa; color: #111827; }
    .card { max-width: 460px; border: 1px solid #e5e7eb; border-radius: 14px; background: #fff; padding: 20px; }
    h2 { margin: 0 0 12px; font-size: 18px; }
    .stats { display: flex; gap: 16px; margin-bottom: 16px; font-size: 14px; color: #4b5563; }
    button { background: #111827; color: #fff; border: 0; border-radius: 8px; padding: 8px 14px; font-size: 14px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h2>${label}</h2>
    <div class="stats">
      <span>初始化次数: <strong id="boot-count">0</strong></span>
      <span>交互计数: <strong id="click-count">0</strong></span>
    </div>
    <button id="inc-btn" type="button">+1 保持状态</button>
    ${spacer}
  </div>
  <script>
    window.__bootCount = (window.__bootCount || 0) + 1;
    var clicks = 0;
    document.getElementById('boot-count').textContent = String(window.__bootCount);
    document.getElementById('inc-btn').addEventListener('click', function () {
      clicks += 1;
      document.getElementById('click-count').textContent = String(clicks);
    });
  </script>
</body>
</html>`;
}

test('latest single HTML stays inline (capped 560px) across follow-up chat while history retires to cards and right panel keeps alive', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const oldId = 'team-1/old-report.html';
  const latestId = 'team-1/latest-single.html';
  const htmlFetchCounts: Record<string, number> = { [oldId]: 0, [latestId]: 0 };
  const baseTs = Date.UTC(2026, 11, 18, 7, 20, 0);

  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [
        ...HISTORY,
        {
          id: 'm-old-html',
          role: 'assistant',
          content: `上一版报告已完成：\n![旧版方案报告](attachment:${oldId})`,
          createdAt: baseTs,
        },
        {
          id: 'm-latest-html',
          role: 'assistant',
          content: `已更新新版原型：\n![最新版看板原型](attachment:${latestId})`,
          createdAt: baseTs + 60_000,
        },
        {
          id: 'm-follow-user',
          role: 'user',
          content: '收到，继续文本讨论',
          createdAt: baseTs + 120_000,
        },
        {
          id: 'm-follow-chief',
          role: 'assistant',
          content: '好的，后续纯文字讨论期间当前最新这版仍保持展开直看。',
          createdAt: baseTs + 180_000,
        },
      ],
    },
    (path, route) => {
      const isGet = route.request().method() === 'GET';
      if (path === '/api/attachments/old-report') {
        if (isGet) htmlFetchCounts[oldId] += 1;
        return route.fulfill({
          contentType: 'text/html',
          body: interactivePrototypeHtml('旧版方案报告'),
        });
      }
      if (path === '/api/attachments/latest-single') {
        if (isGet) htmlFetchCounts[latestId] += 1;
        return route.fulfill({
          contentType: 'text/html',
          body: interactivePrototypeHtml('最新版看板原型', true),
        });
      }
      return undefined;
    },
  );

  await page.goto('/app');
  await expect(page.locator('[data-testid="chief-stream"] iframe')).toHaveCount(1);
  await expect(page.getByTestId('chat-artifact-html-open')).toHaveCount(2);

  const inlineFrame = page.frameLocator('[data-testid="chat-artifact-html-frame"]');
  await expect(inlineFrame.locator('h2')).toHaveText('最新版看板原型');
  await expect(inlineFrame.locator('#boot-count')).toHaveText('1');
  await inlineFrame.locator('#inc-btn').click();
  await inlineFrame.locator('#inc-btn').click();
  await expect(inlineFrame.locator('#click-count')).toHaveText('2');

  const frameBox = await page.getByTestId('chat-artifact-html-frame').boundingBox();
  expect(frameBox?.height).toBe(560);
  expect(htmlFetchCounts).toEqual({ [oldId]: 0, [latestId]: 1 });

  const openButtons = page.getByTestId('chat-artifact-html-open');
  await openButtons.nth(1).click();
  await expect(page.getByTestId('artifact-panel')).toBeVisible();
  const panelFrame = page.frameLocator('[data-testid="design-frame"]');
  await expect(panelFrame.locator('h2')).toHaveText('最新版看板原型');
  await expect(panelFrame.locator('#boot-count')).toHaveText('1');
  await panelFrame.locator('#inc-btn').click();
  await panelFrame.locator('#inc-btn').click();
  await panelFrame.locator('#inc-btn').click();
  await expect(panelFrame.locator('#click-count')).toHaveText('3');

  await page.getByTestId('artifact-close').click();
  await expect(page.getByTestId('artifact-panel')).toHaveCount(0);
  await expect(page.locator('[data-slot="docked-panel-slot"]')).toHaveAttribute('hidden', '');

  await openButtons.nth(1).click();
  await expect(page.getByTestId('artifact-panel')).toBeVisible();
  await expect(panelFrame.locator('#boot-count')).toHaveText('1');
  await expect(panelFrame.locator('#click-count')).toHaveText('3');

  await page.getByTestId('artifact-close').click();
  await expect(page.getByTestId('artifact-panel')).toHaveCount(0);
  await openButtons.nth(0).click();
  await expect(panelFrame.locator('h2')).toHaveText('旧版方案报告');
  await expect(panelFrame.locator('#boot-count')).toHaveText('1');

  await page.getByTestId('artifact-close').click();
  await expect(page.getByTestId('artifact-panel')).toHaveCount(0);
  await openButtons.nth(1).click();
  await expect(panelFrame.locator('h2')).toHaveText('最新版看板原型');
  await expect(panelFrame.locator('#boot-count')).toHaveText('1');
  await expect(panelFrame.locator('#click-count')).toHaveText('3');

  await page.getByTestId('artifact-close').click();
  await expect(page.getByTestId('artifact-panel')).toHaveCount(0);
  await page.getByTestId('drawer-toggle').click();
  await expect(page.getByTestId('drawer-tab-tasks')).toBeVisible();
  await openButtons.nth(1).click();
  await expect(panelFrame.locator('#boot-count')).toHaveText('1');
  await expect(panelFrame.locator('#click-count')).toHaveText('3');
  expect(htmlFetchCounts[oldId]).toBe(1);
  expect(htmlFetchCounts[latestId]).toBe(1);
});

test('multi-HTML message collapses all prototypes (including earlier messages) to lightweight entry cards with zero initial fetches', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const id0 = 'team-1/proto-prev.html';
  const id1 = 'team-1/proto-alpha.html';
  const id2 = 'team-1/proto-beta.html';
  const id3 = 'team-1/proto-gamma.html';
  const htmlFetchCounts: Record<string, number> = { [id0]: 0, [id1]: 0, [id2]: 0, [id3]: 0 };
  const baseTs = Date.UTC(2026, 11, 18, 7, 25, 0);

  const multiMessage = [
    '已生成三套交互原型，请在右侧沙箱面板对比：',
    `![方案 Alpha 控制台](attachment:${id1})`,
    `![方案 Beta 工作台](attachment:${id2})`,
    `![方案 Gamma 概览](attachment:${id3})`,
  ].join('\n\n');

  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [
        ...HISTORY,
        {
          id: 'm-prev-single',
          role: 'assistant',
          content: `早先的单页草案：\n![旧版单页草案](attachment:${id0})`,
          createdAt: baseTs,
        },
        {
          id: 'm-multi-protos',
          role: 'assistant',
          content: multiMessage,
          createdAt: baseTs + 60_000,
        },
      ],
    },
    (path, route) => {
      const isGet = route.request().method() === 'GET';
      if (path === '/api/attachments/proto-prev') {
        if (isGet) htmlFetchCounts[id0] += 1;
        return route.fulfill({ contentType: 'text/html', body: interactivePrototypeHtml('旧版单页草案') });
      }
      if (path === '/api/attachments/proto-alpha') {
        if (isGet) htmlFetchCounts[id1] += 1;
        return route.fulfill({ contentType: 'text/html', body: interactivePrototypeHtml('方案 Alpha 控制台') });
      }
      if (path === '/api/attachments/proto-beta') {
        if (isGet) htmlFetchCounts[id2] += 1;
        return route.fulfill({ contentType: 'text/html', body: interactivePrototypeHtml('方案 Beta 工作台') });
      }
      if (path === '/api/attachments/proto-gamma') {
        if (isGet) htmlFetchCounts[id3] += 1;
        return route.fulfill({ contentType: 'text/html', body: interactivePrototypeHtml('方案 Gamma 概览') });
      }
      return undefined;
    },
  );

  await page.goto('/app');
  await expect(page.getByTestId('chat-artifact-html-open')).toHaveCount(4);
  await expect(page.locator('[data-testid="chief-stream"] iframe')).toHaveCount(0);
  expect(htmlFetchCounts).toEqual({ [id0]: 0, [id1]: 0, [id2]: 0, [id3]: 0 });
});

test('Scheme A unifies historical HTML, failed latest HTML fallback, extensionless HTML, and files with zero 390px overflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const baseTs = Date.UTC(2026, 11, 18, 7, 30, 0);
  let latestFailHits = 0;

  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [
        {
          id: 'm-files',
          role: 'assistant',
          content: [
            '已整理文件与报告：',
            '![验收报告无后缀](attachment:no-ext-html)',
            '![q4-architecture-review-summary.md](attachment:team-1/att-md.md)',
            '![mobile-bottom-liquid-glass-pill-and-composer-layout-acceptance-verification-report-v3-final.html](attachment:team-1/att-long.html)',
          ].join('\n\n'),
          createdAt: baseTs,
        },
        {
          id: 'm-hist-html',
          role: 'assistant',
          content: '上轮历史报告：\n\n![cairn-macos-notification-icon-proof.html](attachment:team-1/hist-proof.html)',
          createdAt: baseTs + 30_000,
        },
        {
          id: 'm-latest-fail',
          role: 'assistant',
          content: '最新报告：\n\n![prototype-needs-input-acceptance-proof.html](attachment:team-1/latest-fail.html)',
          createdAt: baseTs + 60_000,
        },
      ],
    },
    (path, route, json) => {
      if (path === '/api/attachments/no-ext-html/artifact') {
        return json({
          todoId: 'todo-1',
          fileName: 'acceptance-summary.html',
          kind: 'page',
          versionId: 'v1',
          versionSeq: 1,
          versionCount: 1,
          openComments: 0,
        });
      }
      if (path === '/api/attachments/latest-fail') {
        latestFailHits += 1;
        if (latestFailHits === 1) {
          return route.fulfill({ status: 500, contentType: 'text/plain', body: 'boom' });
        }
        return route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: interactivePrototypeHtml('prototype-needs-input-acceptance-proof'),
        });
      }
      if (path === '/api/attachments/hist-proof') {
        return route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: interactivePrototypeHtml('cairn-macos-notification-icon-proof'),
        });
      }
      if (path === '/api/attachments/no-ext-html') {
        return route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: interactivePrototypeHtml('acceptance-summary'),
        });
      }
      if (path === '/api/attachments/att-md') {
        return route.fulfill({
          status: 200,
          contentType: 'text/markdown',
          body: '# Q4 Review\n\nAll good.',
        });
      }
      return undefined;
    },
  );

  await page.goto('/app');
  await expect(page.locator('[data-testid="chief-stream"] iframe')).toHaveCount(0);

  const histCard = page
    .locator('[data-attachment-card="true"]')
    .filter({ hasText: 'cairn-macos-notification-icon-proof' });
  const failCard = page
    .locator('[data-attachment-card="true"]')
    .filter({ hasText: 'prototype-needs-input-acceptance-proof' });
  const noExtCard = page
    .locator('[data-attachment-card="true"]')
    .filter({ hasText: 'acceptance-summary' });
  const mdCard = page
    .locator('[data-attachment-card="true"]')
    .filter({ hasText: 'q4-architecture-review-summary' });

  await expect(histCard).toBeVisible();
  await expect(failCard).toBeVisible();
  await expect(noExtCard).toBeVisible();
  await expect(mdCard).toBeVisible();

  const inspectCard = async (locator: ReturnType<typeof page.locator>) =>
    locator.evaluate((el) => {
      const cs = getComputedStyle(el);
      const slot = el.querySelector('[data-slot="attachment-card-icon"]');
      const slotCs = slot ? getComputedStyle(slot) : null;
      const slotBox = slot?.getBoundingClientRect();
      const arrow = el.querySelector('[data-slot="attachment-card-arrow"]');
      const title = el.querySelector('[data-testid="chat-prototype-title"], [data-testid="chat-artifact-title"]');
      const meta = el.querySelector('[data-testid="chat-artifact-meta"]');
      return {
        kind: el.getAttribute('data-attachment-kind'),
        borderRadius: cs.borderRadius,
        backgroundColor: cs.backgroundColor,
        boxShadow: cs.boxShadow,
        height: Math.round(el.getBoundingClientRect().height),
        slotWidth: slotBox ? Math.round(slotBox.width) : 0,
        slotHeight: slotBox ? Math.round(slotBox.height) : 0,
        slotBoxShadow: slotCs?.boxShadow ?? null,
        hasArrow: arrow !== null,
        title: title?.textContent?.trim() ?? '',
        subtitle: meta?.textContent?.trim() ?? '',
      };
    });

  const histStats = await inspectCard(histCard);
  const failStats = await inspectCard(failCard);
  const noExtStats = await inspectCard(noExtCard);
  const mdStats = await inspectCard(mdCard);

  expect(histStats.borderRadius).toBe('12px');
  expect(histStats.boxShadow).not.toBe('none');
  expect(histStats.slotWidth).toBe(36);
  expect(histStats.slotHeight).toBe(36);
  expect(histStats.slotBoxShadow).toBe('none');
  expect(histStats.subtitle).toBe('HTML · 在面板预览');
  expect(histStats.hasArrow).toBe(true);

  expect(failStats).toEqual({
    ...histStats,
    title: 'prototype-needs-input-acceptance-proof',
  });

  expect(noExtStats.kind).toBe('html');
  expect(noExtStats.title).toBe('acceptance-summary');
  expect(noExtStats.subtitle).toBe('HTML · 在面板预览');
  expect(noExtStats.borderRadius).toBe(histStats.borderRadius);
  expect(noExtStats.boxShadow).toBe(histStats.boxShadow);

  expect(mdStats.borderRadius).toBe(histStats.borderRadius);
  expect(mdStats.backgroundColor).toBe(histStats.backgroundColor);
  expect(mdStats.boxShadow).toBe(histStats.boxShadow);
  expect(mdStats.subtitle).toBe('Markdown');
  expect(mdStats.hasArrow).toBe(true);

  await failCard.click();
  const panel = page.getByTestId('artifact-panel');
  await expect(panel).toBeVisible();
  await expect(failCard).toHaveAttribute('data-active', 'true');
  const failActiveOutline = await failCard.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { style: cs.outlineStyle, width: cs.outlineWidth };
  });
  expect(failActiveOutline).toEqual({ style: 'solid', width: '1px' });

  const retryBtn = panel.getByTestId('query-error').getByRole('button', { name: '重试' });
  await expect(retryBtn).toBeVisible();
  await retryBtn.click();
  const panelFrame = page.frameLocator('[data-testid="design-frame"]');
  await expect(panelFrame.locator('h2')).toHaveText('prototype-needs-input-acceptance-proof');
  const recoveredInline = page.locator('[data-testid="chat-artifact-html"][data-immersive-html="true"]');
  await expect(recoveredInline).toBeVisible();
  await expect(recoveredInline).toHaveAttribute('data-active', 'true');

  await histCard.click();
  await expect(panelFrame.locator('h2')).toHaveText('cairn-macos-notification-icon-proof');
  await expect(histCard).toHaveAttribute('data-active', 'true');
  const histActiveOutline = await histCard.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { style: cs.outlineStyle, width: cs.outlineWidth };
  });
  expect(histActiveOutline).toEqual({ style: 'solid', width: '1px' });

  await page.getByTestId('artifact-close').click();
  await expect(panel).toHaveCount(0);

  await page.setViewportSize({ width: 800, height: 844 });
  await expect
    .poll(() =>
      page.evaluate(() => ({
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
        cardWidthsOk: [...document.querySelectorAll('[data-attachment-card="true"]')].every(
          (el) => el.getBoundingClientRect().right <= window.innerWidth,
        ),
      })),
    )
    .toEqual({ overflowX: false, cardWidthsOk: true });
});
