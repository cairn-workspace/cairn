import { expect, test } from '@playwright/test';
import { mockLive, PROJECT, TASK, THREAD, taskEntry } from './chief-home-mock.js';
import { measureScriptThroughput, REFERENCE_OPS_PER_MS, scaledBudgetMs } from './vitals-budget.js';

interface LongTaskSample {
  duration: number;
  startTime: number;
}

declare global {
  interface Window {
    __s285LongTasks?: LongTaskSample[];
    __s285FrameGaps?: number[];
    __s285Tracking?: boolean;
    __s285LastFrame?: number;
  }
}

function makeRichMessages(prefix: string, count: number) {
  const base = Date.now() - count * 90_000;
  return Array.from({ length: count }, (_, i) => {
    const isUser = i % 2 === 0;
    const n = i + 1;
    return {
      id: `${prefix}-m-${n}`,
      role: isUser ? 'user' : 'assistant',
      content: isUser
        ? `[${prefix} #${n}] 请检查项目切换时的渲染性能与任务面板同步，确认没有多余的重挂载或布局抖动。`
        : `[${prefix} #${n}] 已完成第 ${n} 轮分析：\n\n- 变更范围：\`apps/web/src/board/home-c.tsx\` 与 \`apps/web/src/chief/chief-conversation.tsx\`\n- 验证结果：切换延迟保持在单帧预算内，任务列表状态一致。\n\n\`\`\`ts\nexport const check${n} = () => ({ ok: true, seq: ${n} });\n\`\`\``,
      createdAt: base + i * 90_000,
    };
  });
}

function makePopulatedWorkspace() {
  const projects = [
    { ...PROJECT, id: 'proj-1', name: 'cairn' },
    { ...PROJECT, id: 'proj-2', name: 'atlas', repoName: 'atlas' },
    { ...PROJECT, id: 'proj-3', name: 'orbit', repoName: 'orbit' },
    { ...PROJECT, id: 'proj-4', name: 'forge', repoName: 'forge' },
    { ...PROJECT, id: 'proj-5', name: 'pulse', repoName: 'pulse' },
  ];
  const phases = ['building', 'waiting', 'review', 'todo', 'done'] as const;
  const todos = Array.from({ length: 40 }, (_, i) => {
    const proj = projects[i % projects.length]!;
    const phase = phases[i % phases.length]!;
    return {
      ...TASK,
      id: `todo-${i + 1}`,
      projectId: proj.id,
      title: `任务 #${i + 1}（${proj.name}）：优化切换路径与状态同步`,
      phase,
      phaseAt: Date.now() - (i + 1) * 60_000,
      seqNum: i + 1,
      orderIndex: i,
    };
  });
  const tasks = todos.map((td) => taskEntry(td));
  const threads = [
    THREAD,
    { ...THREAD, id: 'chief-proj-1', projectId: 'proj-1', title: 'cairn' },
    { ...THREAD, id: 'chief-proj-2', projectId: 'proj-2', title: 'atlas' },
  ];
  return {
    projects,
    todos,
    tasks,
    threads,
    messages: makeRichMessages('coord', 160),
    channels: {
      'proj-1': makeRichMessages('cairn', 160),
      'proj-2': makeRichMessages('atlas', 120),
    },
  };
}

if (process.env.S285_RECORD_VIDEO === '1') {
  test.use({ video: { mode: 'on', size: { width: 1440, height: 900 } } });
}

