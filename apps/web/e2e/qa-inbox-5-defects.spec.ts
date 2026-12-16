import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { mockLive, PROJECT, TASK, THREAD } from './chief-home-mock.js';
import { settleTransitions } from './helpers.js';

const SHOT_DIR = process.env.QA_SHOT_DIR ?? '';
const VIEWPORTS = [
  { key: '1440-light', width: 1440, height: 900, theme: 'light' as const },
  { key: '1440-dark', width: 1440, height: 900, theme: 'dark' as const },
  { key: '390-light', width: 390, height: 844, theme: 'light' as const },
  { key: '390-dark', width: 390, height: 844, theme: 'dark' as const },
] as const;

async function prepareViewport(
  page: Page,
  vp: (typeof VIEWPORTS)[number],
): Promise<void> {
  await page.setViewportSize({ width: vp.width, height: vp.height });
  await page.emulateMedia({ colorScheme: vp.theme, reducedMotion: 'reduce' });
  await page.addInitScript(
    (theme) => localStorage.setItem('cairn-theme', theme),
    vp.theme,
  );
}

async function snap(page: Page, name: string): Promise<void> {
  if (SHOT_DIR === '') return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await settleTransitions(page);
  await page.screenshot({ path: join(SHOT_DIR, `${name}.png`), animations: 'disabled' });
}

