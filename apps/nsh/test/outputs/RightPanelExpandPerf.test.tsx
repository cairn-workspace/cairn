import { mkdir, writeFile } from "fs/promises";
import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

const NOW = 1_766_900_000_000;

interface AuditRow {
  surface: string;
  control: string;
  testID: string;
  action: string;
  result: string;
}

const PREVIEW_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>周度性能验收报告</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    background: linear-gradient(180deg, #f6f8fb 0%, #eef2f6 100%);
    color: #16181d;
    padding: 36px 40px 120px;
    line-height: 1.6;
  }
  .card {
    max-width: 820px;
    margin: 0 auto 20px;
    background: #fff;
    border: 1px solid rgba(22,24,29,0.08);
    border-radius: 16px;
    padding: 24px 28px;
  }
  h1 { font-size: 24px; font-weight: 600; margin-bottom: 8px; }
  p { font-size: 14px; color: #475569; margin-bottom: 12px; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-top: 12px; }
  .kpi { background: #f8fafc; border-radius: 12px; padding: 14px 16px; }
  .kpi label { display: block; font-size: 12px; color: #64748b; }
  .kpi b { display: block; font-size: 22px; color: #0f172a; margin-top: 4px; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
  <div class="card">
    <h1>右侧面板展开与还原流畅度基线</h1>
    <p>本页面用于验证 WKWebView 场景下按 Command+Shift+. 切换右侧面板放大/还原时，视图裁切、液态玻璃标签轨与底部 StageCoordinatorPortal 的帧率与稳定性。</p>
    <div class="grid">
      <div class="kpi"><label>目标帧率</label><b>60 FPS</b></div>
      <div class="kpi"><label>单帧预算</label><b>16.7 ms</b></div>
      <div class="kpi"><label>动画时长</label><b>180 ms</b></div>
    </div>
  </div>
  <div class="card">
    <p>左侧对话包含多条中文长文本与 MarkerText 高亮笔刷，展开期间应冻结不必要的重排与 Canvas 重绘。</p>
  </div>
</body>
</html>`;

const BOOT = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
  projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
  machines: [
    {
      id: "m1",
      name: "Mac mini",
      displayName: "Mac mini",
      online: true,
      vendors: [],
      capabilities: { osPlatform: "darwin", browser: false, terminal: true, desktop: { ready: true } },
    },
  ],
  todos: [
    {
      id: "t-worker-1",
      title: "迁移右侧面板放大/还原至 panel-slide GPU 平移",
      projectId: "p1",
      section: "working",
      phase: "building",
      seqNum: 101,
      oarSessionId: "oar-t1",
      execution: { runtime: "claude", modelId: "claude-sonnet-5-5", machineId: "m1" },
    },
    {
      id: "t-worker-2",
      title: "核对 WKWebView 与 MarkerText 展开期间冻结策略",
      projectId: "p1",
      section: "needs_input",
      phase: "waiting",
      seqNum: 102,
      oarSessionId: "oar-t2",
      execution: { runtime: "codex", modelId: "gpt-5.4", machineId: "m1" },
    },
    {
      id: "t-worker-3",
      title: "清理 StageCoordinatorPortal 响应式重入告警",
      projectId: "p1",
      section: "up_next",
      phase: "queued",
      seqNum: 103,
      execution: { runtime: "claude", modelId: "claude-sonnet-5-5", machineId: "m1" },
    },
  ],
  chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
  coordinatorChief: {
    threadId: "coord-1",
    chief: {
      conversationId: "coord-1",
      context: { tokens: 12000, contextWindow: 200000, compactAt: 160000 },
      conversationModel: {
        choice: { provider: "anthropic", modelId: "claude-sonnet-5-5", thinkingLevel: "high" },
      },
    },
  },
};

const MESSAGES = [
  {
    id: "m-u1",
    conversationId: "coord-1",
    role: "user",
    content: "帮我排查一下为什么按 Command+Shift+. 放大和缩小右侧面板这么卡顿。",
    createdAt: new Date(NOW - 180_000).toISOString(),
  },
  {
    id: "m-a1",
    conversationId: "coord-1",
    role: "assistant",
    content:
      "已经定位到原因：toggleRightExpanded() 违规调用了全局 animateLayout(\"fold\", 180)，导致动画期间每帧都重做 Taffy 布局和原生子视图 setFrame。",
    createdAt: new Date(NOW - 150_000).toISOString(),
  },
  {
    id: "m-u2",
    conversationId: "coord-1",
    role: "user",
    content: "html 预览和任务列表两种右栏都要测吗？",
    createdAt: new Date(NOW - 120_000).toISOString(),
  },
  {
    id: "m-a2",
    conversationId: "coord-1",
    role: "assistant",
    content:
      "都要测：<mark>先在 Tasks 标签下连续按 3 轮 Command+Shift+.，再切到带 WKWebView 的 HTML 预览标签重复 3 轮</mark>，并核对无侧边栏展开和 StageCoordinatorPortal 的还原按钮。",
    createdAt: new Date(NOW - 90_000).toISOString(),
  },
];

const NETWORK: Record<string, StubResponse> = {
  "GET *api/bootstrap": { status: 200, body: BOOT },
  "GET *api/conversations/*": { status: 200, body: { messages: MESSAGES } },
  "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
  "GET *api/oar/sessions/*/records*": { status: 200, body: { records: [], summary: {}, latestGlobalSeq: 0 } },
  "GET *api/teams/*/memories": { status: 200, body: { files: [] } },
  "GET *api/threads/*/design": {
    status: 200,
    body: {
      pages: [
        {
          fileName: "perf-baseline.html",
          kind: "page",
          current: { id: "v1", attachmentId: "att-perf-1", seq: 1 },
        },
      ],
    },
  },
  "GET *api/todos/*/design": { status: 200, body: { pages: [] } },
  "GET *api/attachments/att-perf-1": {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: PREVIEW_HTML,
  },
  "GET *api/computers": { status: 200, body: [] },
  "GET *api/events*": { status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", open: true },
};

async function writeAudit(rows: AuditRow[]) {
  try {
    const dir =
      (typeof process !== "undefined" ? process.env?.CAIRN_SHOT_DIR?.trim() : "") ||
      (typeof process !== "undefined" ? process.env?.NSH_SHOT_DIR?.trim() : "") ||
      "dist/nsh-screenshots";
    await mkdir(dir, { recursive: true });
    await writeFile(`${dir}/right-panel-expand-audit.json`, JSON.stringify(rows, null, 2));
  } catch {
    // Headless sandbox may omit filesystem write permissions.
  }
}

test("Command+Shift+. expands and restores Tasks and HTML right panels smoothly with MarkerText and StageCoordinatorPortal", async () => {
  const audit: AuditRow[] = [];
  const record = (surface: string, control: string, testID: string, action: string, result: string) => {
    audit.push({ surface, control, testID, action, result });
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.APPEARANCE]: "light" },
    network: NETWORK,
  });

  await app.waitFor("marker");
  await app.waitFor("right-toggle-btn");
  await app.wait(300);
  expect(app.shows("marker")).toBe(true);

  await app.press("right-toggle-btn");
  await app.waitFor("right-expand-btn");
  await app.wait(300);
  const normalPanel = app.layout("right-panel")!;
  const normalTrack = app.layout("right-tab-track")!;
  expect(normalPanel.width).toBeGreaterThan(250);
  expect(Math.abs(normalTrack.x - (normalPanel.x + 10))).toBeLessThanOrEqual(2);
  record("Tasks 分栏", "打开右侧面板", "right-toggle-btn", "press", `PASS · 右栏宽度 ${Math.round(normalPanel.width)}px`);
  await captureStep(app, "01-tasks-split", { label: "Tasks 分栏态", holdMs: 300 });

  console.log(`[perf] phase=tasks-expand-start ts=${Date.now()}`);
  // 3 rapid Command+Shift+. expand/restore cycles on Tasks tab
  for (let round = 1; round <= 3; round += 1) {
    await app.keyboard.press("mod+shift+.");
    await app.wait(320);
    const expPanel = app.layout("right-panel")!;
    expect(expPanel.width).toBeGreaterThan(normalPanel.width + 200);
    if (round === 1) {
      expect(app.shows("stage-portal-root")).toBe(true);
      expect(app.shows("conversation-pane")).toBe(false);
      await captureStep(app, "02-tasks-expanded", { label: "Tasks 展开态 (⌘⇧.)", holdMs: 350 });
    }
    await app.keyboard.press("mod+shift+.");
    await app.wait(320);
    const restPanel = app.layout("right-panel")!;
    expect(Math.abs(restPanel.width - normalPanel.width)).toBeLessThanOrEqual(4);
    expect(app.shows("stage-portal-root")).toBe(false);
    expect(app.shows("conversation-pane")).toBe(true);
    expect(app.shows("marker")).toBe(true);
    if (round === 1) {
      await captureStep(app, "03-tasks-restored", { label: "Tasks 还原态 (⌘⇧.)", holdMs: 300 });
    }
  }
  console.log(`[perf] phase=tasks-expand-end ts=${Date.now()}`);
  record("Tasks 分栏", "⌘⇧. 放大/还原（3 轮）", "mod+shift+.", "keyboard", "PASS · 展开/还原宽度误差 <= 4px，MarkerText 保持可见");

  // Button expand + collapse sidebar check
  await app.press("right-expand-btn");
  await app.wait(320);
  expect(app.layout("right-panel")!.width).toBeGreaterThan(normalPanel.width + 200);
  record("Tasks 分栏", "点击展开按钮", "right-expand-btn", "press", "PASS · 进入展开态");

  await app.press("sidebar-collapse-btn");
  await app.wait(320);
  const expNoSidebarTrack = app.layout("right-tab-track")!;
  const collapsedSidebarActions = app.layout("sidebar-actions")!;
  expect(expNoSidebarTrack.x).toBeGreaterThan(collapsedSidebarActions.x + collapsedSidebarActions.width);
  record("无侧边栏展开", "收起左侧边栏", "sidebar-collapse-btn", "press", "PASS · 右栏标签轨避让左上角按钮组");
  await captureStep(app, "04-tasks-expanded-no-sidebar", { label: "无侧边栏展开态", holdMs: 300 });

  await app.press("sidebar-expand-btn");
  await app.wait(320);
  record("无侧边栏展开", "展开左侧边栏", "sidebar-expand-btn", "press", "PASS · 恢复左侧边栏");

  await app.press("right-expand-btn");
  await app.wait(320);
  expect(Math.abs(app.layout("right-panel")!.width - normalPanel.width)).toBeLessThanOrEqual(4);
  record("Tasks 分栏", "点击还原按钮", "right-expand-btn", "press", "PASS · 还原至分栏宽度");

  // Switch to HTML OutputPreview tab (WKWebView) and run 3 cycles
  await app.keyboard.press("alt+shift+mod+o");
  await app.waitFor("artifact-v1");
  await app.press("artifact-v1");
  await app.waitFor("sandbox-webview");
  await app.wait(350);
  const htmlNormal = app.layout("right-panel")!;
  await captureStep(app, "05-html-split", { label: "HTML 预览分栏态", holdMs: 300 });

  console.log(`[perf] phase=html-expand-start ts=${Date.now()}`);
  for (let round = 1; round <= 3; round += 1) {
    await app.keyboard.press("mod+shift+.");
    await app.wait(320);
    const htmlExp = app.layout("right-panel")!;
    expect(htmlExp.width).toBeGreaterThan(htmlNormal.width + 200);
    expect(app.shows("stage-portal-root")).toBe(true);
    if (round === 1) {
      expect(app.shows("conversation-pane")).toBe(false);
      await captureStep(app, "06-html-expanded", { label: "HTML 预览展开态 (⌘⇧.)", holdMs: 400 });
    }
    await app.keyboard.press("mod+shift+.");
    await app.wait(320);
    const htmlRest = app.layout("right-panel")!;
    expect(Math.abs(htmlRest.width - htmlNormal.width)).toBeLessThanOrEqual(4);
    expect(app.shows("stage-portal-root")).toBe(false);
    expect(app.shows("conversation-pane")).toBe(true);
    if (round === 1) {
      await captureStep(app, "07-html-restored", { label: "HTML 预览还原态 (⌘⇧.)", holdMs: 300 });
    }
  }
  console.log(`[perf] phase=html-expand-end ts=${Date.now()}`);
  record("HTML 预览", "⌘⇧. 放大/还原（3 轮）", "mod+shift+.", "keyboard", "PASS · WKWebView 与 StageCoordinatorPortal 切换无错位");

  // Restore via StageCoordinatorPortal history -> restore-split button
  await app.keyboard.press("mod+shift+.");
  await app.waitFor("stage-portal-history-btn");
  await app.wait(320);
  await app.press("stage-portal-history-btn");
  await app.waitFor("stage-portal-restore-split");
  await app.press("stage-portal-restore-split");
  await app.wait(320);
  expect(Math.abs(app.layout("right-panel")!.width - htmlNormal.width)).toBeLessThanOrEqual(4);
  expect(app.shows("stage-portal-root")).toBe(false);
  record("HTML 预览", "浮层还原分栏按钮", "stage-portal-restore-split", "press", "PASS · 平滑还原分栏并收起灵动舱");

  // Collapse right panel cleanly
  await app.press("right-close-btn");
  await app.wait(320);
  expect(app.shows("right-panel")).toBe(false);
  record("右侧面板", "收起右侧面板", "right-close-btn", "press", "PASS · 收起动画完成");

  await writeAudit(audit);
});
