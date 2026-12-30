import { expect, test } from "nsh/test";
import { workspaceCheckoutStreamPayload } from "../../../../packages/shared/src/protocol/stream-workspace-checkout";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

const SVG_BLUE = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400">
  <rect width="640" height="400" rx="20" fill="#1D4ED8"/>
  <rect x="32" y="32" width="576" height="64" rx="12" fill="#2563EB"/>
  <rect x="52" y="52" width="180" height="24" rx="6" fill="#DBEAFE"/>
  <rect x="32" y="120" width="276" height="248" rx="16" fill="#3B82F6"/>
  <rect x="332" y="120" width="276" height="116" rx="16" fill="#60A5FA"/>
  <rect x="332" y="252" width="276" height="116" rx="16" fill="#93C5FD"/>
  <circle cx="170" cy="244" r="56" fill="#EFF6FF" opacity="0.9"/>
</svg>`;
const SVG_GREEN = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400">
  <rect width="640" height="400" rx="20" fill="#047857"/>
  <rect x="32" y="32" width="576" height="64" rx="12" fill="#059669"/>
  <rect x="52" y="52" width="200" height="24" rx="6" fill="#D1FAE5"/>
  <rect x="32" y="120" width="576" height="116" rx="16" fill="#10B981"/>
  <rect x="32" y="252" width="180" height="116" rx="16" fill="#34D399"/>
  <rect x="230" y="252" width="180" height="116" rx="16" fill="#6EE7B7"/>
  <rect x="428" y="252" width="180" height="116" rx="16" fill="#A7F3D0"/>
</svg>`;

const T_BASE = Date.parse("2026-12-30T02:00:00.000Z");

const rec = (
  sessionId: string,
  seq: number,
  kind: string,
  payload: Record<string, unknown>,
  atMs: number,
) => ({
  id: `${sessionId}-r${seq}`,
  sessionId,
  globalSeq: seq,
  runEpoch: 1,
  kind,
  payload,
  at: new Date(atMs).toISOString(),
});