test.describe('QA Inbox 5 UI defects', () => {
  for (const vp of VIEWPORTS) {
    test(`Defect 1 (qa-eec51fb3f8b1) schedules list distinguishes Cairn Coordinator cron rows (${vp.key})`, async ({
      page,
    }) => {
      await prepareViewport(page, vp);
      const now = Date.UTC(2026, 11, 16, 10, 0);
      const schedules = [
        {
          id: 'sched-hourly',
          teamId: 't1',
          projectId: PROJECT.id,
          todoId: null,
          chiefThreadId: THREAD.id,
          kind: 'cron',
          cron: '15 * * * *',
          prompt: '# 巡检 Cairn 生产健康与 qa-inbox 缺陷\n检查 15 项健康门禁并同步 findings.json',
          enabled: false,
          at: null,
          tz: 'Asia/Shanghai',
          nextRunAt: null,
          lastRunAt: now - 3_600_000,
          lastRunStatus: 'completed',
          lastRunError: null,
          pausedReason: 'human_takeover',
          createdBy: 'u1',
          todo: null,
          thread: { id: THREAD.id, title: 'Cairn', projectName: 'Cairn' },
        },
        {
          id: 'sched-4h',
          teamId: 't1',
          projectId: PROJECT.id,
          todoId: null,
          chiefThreadId: THREAD.id,
          kind: 'cron',
          cron: '0 */4 * * *',
          prompt: '- 定时回归 4 视口浅深色截图与交付面板\n输出对比报告',
          enabled: false,
          at: null,
          tz: 'Asia/Shanghai',
          nextRunAt: null,
          lastRunAt: now - 14_400_000,
          lastRunStatus: 'completed',
          lastRunError: null,
          pausedReason: 'human_takeover',
          createdBy: 'u1',
          todo: null,
          thread: { id: THREAD.id, title: 'Cairn', projectName: 'Cairn' },
        },
      ];
      await mockLive(
        page,
        { threads: [THREAD], messages: [], todos: [TASK] },
        (path, _route, json) => (path === '/api/schedules' ? json(schedules) : undefined),
      );
      await page.goto('/app/schedules');
      const rows = page.locator('[data-slot="schedule-row"]');
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0)).toContainText('巡检 Cairn 生产健康与 qa-inbox 缺陷');
      await expect(rows.nth(0)).toContainText('Cairn · 每小时运行 · 你接管了对话，自动化已暂停');
      await expect(rows.nth(1)).toContainText('定时回归 4 视口浅深色截图与交付面板');
      await expect(rows.nth(1)).toContainText('Cairn · 每 4 小时 · 你接管了对话，自动化已暂停');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await snap(page, `d1-schedules-${vp.key}`);
    });
  }

  for (const vp of VIEWPORTS) {
    test(`Defect 2 (qa-31412934b413) SelectionQuoteBox stays below line 2+ without covering line 1 header (${vp.key})`, async ({
      page,
    }) => {
      await prepareViewport(page, vp);
      const messages = [
        { id: 'm1', role: 'user', content: '把最新改动合入并汇报结果', createdAt: 10 },
        {
          id: 'm2',
          role: 'assistant',
          content:
            '合入 feat/quote-select-no-btw（#71 选区/SelectTrigger 统一）已处理完成。\n已按门禁流程把对应提交合入 main，冲突处理统一成全站下拉样式并清理了旧样式，未改动 UI v2 和设置页主从布局。\n后续验证已全部通过。',
          createdAt: 20,
        },
      ];
      await mockLive(page, { threads: [THREAD], messages, todos: [TASK] });
      await page.goto('/app');
      const source = page.locator('[data-reply-source="m2"]');
      await expect(source).toBeVisible();

      const geometry = await source.evaluate((el) => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let firstLineRect: { top: number; bottom: number; left: number; right: number } | null = null;
        let line2Range: { x0: number; x1: number; y: number; top: number; bottom: number } | null = null;
        let node = walker.nextNode();
        while (node !== null) {
          const text = node.textContent ?? '';
          if (firstLineRect === null) {
            const idx = text.search(/\S/);
            if (idx !== -1) {
              const r = document.createRange();
              r.setStart(node, idx);
              r.setEnd(node, Math.min(idx + 1, text.length));
              const b = r.getBoundingClientRect();
              if (b.height > 0) firstLineRect = { top: b.top, bottom: b.bottom, left: b.left, right: b.right };
            }
          }
          const hit = text.indexOf('按门禁流程把对应提交');
          if (hit !== -1) {
            const r = document.createRange();
            r.setStart(node, hit);
            r.setEnd(node, hit + '按门禁流程把对应提交'.length);
            const b = r.getBoundingClientRect();
            line2Range = {
              x0: b.left + 2,
              x1: b.right - 2,
              y: b.top + b.height / 2,
              top: b.top,
              bottom: b.bottom,
            };
          }
          node = walker.nextNode();
        }
        return { firstLineRect, line2Range };
      });
      expect(geometry.firstLineRect).not.toBeNull();
      expect(geometry.line2Range).not.toBeNull();

      await page.mouse.move(geometry.line2Range!.x0, geometry.line2Range!.y);
      await page.mouse.down();
      await page.mouse.move(geometry.line2Range!.x1, geometry.line2Range!.y, { steps: 6 });
      await page.mouse.up();

      const quoteBox = page.getByTestId('selection-quote-box');
      await expect(quoteBox).toBeVisible();
      const input = quoteBox.getByTestId('selection-quote-input');
      await input.fill('引用测试：请确认是否\n已清理旧样式');

      const boxRect = await quoteBox.boundingBox();
      expect(boxRect).not.toBeNull();
      expect(boxRect!.y).toBeGreaterThanOrEqual(geometry.firstLineRect!.bottom - 1);
      expect(boxRect!.y).toBeGreaterThanOrEqual(geometry.line2Range!.bottom - 1);
      await snap(page, `d2-quote-box-${vp.key}`);
    });
  }

  for (const vp of VIEWPORTS) {
    test(`Defect 3 (qa-9864c3742782) failed task detail drawer shows settled interrupted trace, never 正在思考 (${vp.key})`, async ({
      page,
    }) => {
      await prepareViewport(page, vp);
      const failedTodo = {
        ...TASK,
        id: 'todo-failed-qa',
        title: '修复 Coordinator 无法加载问题',
        phase: 'failed' as const,
        latestBuildId: 'sess-failed-qa',
      };
      const at = Date.now() - 60_000;
      const rec = (globalSeq: number, kind: string, payload: unknown) => ({
        sessionId: failedTodo.latestBuildId,
        runEpoch: 1,
        oarSeq: globalSeq,
        globalSeq,
        at: at + globalSeq * 1000,
        kind,
        payload,
      });
      const records = [
        rec(1, 'user', { event: 'user_message', input: '检查线上异常并修复后走门禁合入 main。' }),
        rec(2, 'tool', { name: 'read_file', input: { path: 'apps/web/src/App.tsx' }, output: { ok: true }, endedAt: at + 2500 }),
        rec(3, 'tool', { name: 'bash', input: { command: 'pnpm -r typecheck' }, output: { exit: 0 }, endedAt: at + 3500 }),
        rec(4, 'thinking', { delta: { text: '分析模型 API 返回码并准备重试' } }),
        rec(5, 'error', { message: '服务商不接受这个 API key', code: 'invalid_api_key' }),
      ];
      await mockLive(
        page,
        { threads: [THREAD], messages: [], todos: [failedTodo] },
        (path, _route, json) =>
          path === `/api/oar/sessions/${failedTodo.latestBuildId}/records`
            ? json({
                sessionId: failedTodo.latestBuildId,
                records,
                checkpoint: null,
                latestGlobalSeq: 5,
                nextBeforeSeq: null,
              })
            : undefined,
      );
      await page.goto(`/app?pane=tasks&task=${failedTodo.id}`);
      const stepsBar = page.getByTestId('oar-stream-steps');
      await expect(stepsBar).toBeVisible();
      await expect(stepsBar).toContainText('已在第 3 步中断');
      await expect(stepsBar).not.toContainText('正在思考');
      await expect(stepsBar).toHaveAttribute('data-trace-state', 'interrupted');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await snap(page, `d3-task-detail-${vp.key}`);
    });
  }

  for (const vp of VIEWPORTS) {
    test(`Defect 4 (qa-5435043dd48c) ArtifactPanel wide HTML table scrolls horizontally cleanly without right-edge clipping (${vp.key})`, async ({
      page,
    }) => {
      await prepareViewport(page, vp);
      const isDark = vp.theme === 'dark';
      const wideHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
        body{margin:0;padding:16px;font-family:system-ui,-apple-system,sans-serif;background:${isDark ? '#111214' : '#ffffff'};color:${isDark ? '#e8e9ec' : '#18191c'};overflow-x:hidden}
        .card{border:1px solid ${isDark ? '#2a2c31' : '#e4e6eb'};border-radius:12px;padding:14px;background:${isDark ? '#17191d' : '#f8f9fb'};overflow:hidden}
        h2{margin:0 0 10px;font-size:16px}
        table{width:100%;border-collapse:collapse;font-size:13px}
        th,td{padding:8px 10px;border-bottom:1px solid ${isDark ? '#2a2c31' : '#e4e6eb'};text-align:left;vertical-align:top}
        th{color:${isDark ? '#9ea3ae' : '#5f6672'};font-weight:600;white-space:nowrap}
      </style></head><body>
        <div class="card">
          <h2>sharpen 结构性问题诊断（4 列宽表）</h2>
          <table>
            <thead><tr><th>重设计模块</th><th>origin/main 现状硬伤</th><th>#54 弯路与教训</th><th>本次最终收敛方案</th></tr></thead>
            <tbody>
              <tr><td>模块 1 · D1</td><td>浅色用户气泡与回复明度差仅 2%，几乎融成一片</td><td>曾尝试在输入框加独立状态栏，导致死角空条</td><td>统一双气泡对比度并保持极简底部输入框</td></tr>
              <tr><td>模块 2 · D2</td><td>深色模式偏冷蓝灰且层级对比偏弱</td><td>局部覆盖色值导致弹层与底板割裂</td><td>全站收敛到中性炭黑色阶并保留液态玻璃底栏</td></tr>
            </tbody>
          </table>
        </div>
      </body></html>`;
      const pageCurrent = {
        id: 'ver-wide-1',
        todoId: TASK.id,
        fileName: 'ui-redesign-v2.html',
        seq: 1,
        attachmentId: 'att-wide-html',
        sizeBytes: wideHtml.length,
        source: 'agent',
        restoredFromSeq: null,
        createdAt: Date.now() - 60_000,
      };
      await mockLive(
        page,
        { threads: [THREAD], messages: [], todos: [TASK] },
        (path, route, json) => {
          if (path === '/api/attachments/att-wide-html/artifact') {
            return json({
              todoId: TASK.id,
              fileName: 'ui-redesign-v2.html',
              kind: 'page',
              versionId: pageCurrent.id,
              versionSeq: 1,
              versionCount: 1,
              openComments: 0,
            });
          }
          if (path === `/api/todos/${TASK.id}/design`) {
            return json({
              pages: [
                {
                  fileName: 'ui-redesign-v2.html',
                  current: pageCurrent,
                  versionCount: 1,
                  openComments: 0,
                  shareToken: null,
                },
              ],
              shareOrigin: null,
            });
          }
          if (path === `/api/todos/${TASK.id}/design/ui-redesign-v2.html/versions`) {
            return json([pageCurrent]);
          }
          if (path === `/api/todos/${TASK.id}/design/ui-redesign-v2.html/comments`) {
            return json([]);
          }
          if (path === `/api/design/versions/${pageCurrent.id}/page`) {
            return route.fulfill({ status: 200, contentType: 'text/html', body: wideHtml });
          }
          return undefined;
        },
      );
      await page.goto(
        `/app?artifact=${encodeURIComponent('att-wide-html.html')}&artifactName=${encodeURIComponent('ui-redesign-v2.html')}`,
      );
      const frame = page.frameLocator('[data-testid="design-frame"]');
      const wrap = frame.locator('[data-cairn-table-scroll]');
      await expect(wrap).toBeVisible();
      if (vp.width <= 390) {
        await expect(wrap).toHaveAttribute('data-overflow-right', 'true');
        await expect(frame.locator('[data-cairn-table-hint]')).toBeVisible();
        const scrolled = await frame.locator('[data-cairn-table-scroller]').evaluate((el) => {
          const before = { sw: el.scrollWidth, cw: el.clientWidth };
          el.scrollLeft = el.scrollWidth;
          return { ...before, afterLeft: el.scrollLeft };
        });
        expect(scrolled.sw).toBeGreaterThan(scrolled.cw);
        expect(scrolled.afterLeft).toBeGreaterThan(0);
      }
      await snap(page, `d4-artifact-table-${vp.key}`);
    });
  }

  for (const vp of VIEWPORTS) {
    test(`Defect 5 (qa-4325b7ddac59) FrequentModelsCard aligns thinking slots and trailing remove buttons (${vp.key})`, async ({
      page,
    }) => {
      await prepareViewport(page, vp);
      const sources = [
        {
          provider: 'antigravity',
          label: 'Antigravity',
          runtime: 'antigravity',
          api: 'openai',
          models: [
            { id: 'gemini-4-neon', name: 'Gemini 4 Neon', thinkingLevels: ['low', 'medium', 'high'], thinkingDefault: 'high' },
            { id: 'orchestrator-neon', name: 'Orchestrator (Neon)' },
          ],
        },
        {
          provider: 'devin',
          label: 'Devin',
          runtime: 'devin',
          api: 'openai',
          models: [
            { id: 'swe-2-1', name: 'SWE-2.1', thinkingLevels: ['low', 'medium', 'high', 'xhigh'], thinkingDefault: 'high' },
          ],
        },
        {
          provider: 'opencode-go',
          label: 'OpenCode Go',
          runtime: 'opencode',
          api: 'openai',
          models: [
            { id: 'iceman-free', name: 'Iceman Contributor Free', thinkingLevels: ['low', 'medium', 'high'], thinkingDefault: 'medium' },
          ],
        },
        {
          provider: 'codebuddy',
          label: 'CodeBuddy',
          runtime: 'codebuddy',
          api: 'openai',
          models: [
            { id: 'hy4-flash', name: 'Hy4 flash' },
          ],
        },
      ];
      const topModels = [
        { provider: 'antigravity', modelId: 'gemini-4-neon', thinkingLevel: 'high' },
        { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: 'xhigh' },
        { provider: 'opencode-go', modelId: 'iceman-free', thinkingLevel: null },
        { provider: 'antigravity', modelId: 'orchestrator-neon', thinkingLevel: null },
        { provider: 'codebuddy', modelId: 'hy4-flash', thinkingLevel: null },
      ];
      await mockLive(
        page,
        { threads: [THREAD], messages: [], todos: [TASK] },
        (path, _route, json) => {
          if (path === '/api/teams/t1/model-sources') return json({ sources });
          if (path === '/api/teams/t1/top-models') return json({ models: topModels });
          if (path === '/api/teams/t1/machines') return json([]);
          if (path === '/api/teams/t1/routing-rules') return json({ rules: [] });
          return undefined;
        },
      );
      await page.goto('/app/settings/routing?tab=routing');
      const dialog = page.getByRole('dialog', { name: '设置' });
      const rows = dialog.getByTestId('frequent-model-row');
      await expect(rows).toHaveCount(5);

      const alignment = await rows.evaluateAll((elements) =>
        elements.map((row) => {
          const slot = row.querySelector('[data-slot="frequent-model-thinking-slot"]')?.getBoundingClientRect();
          const removeBtn = row.querySelector('button[aria-label^="删除"]')?.getBoundingClientRect();
          return {
            slotX: slot ? Math.round(slot.x) : -1,
            slotW: slot ? Math.round(slot.width) : -1,
            removeX: removeBtn ? Math.round(removeBtn.x) : -1,
          };
        }),
      );
      const first = alignment[0]!;
      expect(first.slotX).toBeGreaterThan(0);
      expect(first.removeX).toBeGreaterThan(first.slotX);
      for (const entry of alignment) {
        expect(Math.abs(entry.slotX - first.slotX)).toBeLessThanOrEqual(1);
        expect(Math.abs(entry.slotW - first.slotW)).toBeLessThanOrEqual(1);
        expect(Math.abs(entry.removeX - first.removeX)).toBeLessThanOrEqual(1);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await snap(page, `d5-routing-models-${vp.key}`);
    });
  }
});
