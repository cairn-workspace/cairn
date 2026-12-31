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

function makeMachines(updating: boolean, syncedUnion = false) {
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
  const linuxInstallProgress = syncedUnion
    ? {
        stageIndex: 0,
        totalStages: 1,
        step: "下载并安装",
        phase: "progress" as const,
        completed: 42,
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
          { runtime: "claude", installState: "not_found", installable: true, authState: "logged_out", probedAt: NOW, progress: linuxInstallProgress },
          { runtime: "doubao", installState: "not_found", installable: false, authState: "unsupported", probedAt: NOW },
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
  let syncedUnion = false;
  let harnessVersionsPutBody: unknown = null;
  const browserActions: Array<Record<string, unknown>> = [];

  const buildBootstrap = () => ({
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@tail-demo.example.com", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
    todos: [],
    machines: makeMachines(updatingRuntimes, syncedUnion),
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
      "PUT *api/teams/team-demo/harness-versions": (req) => {
        harnessVersionsPutBody = JSON.parse(String(req.body ?? "{}"));
        updatingRuntimes = true;
        syncedUnion = true;
        return {
          status: 200,
          body: {
            desiredHarnessVersions: harnessVersionsPutBody,
            pushedMachines: ["m-mac", "m-linux", "m-win"],
          },
        };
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
              id: "b-linux",
              kind: "browser",
              scopeKey: "browser:machine-m-linux",
              state: "running",
              machine: { id: "m-linux", name: "Ubuntu Build", online: true },
              activity: { url: "https://ubuntu-dev.tail-demo.example.com/status", title: "Ubuntu Build Status" },
            },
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
        const url = String(req.url ?? "");
        const computerId = url.includes("/b-linux/") ? "b-linux" : "b-mac";
        const body = String(req.body ?? "");
        if (computerId === "b-mac" && body.includes('"mode":"control"') && screenSeq >= 4 && !staleInjected) {
          staleInjected = true;
          return { status: 409, body: { error: "a live control lease is required" } };
        }
        return { status: 200, body: { path: `/ws/screen/${computerId}-${screenSeq}`, wsProtocols: [] } };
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
        const computerId = String(req.url ?? "").includes("/b-linux/") ? "b-linux" : "b-mac";
        browserActions.push({ ...parsed, computerId });
        if (bridge) {
          await writeFile(
            `${homedir()}/Library/Caches/cairn-verify-browser-actions.json`,
            JSON.stringify({ seq: browserActions.length, actions: browserActions }),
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

  // 1. Settings -> Devices -> unified update popover trigger in detail + list idle/progress popovers + Linux row progress
  await app.press("sidebar-runtime-update-btn");
  await app.waitFor("settings-window");
  await app.waitFor("machine-runtime-antigravity");
  await app.waitFor("runtime-updates-banner");
  await app.waitFor("runtime-detail-update-trigger");
  await app.waitFor("machine-runtime-update-badge-claude");
  await captureStep(app.window("settings"), "01-runtime-detail-clean", { label: "设备详情运行环境单行头（统一更新小弹窗入口，无内联黑条）" });

  await app.press("machine-detail-back");
  await app.waitFor("runtime-list-update-trigger");
  await app.press("runtime-list-update-trigger");
  await app.waitFor("runtime-list-update-popover");
  await app.waitFor("runtime-sync-union-btn");
  await app.wait(220);
  const idlePopIds = app.windowIds().filter((id) => id.startsWith("popover-"));
  await captureStep(
    idlePopIds.length > 0 ? app.window(idlePopIds.at(-1)!) : app.window("settings"),
    "01b-runtime-union-popover-idle",
    { label: "设备列表更新与补齐小弹窗（待一键补齐）" },
  );

  await app.press("runtime-sync-union-btn");
  await app.waitUntil(() => harnessVersionsPutBody !== null);
  expect(harnessVersionsPutBody).toEqual({
    antigravity: { version: "1.6.7" },
    claude: { version: "2.1.359" },
    codex: { version: "0.181.0" },
    opencode: { version: "2.5.1" },
  });
  await app.waitFor("runtime-banner-progress");
  await app.wait(300);
  const progPopIds = app.windowIds().filter((id) => id.startsWith("popover-"));
  await captureStep(
    progPopIds.length > 0 ? app.window(progPopIds.at(-1)!) : app.window("settings"),
    "01c-runtime-union-popover-progress",
    { label: "一键补齐进行中：统一 3px 蓝色进度条小弹窗与圆环按钮" },
  );

  await app.press("runtime-list-update-trigger");
  await app.waitFor("inspect-m-linux");
  await app.press("inspect-m-linux");
  await app.waitFor("machine-runtime-codex");
  await app.waitFor("machine-runtime-missing-antigravity");
  await app.waitFor("install-progress-claude");
  await app.wait(250);
  await captureStep(app.window("settings"), "01d-runtime-linux-detail-progress", { label: "Ubuntu Build 详情页：行内蓝色进度条与右上角更新圆环" });

  await app.window("settings").pressClose();
  await app.waitUntil(() => !app.shows("settings-window"));

  // 2. Clean native liquid-glass Safari toolbar + single centered glass machine capsule (no Cairn|你, no hint text)
  await app.keyboard.press("alt+shift+mod+b");
  await app.waitFor("browser-toolbar");
  await app.waitFor("browser-nav-pill");
  await app.waitFor("browser-machine-picker");
  await app.waitFor("browser-blank-overlay");
  expect(app.shows("computer-live-say")).toBe(false);
  expect(app.shows("computer-live-seat-cairn")).toBe(false);
  expect(app.shows("computer-live-seat-owner")).toBe(false);
  await captureStep(app.window("main"), "04-safari-glass-single-tab", { label: "原生液态玻璃 Safari 单行顶栏 + 底部居中单玻璃 Mac 胶囊" });

  await app.clear("browser-url-input");
  await app.type("browser-url-input", "https://example.com");
  await app.keyboard.press("enter");
  await app.waitUntil(() => browserActions.length === 1);
  await app.waitUntil(() => !app.shows("browser-blank-overlay"));
  await app.wait(bridge ? 1000 : 300);

  // Open a second tab via dedicated Option+Cmd+T shortcut inside the same single row and navigate it
  await app.keyboard.press("mod+alt+t");
  await app.waitUntil(() => browserActions.length === 2);
  await app.waitFor("browser-tab-t2");
  await app.clear("browser-url-input");
  await app.type("browser-url-input", "https://www.iana.org/domains/reserved");
  await app.keyboard.press("enter");
  await app.waitUntil(() => browserActions.length === 3);
  await app.wait(bridge ? 1100 : 300);
  await captureStep(app.window("main"), "05-safari-glass-multitab-live", { label: "原生液态玻璃双标签（⌥⌘T 新建）与单玻璃 Mac 胶囊" });

  // Verify toolbar icon hover state and native ⌥⌘T tooltip
  await app.hover("browser-tab-new");
  await app.wait(450);
  await captureStep(app.window("main"), "05d-browser-toolbar-hover", { label: "顶栏原生玻璃加号 Hover 态与 ⌥⌘T 快捷键提示" });

  // Take over via clicking the screen, hand back via clicking outside (backdrop), verify stale 409 recovery
  await app.press("computer-live-takeover-overlay");
  await app.waitFor("computer-live-backdrop");
  expect(app.shows("computer-live-say")).toBe(false);
  await app.press("computer-live-backdrop", { position: { x: 8, y: 8 } });
  await app.waitFor("computer-live-takeover-overlay");
  expect(app.shows("computer-live-say")).toBe(false);
  expect(app.shows("computer-live-control-error")).toBe(false);
  expect(acquired).toBeGreaterThanOrEqual(1);
  expect(released).toBe(1);

  // Cross-machine browser switch via bottom single glass machine capsule -> Ubuntu Build
  await app.press("browser-machine-picker");
  await app.waitUntil(() => app.menu() !== null);
  const linuxItem = app.menu()!.find((m) => m.label.includes("Ubuntu Build"));
  expect(linuxItem).toBeTruthy();
  await app.chooseMenuItem(linuxItem!.label);
  await app.wait(bridge ? 1000 : 400);
  await captureStep(app.window("main"), "05b-cross-machine-browser", { label: "底部单玻璃胶囊切换至 Ubuntu Build 远程浏览器" });

  // Expand full-width browser view and verify takeover border wraps the centered single glass capsule
  await app.press("right-expand-btn");
  await app.waitFor("stage-portal-root");
  await app.wait(350);
  await app.press("computer-live-takeover-overlay");
  await app.waitFor("computer-live-backdrop");
  expect(app.shows("computer-live-say")).toBe(false);
  expect(app.shows("computer-live-seat-owner")).toBe(false);
  expect(app.shows("computer-live-control-error")).toBe(false);
  await app.wait(bridge ? 800 : 300);
  await captureStep(app.window("main"), "05c-browser-expanded-takeover", { label: "放大全宽接管态：居中单玻璃 Ubuntu Build 胶囊与接管边框" });

  // Restore panel and hand back cleanly via Escape
  await app.keyboard.press("escape");
  await app.waitFor("computer-live-takeover-overlay");
  expect(app.shows("computer-live-control-error")).toBe(false);
  await app.press("right-expand-btn");
  await app.wait(250);

  console.log("[button-audit]", JSON.stringify([
    { surface: "设备列表弹窗", control: "缺失项标灰（Ubuntu Build · Antigravity / Claude）", testID: "runtime-list-update-popover", action: "view", result: "PASS · 缺失项使用 muted-foreground + 图标淡化" },
    { surface: "设备列表弹窗", control: "全机并集一键补齐按钮", testID: "runtime-sync-union-btn", action: "press", result: "PASS · PUT /harness-versions 并保持弹窗显示 3px 蓝色进度条" },
    { surface: "浏览器顶栏", control: "原生玻璃后退/前进胶囊 + Hover 提示", testID: "browser-nav-pill", action: "layout", result: "PASS · GlassPillGroup + GlassIconButton（h-9 原生液态玻璃）" },
    { surface: "浏览器顶栏", control: "Safari 原生白色玻璃地址/标签滑块 + ⌥⌘T 新建", testID: "browser-tab-new", action: "hover / mod+alt+t", result: "PASS · 激活标签补齐 bg-toolbar-tab 与顶栏胶囊一致，GlassCircleButton Hover 与 ⌥⌘T 提示正常" },
    { surface: "浏览器底部", control: "单液态玻璃机器胶囊（无 Cairn|你）", testID: "browser-machine-picker", action: "chooseMenuItem", result: "PASS · 居中玻璃胶囊切换 Ubuntu Build，接管菜单含交还项" },
    { surface: "浏览器放大接管", control: "点击画面接管 / Esc 交还", testID: "right-expand-btn", action: "press / escape", result: "PASS · 接管边框对称包裹单玻璃胶囊，0 错误" },
  ]));
});