test("visual acceptance: MediaViewer overlap & switch, Worker trace & briefing, Settings centering & Apps detail", async () => {
  const checkoutPayload = workspaceCheckoutStreamPayload({
    branch: "cairn/task-polish-acceptance",
    baseBranch: "main",
    cwd: "/tmp/ws/task-polish",
    status: "ok",
    reason: null,
  });

  const workerRecords = [
    rec("oar-t1", 1, "tool", checkoutPayload, T_BASE),
    rec(
      "oar-t1",
      2,
      "user",
      {
        text: "请修复预览与对话区的体验问题，并附上改前改后对比。\n\n[Briefing from the Coordinator: factual clues and inputs already gathered]\n已知涉及 OutputPreview、MediaViewer、QuestionPanel 与 SettingsWindow 四个区域。\n此前 PR 已经合并了 HTML 预览双指缩放，请直接基于 origin/main 核实并补齐。\n请同时核对右栏工具按钮层级与图片缓存切换闪烁问题。\n如果发现上游框架限制，请保留精准补丁说明。\n[End of Coordinator briefing]",
        origin: "coordinator",
      },
      T_BASE + 1_000,
    ),
    rec("oar-t1", 3, "thinking", { text: "正在检查组件层级与状态持久化链路。" }, T_BASE + 2_000),
    rec(
      "oar-t1",
      4,
      "tool",
      { callId: "c1", tool: "read_file", stage: "ended", result: "ok", input: { path: "apps/nsh/src/ui/surface-tokens.ts" }, output: "ok" },
      T_BASE + 10_000,
    ),
    rec(
      "oar-t1",
      5,
      "tool",
      { callId: "c2", tool: "read_file", stage: "ended", result: "ok", input: { path: "apps/nsh/src/features/conversation/WorkTrace.tsx" }, output: "ok" },
      T_BASE + 12_000,
    ),
    rec(
      "oar-t1",
      6,
      "tool",
      { callId: "c3", tool: "read_file", stage: "ended", result: "ok", input: { path: "apps/nsh/src/features/conversation/MessageAttachments.tsx" }, output: "ok" },
      T_BASE + 14_000,
    ),
    rec("oar-t1", 7, "assistant", { text: "已完成根因定位与界面优化，全部聚焦测试通过。" }, T_BASE + 18_000),
    rec("oar-t1", 8, "lifecycle", { event: "turn_ended" }, T_BASE + 19_000),
  ];

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    clock: { time: T_BASE + 25_000 },
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.LANGUAGE]: "zh-CN" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@cairn.test", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", repoKind: "github" }],
          todos: [
            {
              id: "t1",
              seqNum: 101,
              projectId: "p1",
              title: "预览与对话交互优化",
              phase: "done",
              section: "resolved",
              oarSessionId: "oar-t1",
              latestBuildId: "oar-t1",
              orchestration: { threadId: "chief-1" },
            },
          ],
          machines: [
            {
              id: "m-mac",
              name: "Mac mini",
              online: true,
              capabilities: {
                osPlatform: "darwin",
                arch: "arm64",
                runtimes: [{ runtime: "claude", installState: "available", authState: "logged_in" }],
                accounts: {
                  doubao: {
                    activeAccountId: "db-1",
                    canSignIn: true,
                    accounts: [
                      {
                        id: "db-1",
                        label: "豆包主号",
                        identity: "138****4021",
                        plan: "Pro",
                        state: "needs-sign-in",
                        paused: false,
                      },
                    ],
                  },
                },
              },
            },
          ],
          chiefThreads: [{ id: "chief-1", projectId: "p1", title: "cairn" }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-t1": {
        status: 200,
        body: { id: "oar-t1", runtime: "anthropic", status: "completed", queuedInputs: [] },
      },
      "GET *api/oar/sessions/oar-t1/model": {
        status: 200,
        body: { choice: { provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: "high" } },
      },
      "GET *api/oar/sessions/oar-t1/records*": {
        status: 200,
        body: { records: workerRecords, hasMore: false, nextCursor: null },
      },
      "GET *api/conversations/*/messages*": {
        status: 200,
        body: {
          messages: [
            {
              id: "u-img-1",
              role: "user",
              content:
                "请帮我检查这两张截图的悬停手型、切换动画与右上角按钮层级。\n\n![first.png](attachment:team-demo/att-img-1.png)\n![second.png](attachment:team-demo/att-img-2.png)",
              createdAt: T_BASE,
            },
            {
              id: "d1",
              role: "assistant",
              content: {
                kind: "toolcall",
                call: {
                  id: "d1",
                  name: "dispatch_task",
                  arguments: { title: "预览与对话交互优化" },
                  result: { id: "t1" },
                  startedAt: T_BASE + 500,
                  endedAt: T_BASE + 800,
                },
              },
              createdAt: T_BASE + 800,
            },
            {
              id: "a1",
              role: "assistant",
              content: "已派发任务处理预览与对话交互问题。",
              createdAt: T_BASE + 1_200,
            },
          ],
        },
      },
      "GET *api/attachments/att-img-1*": {
        status: 200,
        headers: { "content-type": "image/svg+xml" },
        body: SVG_BLUE,
      },
      "GET *api/attachments/att-img-2*": {
        status: 200,
        headers: { "content-type": "image/svg+xml" },
        body: SVG_GREEN,
      },
      "GET *api/teams/team-demo/mcp-connectors": {
        status: 200,
        body: {
          connectors: [
            {
              id: "conn-notion",
              catalogId: "notion",
              slug: "notion",
              title: "Notion",
              transport: "http",
              url: "https://mcp.notion.com/mcp",
              status: "connected",
              authKind: "oauth",
              statusReason: "Healthy OAuth session",
              toolCount: 4,
              tools: ["search_pages", "get_page", "create_page", "append_blocks"],
            },
          ],
        },
      },
    },
  });

  await app.waitFor("message-image-att-img-1");
  await app.wait(400);

  // Step 1: Open MediaViewer over workspace (checks real image rendering + RightToolbar non-overlap)
  await app.press("message-image-att-img-1");
  await app.waitFor("media-viewer");
  await app.wait(450);
  await captureStep(app, "01-media-viewer-open");

  // Step 2: Switch right to image 2 (green geometric card, checks smooth transition & 2 / 2)
  await app.waitFor("media-viewer-right");
  await app.press("media-viewer-right");
  await app.waitFor("2 / 2");
  await app.wait(450);
  await captureStep(app, "02-media-viewer-switched");

  // Close MediaViewer and open Worker TaskThreadTab via started-task-t1
  await app.press("media-viewer-close");
  await app.wait(300);
  await app.waitFor("started-task-t1");
  await app.press("started-task-t1");
  await app.waitFor("已完成根因定位与界面优化，全部聚焦测试通过。");
  await app.wait(350);
  if (app.shows("trace-turn")) {
    await app.press("trace-turn");
    await app.wait(350);
  }
  await captureStep(app, "03-worker-trace-and-briefing");

  // Step 4: Settings window zoomed out (0.8x -> logical 1200px > 820px) to prove centered sheet & aligned TopBar
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.waitFor("settings-nav-general");
  await app.press("settings-nav-general");
  await app.wait(300);
  await app.keyboard.press("mod+-");
  await app.keyboard.press("mod+-");
  await app.wait(500);
  await captureStep(app, "04-settings-centered-wide");

  // Step 5: Apps section (zero idle top blank hole) + Notion ConnectorDetailSheet
  await app.waitFor("settings-nav-apps");
  await app.press("settings-nav-apps");
  await app.wait(450);
  await captureStep(app, "05-settings-apps-clean-top");
  if (app.shows("app-inspect-conn-notion")) {
    await app.press("app-inspect-conn-notion");
    await app.wait(450);
    await captureStep(app, "06-settings-connector-detail");
  }
  expect(app.shows("settings-apps-section")).toBe(true);
});
