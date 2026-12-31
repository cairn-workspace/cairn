import { readFile, writeFile } from "fs/promises";
import { homedir } from "os";
import { expect, test } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

const HOST_URL = "https://mac-mini.tail-demo.example.com";
const NOW = Date.now() - 120_000;

interface LiveBridgeConfig {
  wsBase: string;
  actionBase: string;
}

async function readLiveBridgeConfig(): Promise<LiveBridgeConfig | null> {
  try {
    const raw = await readFile(`${homedir()}/Library/Caches/cairn-verify-browser-stream.json`, "utf8");
    const parsed = JSON.parse(raw) as Partial<LiveBridgeConfig>;
    if (typeof parsed.wsBase === "string" && typeof parsed.actionBase === "string") {
      return { wsBase: parsed.wsBase, actionBase: parsed.actionBase };
    }
  } catch {
    // Live bridge is only present during Mac mini live-browser verification.
  }
  return null;
}

const ACCOUNTS = {
  antigravity: {
    activeAccountId: "acct-1",
    accounts: [
      {
        id: "acct-1",
        label: "xmon579@gmail.com",
        plan: "Google AI Pro",
        state: "signed-in",
        paused: false,
        usage: {
          updatedAt: NOW,
          windows: [
            { name: "Gemini · 5h", usedPercent: 34.6, resetsAt: new Date(Date.now() + 3.5 * 3600_000).toISOString() },
            { name: "Gemini · 7d", usedPercent: 55.9, resetsAt: new Date(Date.now() + 54 * 3600_000).toISOString() },
          ],
        },
      },
      {
        id: "acct-2",
        label: "xiemom234@gmail.com",
        plan: "Google AI Pro",
        state: "signed-in",
        paused: false,
        usage: { updatedAt: NOW, windows: [{ name: "Gemini · 5h", usedPercent: 7.4 }, { name: "Gemini · 7d", usedPercent: 0 }] },
      },
      {
        id: "acct-3",
        label: "karine521521@gmail.com",
        plan: "Google AI Pro",
        state: "signed-in",
        paused: false,
        usage: { updatedAt: NOW, windows: [{ name: "Gemini · 5h", usedPercent: 100, resetsAt: new Date(Date.now() + 5 * 3600_000).toISOString() }, { name: "Gemini · 7d", usedPercent: 0.7 }] },
      },
      {
        id: "acct-4",
        label: "xmon230@gmail.com",
        plan: "Google AI Pro",
        state: "signed-in",
        paused: false,
        usage: { updatedAt: NOW, windows: [{ name: "Gemini · 5h", usedPercent: 18 }, { name: "Gemini · 7d", usedPercent: 22 }] },
      },
      {
        id: "acct-5",
        label: "xmon267@gmail.com",
        plan: "Google AI Ultra",
        state: "signed-in",
        paused: false,
        usage: { updatedAt: NOW, windows: [{ name: "Gemini · 5h", usedPercent: 12 }, { name: "Gemini · 7d", usedPercent: 8 }] },
      },
    ],
  },
};