test('s285: Coordinator <-> Project switch on populated workspace completes without Long Tasks > 50ms or layout thrashing', async ({
  page,
  context,
}) => {
  await page.addInitScript(() => {
    window.__s285LongTasks = [];
    window.__s285FrameGaps = [];
    window.__s285Tracking = false;
    window.__s285LastFrame = 0;
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        const obs = new PerformanceObserver((list) => {
          if (!window.__s285Tracking) return;
          for (const entry of list.getEntries()) {
            window.__s285LongTasks?.push({
              duration: Math.round(entry.duration * 10) / 10,
              startTime: Math.round(entry.startTime * 10) / 10,
            });
          }
        });
        obs.observe({ type: 'longtask', buffered: false });
      } catch {}
    }
    const tick = (now: number) => {
      if (window.__s285Tracking && window.__s285LastFrame && window.__s285LastFrame > 0) {
        window.__s285FrameGaps?.push(Math.round((now - window.__s285LastFrame) * 10) / 10);
      }
      window.__s285LastFrame = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  const ws = makePopulatedWorkspace();
  await mockLive(page, ws);

  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');

  const getCdpMetrics = async () => {
    const { metrics } = await cdp.send('Performance.getMetrics');
    const map: Record<string, number> = {};
    for (const m of metrics) map[m.name] = m.value;
    return map;
  };

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/app');
  await expect(page.getByText('[coord #160]')).toBeVisible({ timeout: 15_000 });

  const tasksBtn = page.getByRole('button', { name: /任务/ }).first();
  if (await tasksBtn.isVisible().catch(() => false)) {
    await tasksBtn.click();
    await page.waitForTimeout(300);
  }

  await page.waitForTimeout(500);

  await page.locator('aside').getByText('cairn', { exact: true }).first().click();
  await expect(page.getByText('[cairn #160]')).toBeVisible({ timeout: 10_000 });
  await page.locator('aside').getByText('Coordinator', { exact: true }).first().click();
  await expect(page.getByText('[coord #160]')).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(250);

  const switches = [
    { label: 'Coordinator -> cairn', navText: 'cairn', expectText: '[cairn #160]' },
    { label: 'cairn -> atlas', navText: 'atlas', expectText: '[atlas #120]' },
    { label: 'atlas -> Coordinator', navText: 'Coordinator', expectText: '[coord #160]' },
    { label: 'Coordinator -> cairn (2nd)', navText: 'cairn', expectText: '[cairn #160]' },
  ];

  const results: Array<{
    label: string;
    clickToVisibleMs: number;
    longTasks: LongTaskSample[];
    maxLongTaskMs: number;
    maxFrameGapMs: number;
    layoutCountDelta: number;
    recalcStyleCountDelta: number;
    layoutDurationMs: number;
    scriptDurationMs: number;
    taskDurationMs: number;
  }> = [];

  const opsBefore = await measureScriptThroughput(page);

  for (const step of switches) {
    await page.evaluate(() => {
      window.__s285LongTasks = [];
      window.__s285FrameGaps = [];
      window.__s285LastFrame = performance.now();
      window.__s285Tracking = true;
    });
    const beforeMetrics = await getCdpMetrics();
    const t0 = Date.now();

    const navItem = page.locator('aside').getByText(step.navText, { exact: true }).first();
    await navItem.click();
    await expect(page.getByText(step.expectText)).toBeVisible({ timeout: 10_000 });
    const clickToVisibleMs = Date.now() - t0;

    await page.waitForTimeout(250);
    const afterMetrics = await getCdpMetrics();
    const sample = await page.evaluate(() => {
      window.__s285Tracking = false;
      return {
        longTasks: window.__s285LongTasks ?? [],
        frameGaps: window.__s285FrameGaps ?? [],
      };
    });

    const maxLongTaskMs = sample.longTasks.reduce((m, t) => Math.max(m, t.duration), 0);
    const maxFrameGapMs = sample.frameGaps.reduce((m, g) => Math.max(m, g), 0);
    results.push({
      label: step.label,
      clickToVisibleMs,
      longTasks: sample.longTasks,
      maxLongTaskMs,
      maxFrameGapMs,
      layoutCountDelta: (afterMetrics.LayoutCount ?? 0) - (beforeMetrics.LayoutCount ?? 0),
      recalcStyleCountDelta:
        (afterMetrics.RecalcStyleCount ?? 0) - (beforeMetrics.RecalcStyleCount ?? 0),
      layoutDurationMs:
        Math.round(((afterMetrics.LayoutDuration ?? 0) - (beforeMetrics.LayoutDuration ?? 0)) * 10000) /
        10,
      scriptDurationMs:
        Math.round(((afterMetrics.ScriptDuration ?? 0) - (beforeMetrics.ScriptDuration ?? 0)) * 10000) /
        10,
      taskDurationMs:
        Math.round(((afterMetrics.TaskDuration ?? 0) - (beforeMetrics.TaskDuration ?? 0)) * 10000) /
        10,
    });
  }

  const opsAfter = await measureScriptThroughput(page);
  const opsPerMs = Math.min(opsBefore, opsAfter);
  const longTaskBudgetMs =
    scaledBudgetMs(50, opsPerMs) + (opsPerMs < REFERENCE_OPS_PER_MS * 0.5 ? 50 : 0);
  const clickBudgetMs = scaledBudgetMs(350, opsPerMs);
  const scriptBudgetMs = scaledBudgetMs(150, opsPerMs);
  const speedRatio = (opsPerMs / REFERENCE_OPS_PER_MS).toFixed(2);
  console.log(
    `[s285-cdp-profile] machine=${speedRatio}x longTaskBudget=${longTaskBudgetMs.toFixed(1)}ms`,
    JSON.stringify(results, null, 2),
  );

  const worstLongTaskMs = results.reduce((m, r) => Math.max(m, r.maxLongTaskMs), 0);
  const overBudgetLongTasks = results.reduce(
    (s, r) => s + r.longTasks.filter((t) => t.duration > longTaskBudgetMs).length,
    0,
  );
  const worstClickToVisibleMs = results.reduce((m, r) => Math.max(m, r.clickToVisibleMs), 0);
  const worstLayoutCount = results.reduce((m, r) => Math.max(m, r.layoutCountDelta), 0);
  const worstScriptMs = results.reduce((m, r) => Math.max(m, r.scriptDurationMs), 0);
  expect(
    overBudgetLongTasks,
    `expected 0 Long Tasks > ${longTaskBudgetMs.toFixed(1)}ms (machine ${speedRatio}x) across Coordinator <-> Project switches, saw ${overBudgetLongTasks} (worst=${worstLongTaskMs}ms)`,
  ).toBe(0);
  expect(
    worstClickToVisibleMs,
    `expected Coordinator <-> Project switch <= ${clickBudgetMs.toFixed(1)}ms (machine ${speedRatio}x), saw ${worstClickToVisibleMs}ms`,
  ).toBeLessThanOrEqual(clickBudgetMs);
  expect(
    worstLayoutCount,
    `expected <= 40 layouts per switch (no layout thrashing), saw ${worstLayoutCount}`,
  ).toBeLessThanOrEqual(40);
  expect(
    worstScriptMs,
    `expected <= ${scriptBudgetMs.toFixed(1)}ms JS script duration per switch (machine ${speedRatio}x), saw ${worstScriptMs}ms`,
  ).toBeLessThanOrEqual(scriptBudgetMs);
});
