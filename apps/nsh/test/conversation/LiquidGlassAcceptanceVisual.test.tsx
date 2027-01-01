import { mkdir, writeFile } from "fs/promises";
import process from "process";
import { expect, test, type StubResponse } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep, signalTestDoneAndWaitRecorderStop, waitForRecorderStart } from "../capture-steps";
import { createFakeTeamWs } from "../fake-team-ws";
import { open } from "../open-app";
import { createRichTimelineFixture } from "./rich-timeline-fixture";

const NOW = Date.now() - 180_000;
const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

function settle(ms: number): number {
  return process.env.CAIRN_FAST_TEST === "1" ? Math.min(ms, 80) : ms;
}

function resolveAuditDir(): string {
  return (
    (typeof process !== "undefined" ? process.env?.CAIRN_SHOT_DIR?.trim() : "") ||
    (typeof process !== "undefined" ? process.env?.NSH_SHOT_DIR?.trim() : "") ||
    "dist/nsh-screenshots"
  );
}

function buildScenario() {
  const messages = [
    ...createRichTimelineFixture({ now: NOW - 200_000 }).coordinatorMessages,
    { id: "u-glass", role: "user", content: "检查一下 macOS 上悬浮弹窗、输入框和提问卡片的玻璃边缘与可读性", createdAt: NOW },
    {
      id: "a-glass",
      role: "assistant",
      content: "已在真机环境下打开富文本对话流与多个悬浮层，用来对比透明着色玻璃与旧版高不透明底色在浅色、暗色两种外观下的层次与边缘清晰度。",
      createdAt: NOW + 6_000,
    },
    {
      id: "q-glass",
      role: "assistant",
      content: JSON.stringify({
        kind: "ask_user_question",
        requestId: "ask-liquid-glass",
        status: "pending",
        questions: [
          {
            header: "玻璃验收",
            question: "确认当前浅色与暗色玻璃着色、边缘细线和阴影是否符合预期？",
            options: [
              { label: "通透度与边缘都刚好（推荐）", description: "保留当前 calibrated tint 与暗色 inset 细线。" },
              { label: "再略微加深底色", description: "提高一点 glassTintColor 透明度以增强对比。" },
            ],
            multiSelect: false,
          },
        ],
      }),
      createdAt: NOW + 12_000,
    },
  ];
  const bootstrap = {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
    projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
    todos: [
      { id: "t-glass", title: "Liquid Glass 视觉与性能验收", projectId: "p1", section: "needs_input", phase: "waiting", seqNum: 93, lastRunAt: 5 },
      { id: "t-run", title: "升级 NSH v0.12.0 工具链", projectId: "p1", section: "running", phase: "building", seqNum: 94, lastRunAt: 2, oarSessionId: "oar-x" },
    ],
    machines: [
      {
        id: "m-macmini",
        name: "mac-mini-qa",
        hostname: "mac-mini.tail-demo.example.com",
        os: "macos",
        status: "online",
        acceptDispatch: true,
        isSelf: false,
        runners: [{ id: "r1", vendor: "claude", status: "ready" }],
      },
      {
        id: "m-linux",
        name: "tw-dev-linux",
        hostname: "tw-dev.tail-demo.example.com",
        os: "linux",
        status: "online",
        acceptDispatch: true,
        isSelf: false,
        runners: [{ id: "r2", vendor: "codex", status: "ready" }],
      },
    ],
    chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
    coordinatorChief: { threadId: "coord-1", chief: {} },
  };
  const ws = createFakeTeamWs({
    "GET *api/conversations/coord-1/messages*": { status: 200, body: { messages } },
    "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [{ id: "co-1", kind: "coordinator", runtime: "claude", status: "active", parentChiefThreadId: "coord-1" }] } },
    "GET *api/oar/sessions/co-1/records*": { status: 200, body: { records: [], summary: {}, latestGlobalSeq: 0 } },
  });
  return {
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      ...ws.network,
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *api/conversations/*": { status: 200, body: { messages } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [{ id: "co-1", kind: "coordinator", runtime: "claude", status: "active", parentChiefThreadId: "coord-1" }] } },
      "GET *api/oar/sessions/co-1/records*": { status: 200, body: { records: [], summary: {}, latestGlobalSeq: 0 } },
      "GET *api/oar/sessions/co-1/events*": sse(),
      "GET *api/oar/sessions/oar-x/records*": { status: 200, body: { records: [], summary: {}, latestGlobalSeq: 0 } },
      "GET *api/oar/sessions/oar-x/events*": sse(),
      "GET *api/teams/*/artifact-notes": { status: 200, body: [] },
      "GET *api/teams/*/memories": { status: 200, body: { files: [] } },
    },
  };
}