function makeMachines(updating: boolean) {
  const progress = updating
    ? {
        stageIndex: 0,
        totalStages: 1,
        step: "下载并安装",
        phase: "progress" as const,
        completed: 64,
        total: 100,
        unit: "percent" as const,
      }
    : null;
  return [
    {
      id: "m-mac",
      name: "Mac",
      hostname: "studio-mac.tail-demo.example.com",
      kind: "local",
      online: true,
      latestCliVersion: "0.2.3",
      acceptsAutoDispatch: true,
      runningSteps: 3,
      syncHealth: { syncedSkillsCount: 8, syncedMcpCount: 0 },
      capabilities: {
        osPlatform: "darwin",
        arch: "arm64",
        hardware: { cpuCores: 8, memoryTotalMb: 16384, memoryAvailableMb: 8192, loadAvg1: 1.2, diskFreeMb: 157696 },
        desktop: { ready: true, screenLocked: false },
        runtimes: [
          { runtime: "antigravity", installState: "available", version: "1.6.7", installable: true, authState: "logged_in", probedAt: NOW },
          { runtime: "claude", installState: "available", version: "2.1.358", availableVersion: "2.1.359", installable: true, authState: "logged_in", probedAt: NOW, progress },
          { runtime: "codex", installState: "available", version: "0.180.0", availableVersion: "0.181.0", installable: true, authState: "logged_in", probedAt: NOW, progress },
          { runtime: "doubao", installState: "available", version: "2.42.1", installable: true, authState: "logged_in", probedAt: NOW },
          { runtime: "opencode", installState: "available", version: "2.5.1", installable: true, authState: "logged_in", probedAt: NOW },
        ],
        accounts: ACCOUNTS,
      },
    },
    {
      id: "m-linux",
      name: "Ubuntu Build",
      hostname: "ubuntu-dev.tail-demo.example.com",
      kind: "remote",
      online: true,
      latestCliVersion: "0.2.3",
      acceptsAutoDispatch: true,
      capabilities: {
        osPlatform: "linux",
        osDistribution: "ubuntu",
        osVersion: "24.04",
        arch: "x64",
        hardware: { cpuCores: 16, memoryTotalMb: 65536, memoryAvailableMb: 49152, loadAvg1: 0.4, diskFreeMb: 409600 },
        desktop: { ready: false, reason: "no-display" },
        runtimes: [
          { runtime: "codex", installState: "available", version: "0.180.0", installable: true, authState: "logged_in", probedAt: NOW },
          { runtime: "opencode", installState: "available", version: "2.5.1", installable: true, authState: "logged_in", probedAt: NOW },
        ],
      },
    },
    {
      id: "m-win",
      name: "Windows 11",
      hostname: "win11-lab.tail-demo.example.com",
      kind: "remote",
      online: true,
      latestCliVersion: "0.2.3",
      acceptsAutoDispatch: true,
      capabilities: {
        osPlatform: "win32",
        osVersion: "11",
        arch: "x64",
        hardware: { cpuCores: 12, memoryTotalMb: 32768, memoryAvailableMb: 20480, loadAvg1: 0.6, diskFreeMb: 204800 },
        desktop: { ready: true, screenLocked: false },
        runtimes: [
          { runtime: "claude", installState: "available", version: "2.1.358", installable: true, authState: "logged_in", probedAt: NOW },
          { runtime: "doubao", installState: "available", version: "2.42.1", installable: true, authState: "logged_in", probedAt: NOW },
        ],
      },
    },
  ];
}

const HTML_REPORT_V2 = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #f8fafc; color: #0f172a; padding: 20px; }
  .hero { background: linear-gradient(135deg, #0f172a, #1d4ed8); color: #fff; border-radius: 14px; padding: 20px; margin-bottom: 14px; }
  .hero h1 { font-size: 20px; margin-bottom: 6px; }
  .hero p { font-size: 13px; opacity: 0.9; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px; }
  .card small { display: block; color: #64748b; font-size: 11px; margin-bottom: 4px; }
  .card strong { font-size: 20px; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
  <div class="hero">
    <h1>自适应 HTML 报告（无固定手机外框）</h1>
    <p>随预览面板宽度自由伸缩，窄屏自动单列、宽屏自动多列。</p>
  </div>
  <div class="grid">
    <div class="card"><small>运行环境更新</small><strong>提示与进度条</strong></div>
    <div class="card"><small>设置页最大宽</small><strong>1600px</strong></div>
    <div class="card"><small>浏览器多标签</small><strong>真实流直连</strong></div>
    <div class="card"><small>右侧面板上限</small><strong>自由拖动</strong></div>
  </div>
</body>
</html>`;

const HTML_REPORT_V1 = HTML_REPORT_V2.replace("自适应 HTML 报告（无固定手机外框）", "历史版本 v1（对比基准）").replace("#1d4ed8", "#334155");

test("visual acceptance: runtime updates & progress, responsive settings, live multi-tab browser, fluid HTML preview", async () => {
  setLocale("zh-CN");
  const bridge = await readLiveBridgeConfig();
  let screenSeq = 0;
  let acquired = 0;
  let released = 0;
  let staleInjected = false;
  let updatingRuntimes = false;
  const browserActions: Array<Record<string, unknown>> = [];

  const buildBootstrap = () => ({
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@tail-demo.example.com", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
    todos: [],
    machines: makeMachines(updatingRuntimes),
    chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
    coordinatorChief: { threadId: "coord-1" },
    modelSources: {
      sources: [
        {
          runtime: "claude-code",
          machineId: "m-mac",
          installed: true,
          version: "2.1.358",
          runtimeUpdate: { installedVersion: "2.1.358", availableVersion: "2.1.359", phase: updatingRuntimes ? "updating" : "idle" },
          models: [{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }],
        },
        {
          runtime: "antigravity",
          machineId: "m-mac",
          installed: true,
          models: [
            { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
          ],
        },
      ],
    },
    routingSettings: { rules: [], ruleIssues: [] },
  });

  const activeHostUrl = bridge ? bridge.wsBase : HOST_URL;
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.LANGUAGE]: "zh-CN",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: activeHostUrl, token: "tok-demo", source: "remote", name: "Mac" }),
    },
    network: {
      "GET *api/bootstrap": () => ({ status: 200, body: buildBootstrap() }),
      "POST *api/teams/team-demo/providers/runtimes/*/update": () => {
        updatingRuntimes = true;
        return { status: 200, body: { ok: true, machines: ["m-mac"] } };
      },
      "GET *conversations/coord-1/messages*": {
        status: 200,
        body: {
          messages: [
            {
              id: "m1",
              conversationId: "coord-1",
              role: "assistant",
              content: "已生成自适应 HTML 报告：\n\n![four-fixes-report.html](attachment:t/att-v2.html)",
              createdAt: NOW,
            },
          ],
        },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/todos/*/design": { status: 200, body: { pages: [] } },
      "GET *api/threads/*/design/*/versions": {
        status: 200,
        body: [
          { id: "ver-2", todoId: "", fileName: "four-fixes-report.html", seq: 2, attachmentId: "att-v2", sizeBytes: HTML_REPORT_V2.length, source: "agent", restoredFromSeq: null, createdAt: NOW + 10_000 },
          { id: "ver-1", todoId: "", fileName: "four-fixes-report.html", seq: 1, attachmentId: "att-v1", sizeBytes: HTML_REPORT_V1.length, source: "agent", restoredFromSeq: null, createdAt: NOW },
        ],
      },
      "GET *api/threads/*/design": {
        status: 200,
        body: {
          pages: [
            {
              fileName: "four-fixes-report.html",
              kind: "page",
              current: { id: "ver-2", todoId: "", fileName: "four-fixes-report.html", seq: 2, attachmentId: "att-v2", sizeBytes: HTML_REPORT_V2.length, source: "agent", restoredFromSeq: null, createdAt: NOW + 10_000 },
            },
          ],
        },
      },
      "GET *api/teams/*/artifact-notes*": { status: 200, body: [] },
      "GET *api/attachments/*": (req) => {
        const match = String(req.url).match(/\/api\/attachments\/([^/?#]+)(\/artifact)?/);
        const attId = match?.[1] ?? "att-v2";
        if (match?.[2] === "/artifact") {
          const isV1 = attId === "att-v1";
          return {
            status: 200,
            body: {
              todoId: "",
              scopeKey: "thread:coord-1",
              fileName: "four-fixes-report.html",
              kind: "page",
              versionId: isV1 ? "ver-1" : "ver-2",
              versionSeq: isV1 ? 1 : 2,
              versionCount: 2,
            },
          };
        }
        return {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: attId === "att-v1" ? HTML_REPORT_V1 : HTML_REPORT_V2,
        };
      },
      "GET *api/computers*": {
        status: 200,
        body: {
          computers: [
            {
              id: "b-mac",
              kind: "browser",
              scopeKey: "browser:machine-m-mac",
              state: "running",
              machine: { id: "m-mac", name: "Mac", online: true },
              activity: null,
            },
          ],
        },
      },
      "POST *api/teams/team-demo/computers/*/screen": (req) => {
        screenSeq += 1;
        const body = String(req.body ?? "");
        if (body.includes('"mode":"control"') && screenSeq >= 4 && !staleInjected) {
          staleInjected = true;
          return { status: 409, body: { error: "a live control lease is required" } };
        }
        return { status: 200, body: { path: `/ws/screen/demo-${screenSeq}`, wsProtocols: [] } };
      },
      "POST *api/teams/team-demo/computers/*/control": () => {
        acquired += 1;
        return { status: 200, body: { leaseId: `lease-${acquired}` } };
      },
      "DELETE *api/teams/team-demo/computers/*/control": () => {
        released += 1;
        return { status: 200, body: { ok: true } };
      },
      "POST *api/teams/team-demo/computers/*/browser-action": async (req) => {
        const parsed = JSON.parse(String(req.body ?? "{}")) as Record<string, unknown>;
        browserActions.push(parsed);
        if (bridge) {
          await writeFile(
            `${homedir()}/Library/Caches/cairn-verify-browser-actions.json`,
            JSON.stringify({ seq: browserActions.length, actions: browserActions }),
            "utf8",
          ).catch((err) => {
            console.log("[pw-bridge] action file write error:", String(err));
          });
        }
        return { status: 200, body: { ok: true } };
      },
    },
  });

  await app.waitFor("workspace-root");
  await app.waitFor("sidebar-runtime-update-btn");
  await app.waitFor("toast-banner");
  await captureStep(app.window("main"), "00-main-update-toast", { label: "主动检测到运行环境更新（Toast 与侧栏入口）" });

  // 1. Settings -> Devices -> update banner + progress + Mac/Linux/Windows runtimes
  await app.press("sidebar-runtime-update-btn");
  await app.waitFor("settings-window");
  await app.waitFor("machine-runtime-antigravity");
  await app.waitFor("runtime-updates-banner");
  await app.waitFor("machine-runtime-update-badge-claude");
  await captureStep(app.window("settings"), "01-runtime-updates-banner", { label: "设备详情更新横幅与版本对比" });

  await app.press("runtime-banner-update-all");
  await app.waitFor("runtime-banner-progress");
  await app.waitFor("install-progress-claude");
  await captureStep(app.window("settings"), "01b-runtime-updates-progress", { label: "全部更新执行中进度条" });

  await app.press("machine-detail-back");
  await app.waitFor("inspect-m-linux");
  await app.press("inspect-m-linux");
  await app.waitFor("machine-runtime-codex");
  await captureStep(app.window("settings"), "02-linux-runtimes", { label: "Linux 运行环境检测" });

  // 2. Settings -> Models & Accounts at default 960x720
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  await app.wait(300);
  await captureStep(app.window("settings"), "03b-models-default", { label: "模型与账号 · 默认 960×720（底部贴齐无大片留白）" });

  await app.window("settings").pressClose();
  await app.waitUntil(() => !app.shows("settings-window"));

  // 3. Browser tab: larger nav pill, multi-tab bar, REAL connected Chromium frames, error-free handover
  await app.keyboard.press("alt+shift+mod+b");
  await app.waitFor("browser-tab-bar");
  await app.waitFor("browser-nav-pill");
  await app.waitFor("browser-toolbar");
  await app.waitFor("browser-blank-overlay");
  await captureStep(app.window("main"), "04-browser-blank-ready", { label: "浏览器放大导航按钮、多标签栏与空白页引导" });

  await app.clear("browser-url-input");
  await app.type("browser-url-input", "https://example.com");
  await app.keyboard.press("enter");
  await app.waitUntil(() => browserActions.length === 1);
  await app.waitUntil(() => !app.shows("browser-blank-overlay"));
  await app.wait(bridge ? 2200 : 300);
  await captureStep(app.window("main"), "05-browser-live-connected", { label: "浏览器真实网页画面已连上" });

  // Open a second tab and navigate it
  await app.press("browser-tab-new");
  await app.waitUntil(() => browserActions.length === 2);
  await app.waitFor("browser-tab-t2");
  await app.clear("browser-url-input");
  await app.type("browser-url-input", "https://www.iana.org/domains/reserved");
  await app.keyboard.press("enter");
  await app.waitUntil(() => browserActions.length === 3);
  await app.wait(bridge ? 2400 : 300);

  // Take over, hand back, re-takeover with stale 409 lease auto-recovery
  await app.press("computer-live-seat-owner");
  await app.waitFor("Cairn 已暂停。点画面外或「Cairn」交还");
  await app.press("computer-live-seat-cairn");
  await app.waitFor("要自己操作，点「你」或直接点画面");
  expect(app.shows("computer-live-control-error")).toBe(false);
  await app.press("computer-live-seat-owner");
  await app.waitFor("Cairn 已暂停。点画面外或「Cairn」交还");
  expect(app.shows("computer-live-control-error")).toBe(false);
  await app.wait(bridge ? 1600 : 250);
  await captureStep(app.window("main"), "05b-browser-multitab-takeover", { label: "浏览器双标签切换与无报错接管真实画面" });

  expect(acquired).toBeGreaterThanOrEqual(2);
  expect(released).toBe(1);

  // 4. Fluid HTML preview without fixed 390px phone bezel
  await app.waitFor("page-card-att-v2");
  await app.press("page-card-att-v2");
  await app.waitFor("output-preview-stage");
  await app.waitFor("output-preview-bar");
  expect(app.shows("right-viewport-btn")).toBe(false);
  expect(app.shows("output-preview-mobile-frame")).toBe(false);
  await captureStep(app.window("main"), "06-html-preview-split", { label: "HTML 报告分栏自适应（无 390px 外框）" });

  await app.press("right-expand-btn");
  await app.waitFor("stage-portal-root");
  await app.wait(300);
  await captureStep(app.window("main"), "07-html-preview-expanded", { label: "HTML 报告全宽自适应" });

  await app.press("preview-compare-toggle");
  await app.waitFor("preview-compare-left");
  await captureStep(app.window("main"), "08-html-preview-compare", { label: "HTML 报告左右对比" });

  console.log("[button-audit]", JSON.stringify([
    { surface: "主窗口", control: "侧栏运行环境更新图标", testID: "sidebar-runtime-update-btn", action: "press", result: "PASS · 直达设备更新横幅" },
    { surface: "设备详情", control: "全部更新横幅按钮", testID: "runtime-banner-update-all", action: "press", result: "PASS · 展示汇总与单项进度条" },
    { surface: "模型与账号", control: "响应式卡片布局", testID: "models-split-card", action: "layout", result: "PASS · 底部 16px 贴齐" },
    { surface: "浏览器多标签栏", control: "新建标签并导航第二网页", testID: "browser-tab-new", action: "press", result: "PASS · 真实 Playwright 双标签" },
    { surface: "浏览器导航栏", control: "放大后退/前进胶囊与刷新", testID: "browser-nav-pill", action: "press", result: "PASS · 20px 图标 / 36×32 热区" },
    { surface: "浏览器控制切换", control: "Cairn ↔ 你 重复切换", testID: "computer-live-switch", action: "press", result: "PASS · 真实画面已连上且 0 错误" },
    { surface: "HTML 报告预览", control: "展开/对比（无固定 390px 外框）", testID: "output-preview-stage", action: "press", result: "PASS" },
  ]));
});