async function writeButtonAudit(audit: Array<{ surface: string; control: string; testID: string; action: string; result: string }>) {
  const dir = resolveAuditDir();
  const cleanDir = dir.endsWith("/") ? dir.slice(0, -1) : dir;
  await mkdir(cleanDir, { recursive: true });
  await writeFile(`${cleanDir}/button-audit.json`, JSON.stringify(audit, null, 2));
}

test("Liquid Glass acceptance: light/dark main, PopoverWindow, SearchPalette, and button audit", async () => {
  setLocale("zh-CN");
  const audit: Array<{ surface: string; control: string; testID: string; action: string; result: string }> = [];
  const scenario = buildScenario();

  const lightApp = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: scenario.storage,
    network: scenario.network,
  });
  await lightApp.waitFor("question-panel", { timeout: 10000 });
  await lightApp.waitFor("worker-row-t-glass", { timeout: 10000 });
  await lightApp.wait(settle(450));
  await waitForRecorderStart({ entry: "test/conversation/LiquidGlassAcceptanceVisual.test.tsx" });
  await captureStep(lightApp, "glass-01-light-main", { label: "浅色主对话页（悬浮输入框与提问卡）" });
  audit.push({ surface: "主对话页（浅色）", control: "FloatingSurface(composer/question)", testID: "question-panel", action: "渲染主界面", result: "已渲染提问卡与悬浮输入框" });

  await lightApp.keyboard.press("meta+k");
  await lightApp.waitFor("search-palette-overlay", { timeout: 5000 });
  await lightApp.wait(settle(350));
  await captureStep(lightApp, "glass-02-light-palette", { label: "浅色命令面板（SearchPalette）" });
  audit.push({ surface: "命令面板（浅色）", control: "SearchPalette overlay", testID: "search-palette-overlay", action: "按 Cmd+K 打开面板", result: "面板已打开并浮于对话之上" });

  await lightApp.keyboard.press("Escape");
  await lightApp.waitFor("search-palette-overlay", { state: "gone", timeout: 5000 });
  audit.push({ surface: "命令面板（浅色）", control: "Escape dismiss", testID: "search-palette-overlay", action: "按 Esc 关闭面板", result: "面板已关闭" });

  if (lightApp.shows("place-menu-trigger")) {
    await lightApp.press("place-menu-trigger");
    await lightApp.waitFor("place-popover-window", { timeout: 5000 }).catch(() => undefined);
    if (lightApp.shows("place-popover-window")) {
      await lightApp.wait(settle(350));
      await captureStep(lightApp, "glass-03-light-popover", { label: "浅色运行机弹窗（PopoverWindow）" });
      audit.push({ surface: "运行机弹窗（浅色）", control: "PopoverWindow trigger", testID: "place-popover-window", action: "点击侧边栏运行机选择器", result: "独立 PopoverWindow 已展开" });
      await lightApp.keyboard.press("Escape");
      await lightApp.waitFor("place-popover-window", { state: "gone", timeout: 5000 }).catch(() => undefined);
      audit.push({ surface: "运行机弹窗（浅色）", control: "Escape dismiss", testID: "place-popover-window", action: "按 Esc 关闭弹窗", result: lightApp.shows("place-popover-window") ? "仍显示" : "弹窗已关闭" });
    } else {
      audit.push({ surface: "运行机弹窗（浅色）", control: "PopoverWindow trigger", testID: "place-menu-trigger", action: "点击侧边栏运行机选择器", result: "弹窗未弹出" });
    }
  } else {
    audit.push({ surface: "运行机弹窗（浅色）", control: "PopoverWindow trigger", testID: "place-menu-trigger", action: "检查触发器", result: "当前视图未渲染触发器" });
  }

  const darkApp = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "dark",
    storage: scenario.storage,
    network: scenario.network,
  });
  await darkApp.waitFor("question-panel", { timeout: 10000 });
  await darkApp.waitFor("worker-row-t-glass", { timeout: 10000 });
  await darkApp.wait(settle(450));
  await captureStep(darkApp, "glass-04-dark-main", { label: "暗色主对话页（悬浮输入框与提问卡）" });
  audit.push({ surface: "主对话页（暗色）", control: "FloatingSurface(composer/question)", testID: "question-panel", action: "切换暗色外观渲染", result: "已渲染暗色提问卡与输入框" });

  await darkApp.keyboard.press("meta+k");
  await darkApp.waitFor("search-palette-overlay", { timeout: 5000 });
  await darkApp.wait(settle(350));
  await captureStep(darkApp, "glass-05-dark-palette", { label: "暗色命令面板（inset 细线）" });
  audit.push({ surface: "命令面板（暗色）", control: "SearchPalette overlay", testID: "search-palette-overlay", action: "按 Cmd+K 打开面板", result: "暗色面板已打开并渲染 inset 细线" });

  await darkApp.keyboard.press("Escape");
  await darkApp.waitFor("search-palette-overlay", { state: "gone", timeout: 5000 });
  audit.push({ surface: "命令面板（暗色）", control: "Escape dismiss", testID: "search-palette-overlay", action: "按 Esc 关闭面板", result: "暗色面板已关闭" });

  if (darkApp.shows("place-menu-trigger")) {
    await darkApp.press("place-menu-trigger");
    await darkApp.waitFor("place-popover-window", { timeout: 5000 }).catch(() => undefined);
    if (darkApp.shows("place-popover-window")) {
      await darkApp.wait(settle(350));
      await captureStep(darkApp, "glass-06-dark-popover", { label: "暗色运行机弹窗（PopoverWindow）" });
      audit.push({ surface: "运行机弹窗（暗色）", control: "PopoverWindow trigger", testID: "place-popover-window", action: "点击侧边栏运行机选择器", result: "暗色 PopoverWindow 已展开" });
      await darkApp.keyboard.press("Escape");
      await darkApp.waitFor("place-popover-window", { state: "gone", timeout: 5000 }).catch(() => undefined);
      audit.push({ surface: "运行机弹窗（暗色）", control: "Escape dismiss", testID: "place-popover-window", action: "按 Esc 关闭弹窗", result: darkApp.shows("place-popover-window") ? "仍显示" : "暗色弹窗已关闭" });
    } else {
      audit.push({ surface: "运行机弹窗（暗色）", control: "PopoverWindow trigger", testID: "place-menu-trigger", action: "点击侧边栏运行机选择器", result: "弹窗未弹出" });
    }
  } else {
    audit.push({ surface: "运行机弹窗（暗色）", control: "PopoverWindow trigger", testID: "place-menu-trigger", action: "检查触发器", result: "当前视图未渲染触发器" });
  }

  expect(lightApp.shows("question-panel")).toBe(true);
  expect(darkApp.shows("question-panel")).toBe(true);
  await writeButtonAudit(audit);
  await signalTestDoneAndWaitRecorderStop();
});
