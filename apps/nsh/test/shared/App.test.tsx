import { expect, test } from "nsh/test";
import { open } from "../open-app";
import type { DailyUsageDay } from "../../src/api/types";
import { computeTooltipBounds } from "../../src/ui/native-tooltip";
import { shouldMovePopup } from "../../src/ui/floating-primitives";
import { BRAND_REGISTRY } from "../../src/ui/brand-registry";
import { partitionMachineVendors } from "../../src/lib/machine-popover";
import { buildMcpDirectory } from "../../src/lib/mcp-directory";
import { presentDesktopDevices } from "../../src/lib/paired-devices";
import {
  dedupeImChannels,
  formatConnectorTransport,
  formatSecretDelivery,
  formatSecretKind,
} from "../../src/lib/settings-presenters";
import { formatUsageCostSummary, usageGrid, usageSummary } from "../../src/lib/usage-model";
import {
  buildShareCardPayload,
  buildUsageShareCardHtml,
  dataUrlToPngBytes,
  maskPrivacyLabel,
} from "../../src/lib/usage-share-card";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const MOCK_BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
  projects: [
    { id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" },
    { id: "p2", name: "offer", icon: "coffee", group: "项目", baseBranch: "main" },
  ],
  todos: [
    {
      id: "t1",
      title: "双缓冲影子压缩",
      projectId: "p1",
      section: "needs_input",
      phase: "waiting",
      seqNum: 5988,
      latestBuildId: "b1",
      oarSessionId: "oar-1",
      execution: { runtime: "antigravity", modelId: "gemini-helium", provider: "antigravity" },
    },
    {
      id: "t2",
      title: "原生 macOS 客户端骨架",
      projectId: "p2",
      section: "resolved",
      phase: "done",
      seqNum: 5999,
      execution: { runtime: "claude", modelId: "claude-sonnet-5-5", provider: "claude" },
    },
  ],
  machines: [
    {
      id: "m1",
      name: "studio-mac-mini.local",
      hostname: "studio-mac-mini.local",
      kind: "desktop",
      online: true,
      running: [{ threadId: "t1", title: "测试任务", projectId: "p1", startedAt: 1 }],
      queued: [],
      latestCliVersion: "0.1.1491",
      syncHealth: { syncedSkillsCount: 24, syncedMcpCount: 3 },
      capabilities: {
        computerName: "Studio Mac mini",
        hostname: "studio-mac-mini-2.local",
        osPlatform: "darwin",
        arch: "arm64",
        hardware: { cpuCores: 10, memoryTotalMb: 16384, diskFreeMb: 13312 },
        runtimes: [
          { runtime: "codex", installState: "available", version: "0.177.3", authState: "logged_in" },
        ],
        accounts: {
          antigravity: {
            activeAccountId: "acct-1",
            accounts: [
              {
                id: "acct-1",
                identity: "dev@example.com",
                state: "signed-in",
                plan: "Pro",
                usage: {
                  windows: [
                    { name: "weekly", durationMs: 604800000, usedPercent: 40 },
                    { name: "five_hour", durationMs: 18000000, usedPercent: 22 },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  ],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: {
    threadId: "coord-1",
    chief: {
      context: { tokens: 39522, contextWindow: 960000, compactAt: 367000 },
    },
  },
  providers: {
    providers: [
      {
        id: "prov-1",
        providerId: "opencode-go",
        label: "OpenCode Go",
        baseUrl: "https://opencode.ai/inference/go/openai/v1",
        enabled: true,
        models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }],
      },
    ],
  },
  modelSources: {
    sources: [
      {
        runtime: "antigravity",
        runnable: true,
        models: [{ id: "gemini-helium", name: "Gemini Helium" }],
      },
      { runtime: "anthropic", runnable: true, models: [{ id: "route-only", name: "Claude Route" }] },
      {
        runtime: "pi",
        provider: "opencode-go",
        providerLabel: "OpenCode Go",
        runnable: true,
        models: [
          {
            id: "deepseek-v4.1-flash",
            name: "DeepSeek V4.1 Flash",
            thinkingLevels: ["low", "high", "max"],
            thinkingDefault: "high",
          },
        ],
      },
    ],
  },
  routingSettings: {
    rules: [
      {
        use: "coordinator",
        provider: "anthropic",
        modelId: "route-only",
        thinkingLevel: "high",
        machineId: "m1",
      },
    ],
  },
  modelRouting: {
    connections: [
      {
        id: "anthropic:m1",
        vendor: "anthropic",
        kind: "subscription",
        available: true,
        models: ["claude-sonnet-5-5"],
      },
    ],
  },
  topModels: {
    models: [
      { provider: "antigravity", modelId: "gemini-helium" },
      { provider: "claude", modelId: "claude-sonnet-5-5" },
    ],
  },
  skills: [{ id: "s1", name: "diagnosing-bugs", description: "故障排查" }],
};

const QUOTA_WAIT_A = JSON.stringify({
  kind: "oar_quota_wait",
  state: "cancelled",
  quota: { providerId: "opencode", reason: "Free usage limit reached." },
});

test("coordinator and a worker’s own helper share disclosure controls and keep the helper read-only", async () => {
  const helper = {
    id: "agent-123456",
    parentSessionId: "oar-1",
    kind: "helper",
    runtime: "pi",
    status: "completed",
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            {
              id: "m",
              role: "assistant",
              content: [
                { type: "text", text: "先查项目目录" },
                { type: "toolCall", id: "a", name: "bash", input: { command: "pwd" }, startedAt: 1000 },
                { type: "toolResult", toolCallId: "a", content: "/project", endedAt: 3000 },
                { type: "text", text: "已核对目录" },
              ],
            },
          ],
        },
      },
      "GET *api/oar/sessions?kind=helper*": {
        status: 200,
        body: { sessions: [helper, { ...helper, id: "wrong", parentSessionId: "oar-2" }] },
      },
      "GET *api/oar/sessions/oar-1/records*": {
        status: 200,
        body: { records: [], summary: { subagentPaths: [["Explore"]] } },
      },
      "GET *api/oar/sessions/agent-123456/records*": {
        status: 200,
        body: {
          records: [
            {
              sessionId: helper.id,
              runEpoch: 1,
              globalSeq: 1,
              oarSeq: 1,
              at: 1000,
              kind: "tool",
              payload: { tool: "bash", callId: "b", command: "pwd", stage: "ended", content: "/helper" },
            },
            {
              sessionId: helper.id,
              runEpoch: 1,
              globalSeq: 2,
              oarSeq: 2,
              at: 2000,
              kind: "assistant",
              payload: { text: "已核对助手目录" },
            },
          ],
        },
      },
    },
  });
  await app.waitFor("已核对目录");
  expect(app.shows("先查项目目录")).toBe(false);
  await app.press("用时 2\u00a0秒");
  await app.waitFor("先查项目目录");
  await app.press("work-tool-row");
  await app.waitFor("/project");
  await app.press("worker-row-t1");
  expect(app.shows("show-helpers")).toBe(false);
});

test("full backend contract wiring: chief messages, OAR worker records, context ring, native model menu, daily usage, WebView lifecycle", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
      "PATCH *api/teams/team-demo/routing-rules/coordinator": {
        status: 200,
        body: {
          use: "coordinator",
          provider: "opencode-go",
          modelId: "deepseek-v4.1-flash",
          thinkingLevel: "high",
          machineId: "m1",
          updatedAt: 42,
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "msg-0", role: "assistant", content: QUOTA_WAIT_A },
            { id: "msg-1", role: "user", content: "请说明当前连接状态" },
            {
              id: "msg-2",
              role: "assistant",
              content: [{ type: "text", text: "真实助手回复内容：已连接 Cairn 原生壳。" }],
            },
          ],
        },
      },
      "GET *api/oar/sessions/*/records*": {
        status: 200,
        body: {
          sessionId: "oar-1",
          latestGlobalSeq: 3,
          records: [
            {
              sessionId: "oar-1",
              runEpoch: 1,
              oarSeq: 1,
              globalSeq: 1,
              at: 1797000000000,
              kind: "user",
              payload: { text: "修一下测试" },
            },
            {
              sessionId: "oar-1",
              runEpoch: 1,
              oarSeq: 2,
              globalSeq: 2,
              at: 1797000001000,
              kind: "tool",
              payload: {
                name: "git_receipt",
                title: "Git receipt",
                result: "ok",
                output: { headSha: "abc123" },
              },
            },
            {
              sessionId: "oar-1",
              runEpoch: 1,
              oarSeq: 3,
              globalSeq: 3,
              at: 1797000002000,
              kind: "assistant",
              payload: { text: "OAR 真实任务回复已渲染。" },
            },
          ],
        },
      },
      "GET *api/teams/*/usage/conversations*": {
        status: 200,
        body: { conversations: [] },
      },
      "GET *api/teams/*/usage/daily*": {
        status: 200,
        body: {
          days: [
            {
              date: "2026-12-20",
              coordinator: 120000,
              tasks: 500000,
              input: 40000,
              output: 12000,
              cacheRead: 560000,
              cacheWrite: 8000,
            },
          ],
        },
      },
      "GET *api/computers": {
        status: 200,
        body: {
          computers: [
            { id: "desk", kind: "desktop", state: "running", machine: { id: "m1", online: true } },
            { id: "browser", kind: "browser", state: "stopped", machine: { id: "m1", online: true } },
            { id: "other", kind: "browser", state: "running", machine: { id: "m2", online: true } },
          ],
        },
      },
      "GET *api/teams/*/memories": {
        status: 200,
        body: [
          { id: "mem-1", projectId: "p1", layer: "core", title: "架构共识", content: "零常驻 WebView" },
        ],
      },
      "GET *api/threads/*/design": { status: 200, body: { pages: [] } },
      "GET *api/todos/*/design": {
        status: 200,
        body: {
          pages: [
            { fileName: "report.html", kind: "page", current: { id: "v1", attachmentId: "a1", seq: 1 } },
          ],
        },
      },
      "GET *api/attachments/a1": { status: 200, body: "<h1>Report</h1>" },
      "GET *api/teams/*/mcp-connectors": {
        status: 200,
        body: [{ id: "c1", label: "browsermcp", transport: "stdio" }],
      },
      "GET *im/pairing-requests": { status: 200, body: { requests: [] } },
      "GET *api/teams/*/im/connections": { status: 200, body: { connections: [] } },
      "GET *api/teams/*/secrets": { status: 200, body: [] },
      "GET *api/remote/routes": { status: 200, body: { routes: [] } },
      "GET *api/remote/devices": { status: 200, body: [] },
      "GET *11434/api/tags": { status: 200, body: { models: [{ name: "qwen3:8b" }] } },
    },
  });

  await app.waitFor("place-menu-trigger");
  await app.waitFor("请说明当前连接状态");

  const joined = app.texts().join(" ");
  expect(joined).toContain("请说明当前连接状态");
  expect(joined).toContain("真实助手回复内容");
  expect(joined).not.toContain("oar_quota_wait");
  expect(joined).not.toContain("Running on");

  await app.press("place-menu-trigger");
  await app.waitFor("place-popover-list");
  expect(app.shows("1/1 在线")).toBe(true);
  expect(app.texts().join(" ")).toContain("Antigravity");
  expect(app.texts().join(" ")).not.toContain("Antigravity 剩 60%");
  expect(app.texts().join(" ")).toContain("Studio Mac mini");
  await app.press("place-option-m1");
  expect(app.texts().join(" ")).toContain("每周");
  expect(app.texts().join(" ")).toContain("78%");
  await app.keyboard.press("escape");

  await app.press("new-project-btn");
  expect(app.shows("create-project-sheet")).toBe(true);
  await app.press("create-project-sheet-cancel");




  await app.press("worker-row-t1");
  await app.wait(100);
  expect(app.shows("user-bubble")).toBe(true);
  expect(app.shows("assistant-bubble")).toBe(true);
  const oarText = app.texts().join(" ");
  expect(oarText).toContain("用时 2\u00a0秒");
  expect(oarText).toContain("OAR 真实任务回复已渲染");
  expect(oarText).not.toContain("助手 0");

  await app.press("trace-turn");
  await app.waitFor("Git receipt");
  await app.press("work-tool-row");
  await app.waitFor("work-tool-card");
  await app.press("work-tool-row");
  await app.waitUntil(() => !app.shows("work-tool-card"));

  expect(app.shows("right-pill-task-thread")).toBe(true);
  expect(app.shows("right-pill-tasks")).toBe(true);
  const label = () => app.layout("id:right-task-tab-t1 >> text:" + app.accessibility("right-task-tab-t1")!.label)!;
  const atRest = label();
  await app.hover("right-pill-task-thread");
  await app.wait(200);
  expect([label().x, label().width]).toEqual([atRest.x, atRest.width]);
  await app.keyboard.press("alt+shift+mod+o");
  expect(app.shows("right-pill-tasks")).toBe(true);
  expect(app.shows("right-pill-outputs")).toBe(true);
  expect(app.shows("sandbox-webview")).toBe(false);
  expect(app.shows("open-demo-output-btn")).toBe(false);
  await app.waitFor("artifact-v1");
  await app.press("artifact-v1");
  await app.waitFor("sandbox-webview");
  expect(app.shows("right-pill-output-preview")).toBe(true);
  expect(app.shows("sandbox-webview")).toBe(true);
  await app.press("关闭 report.html");
  expect(app.shows("sandbox-webview")).toBe(false);
  expect(app.shows("right-pill-output-preview")).toBe(false);
  expect(app.shows("right-pill-tasks")).toBe(true);
  expect(app.shows("right-pill-outputs")).toBe(true);

  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("screen-desk");
  expect(app.shows("screen-other")).toBe(false);
  expect(app.shows("screen-browser")).toBe(false);
  await app.keyboard.press("alt+shift+mod+m");
  expect(app.shows("memory-search")).toBe(true);
  await app.waitFor("架构共识");
  expect(app.texts().join(" ")).not.toContain("自动注入");
  await app.type("memory-search", "WebView");
  expect(app.texts().join(" ")).toContain("架构共识");
  await app.type("memory-search", "000");
  expect(app.shows("关闭 任务")).toBe(false);
  expect(app.shows("关闭 记忆")).toBe(true);
  expect(app.texts().join(" ")).toContain("没有匹配的记忆");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-general");
  expect(app.shows("check-update-btn")).toBe(true);
  await app.press("settings-nav-usage");
  await app.waitFor("620K");
  expect(app.texts().join(" ")).toContain("620K");
  await app.press("settings-nav-models");
  expect(app.texts().join(" ")).toContain("Claude Route");
  expect(app.texts().join(" ")).toContain("Gemini Helium");
  expect(app.texts().join(" ")).not.toContain("gemini-helium");
  expect(app.shows("models-search-open")).toBe(true);
  const below = app.layout("source-opencode")!.y;
  await app.press("route-model");
  await app.waitFor("default-model-picker");
  await app.press("model-provider-opencode-go");
  await app.press("model-option-deepseek-v4.1-flash");
  await app.waitFor("DeepSeek V4.1 Flash");
  await app.press("route-model");
  await app.waitFor("effort-option-max");
  await app.press("effort-option-max");
  await app.waitUntil(() => app.requests().filter((r) => r.url.endsWith("/routing-rules/coordinator")).length === 2);
  expect(app.layout("source-opencode")!.y).toBe(below);
  await app.press("source-opencode");
  expect(app.texts().join(" ")).toContain("DeepSeek V4.1 Flash");
  await app.press("models-search-open");
  await app.type("models-search-input", "DEEPSEEK");
  expect(app.texts().join(" ")).toContain("DeepSeek V4.1 Flash");
  await app.type("models-search-input", "000");
  expect(app.texts().join(" ")).toContain("没有匹配的模型或服务商");
  await app.press("settings-nav-machines");
  expect(app.texts().join(" ")).toContain("Studio Mac mini");
  await app.press("inspect-m1");
  expect(app.shows("machine-detail-m1")).toBe(true);
  for (const label of ["运行中 1", "10\u00a0核", "16\u00a0GB", "余 13\u00a0GB", "24 技能", "0.177.3"]) {
    expect(app.texts().join(" ")).toContain(label);
  }
  await app.press("machine-detail-back");
  expect(app.shows("machine-detail-m1")).toBe(false);
});

test("narrow dark window: offline machine, exhausted account and unavailable route", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 960,
    height: 680,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          ...MOCK_BOOTSTRAP,
          machines: [
            { id: "idle", name: "Air", online: false },
            {
              id: "busy",
              name: "Linux",
              online: true,
              capabilities: {
                accounts: {
                  antigravity: {
                    activeAccountId: "limit",
                    accounts: [{ id: "limit", identity: "test", state: "limited" }],
                  },
                },
              },
            },
          ],
          routingSettings: {
            rules: [],
            ruleIssues: [{ use: "coordinator", reason: "provider-missing" }],
          },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/threads/*/design": { status: 503, body: {} },
      "PATCH *api/teams/team-demo/routing-rules/coordinator": {
        status: 409,
        body: { error: "conflict" },
      },
    },
  });
  await app.setColorScheme("dark");
  await app.waitFor("place-menu-trigger");
  await app.press("place-menu-trigger");
  await app.waitFor("place-popover-list");
  expect(app.shows("1/2 在线")).toBe(true);
  expect(app.texts().join(" ")).toContain("离线");
  expect(app.texts().join(" ")).toContain("额度已尽");
  await app.keyboard.press("escape");
  await app.press("展开右侧面板");
  await app.keyboard.press("alt+shift+mod+o");
  await app.waitFor("成果没有加载出来");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  expect(app.texts().join(" ")).toContain("当前不可用，请更换");
  await app.press("route-model");
  await app.waitFor("default-model-picker");
  await app.press("model-provider-antigravity");
  await app.press("model-option-gemini-helium");
  await app.waitFor("别处刚改过默认模型，已显示最新的，请再选一次");
  expect(app.texts().join(" ")).toContain("未选择");
  await app.press("settings-nav-advanced");
  await app.press("settings-nav-git");
  expect(app.shows("git-refresh")).toBe(false);
  expect(app.shows("git-search")).toBe(false);
  await app.press("settings-nav-machines");
  expect(app.shows("machines-refresh")).toBe(true);
  await app.press("inspect-idle");
  expect(app.shows("machine-detail-idle")).toBe(true);
});

const compactWorkspace = () =>
  open("../../App.tsx", {
    platform: "macos",
    width: 920,
    height: 600,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    },
  });

test("minimum window keeps all toolbar and composer controls inside their panes", async () => {
  const app = await compactWorkspace();
  await app.waitFor("place-menu-trigger");
  await app.press("right-toggle-btn");
  const inside = (child: string, parent: string) => {
    const c = app.layout(child)!;
    const p = app.layout(parent)!;
    expect(c.x >= p.x && c.x + c.width <= p.x + p.width + 1).toBe(true);
  };
  const primaryAction = () => (app.shows("composer-send-btn") ? "composer-send-btn" : "composer-talk-btn");
  inside("right-panel", "workspace-root");
  inside("place-menu-trigger", "sidebar");
  inside("right-close-btn", "right-panel");
  inside(primaryAction(), "composer-bar");
  inside("model-picker-trigger", "composer-bar");
  expect(app.layout("composer-input")!.width >= 110).toBe(true);
  await app.press("sidebar-collapse-btn");
  await app.press("right-expand-btn");
  expect(app.shows("sidebar-expand-btn")).toBe(true);
  await app.press("sidebar-expand-btn");
  await app.press("right-expand-btn");
  inside(primaryAction(), "composer-bar");
});

test("right tabs use browser shortcuts from the composer, and ⌘T offers the tab kinds", async () => {
  const app = await compactWorkspace();
  await app.waitFor("composer-input");
  await app.type("composer-input", "未发送");
  const key = (binding: string) => app.keyboard.press(binding);
  const active = (kind: string) => app.accessibility(`right-pill-${kind}`)?.selected === true;
  await key("mod+t");
  expect(app.menu()).toBe(null);
  expect(active("new-tab")).toBe(true);
  await app.press("new-tab-option-memory");
  expect(app.shows("right-pill-new-tab")).toBe(false);
  expect(app.shows("memory-search")).toBe(true);
  await key("mod+1");
  await key("mod+w");
  expect(app.shows("right-pill-tasks")).toBe(false);
  await key("mod+shift+t");
  expect(app.shows("right-pill-tasks")).toBe(true);
  await key("mod+t");
  await app.press("new-tab-option-terminal");
  expect(active("terminal")).toBe(true);
  await key("mod+1");
  expect(active("tasks")).toBe(true);
  for (const [binding, kind] of [
    ["mod+9", "terminal"], ["mod+alt+left", "memory"], ["mod+alt+right", "terminal"],
    ["ctrl+tab", "tasks"], ["ctrl+shift+tab", "terminal"], ["mod+shift+[", "memory"], ["mod+shift+]", "terminal"],
  ] as const) {
    await key(binding);
    expect(active(kind) ? binding : "").toBe(binding);
  }
  for (let i = 0; i < 7; i++) {
    await app.press("right-newtab-btn");
    await app.press("right-newtab-option-terminal");
  }
  expect(app.shows("right-tab-list")).toBe(true);
  await key("mod+k");
  await app.type("搜索内容", "随便");
  await key("escape");
  expect(app.value("搜索内容")).toBe("");
  await key("escape");
  expect(app.shows("search-palette-overlay")).toBe(false);
  await key("mod+k");
  await app.type("搜索内容", "再试");
  await key("mod+k");
  expect(app.shows("search-palette-overlay")).toBe(false);
  await key("mod+shift+a");
  await app.type("搜索内容", "记忆");
  await key("enter");
  expect(app.shows("memory-search")).toBe(true);
  expect(app.value("composer-input")).toBe("未发送");
});

test("a reply that lands while the owner reads earlier history leaves the reading position alone", async () => {
  const history = Array.from({ length: 30 }, (_, i) => ({
    id: `h-${i}`,
    role: i % 2 ? "assistant" : "user",
    content: `历史消息 ${i}：${"内容较长，用来撑出滚动高度。".repeat(4)}`,
  }));
  let loads = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 600,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
      "POST *api/conversations/*/messages": { status: 200, body: { ok: true } },
      "GET *api/conversations/*": () => {
        loads += 1;
        const late = loads > 1
          ? [
              { id: "u-new", role: "user", content: "新问题" },
              { id: "a-late", role: "assistant", content: "迟到的回复末尾" },
            ]
          : [];
        return { status: 200, body: { messages: [...history, ...late] } };
      },
    },
  });
  await app.waitFor("text:历史消息 29：内容较长，用来撑出滚动高度。内容较长，用来撑出滚动高度。内容较长，用来撑出滚动高度。内容较长，用来撑出滚动高度。");
  await app.wait(300);
  await app.type("composer-input", "新问题");
  await app.press("composer-send-btn");
  await app.wait(200);
  await app.scroll("conversation-scroll", -3000);
  await app.wait(1600);
  expect(loads >= 2).toBe(true);
  const late = app.layout("text:迟到的回复末尾");
  expect(late === null || late.clipped === true).toBe(true);
  expect(app.layout("id:conversation-scroll") !== null).toBe(true);
});

test("closing the main window keeps the app in the Dock and a reopen brings the window back", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 920,
    height: 600,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    },
  });
  await app.waitFor("composer-input");
  const main = app.window("main");
  await main.pressClose();
  expect(main.state()).toBe(null);
  try {
    await app.reopen();
  } catch (err) {
    if ((err as { code?: string }).code === "ERR_NSH_TEST_UNSUPPORTED") return;
    throw err;
  }
  expect(main.state() !== null).toBe(true);
  await app.waitFor("composer-input");
});

test("the menu bar icon counts what waits for the owner and lists it with the machines", async () => {
  const trays: { title?: { text: string }[]; menu?: { label?: string }[] }[] = [];
  const opening = open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    modules: { "nsh/desktop": { "Tray.set": (options: (typeof trays)[number]) => void trays.push(options) } },
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions/*/records*": {
        status: 200,
        body: {
          sessionId: "oar-1",
          latestGlobalSeq: 1,
          records: [
            {
              sessionId: "oar-1",
              runEpoch: 1,
              oarSeq: 1,
              globalSeq: 1,
              at: 1797000000000,
              kind: "user",
              payload: { text: "等待回答的任务" },
            },
          ],
        },
      },
      "GET *api/todos/*": { status: 200, body: {} },
    },
  }).catch((err: { code?: string }) => {
    if (err.code === "ERR_NSH_TEST_UNSUPPORTED") return null;
    throw err;
  });
  const app = await opening;
  if (!app) return;
  await app.waitFor("composer-input");
  const tray = trays[trays.length - 1];
  expect(tray?.title?.[0]?.text).toBe("1");
  const labels = (tray?.menu ?? []).map((item) => item.label ?? "");
  expect(labels).toContain("等你处理 1");
  expect(labels.some((l) => l.startsWith("Studio Mac mini · 运行中 1"))).toBe(true);
  expect(labels).toContain("退出 Cairn");
  expect(labels).toContain("双缓冲影子压缩");
});

test("dragging projects in the sidebar reorders them and moving one into another group saves its group", async () => {
  const patches: unknown[] = [];
  const boot = {
    ...MOCK_BOOTSTRAP,
    projects: [...MOCK_BOOTSTRAP.projects, { id: "p3", name: "infra", icon: "server", group: "工作", baseBranch: "main" }],
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: boot },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "PATCH *api/projects/p1": (req) => {
        patches.push(JSON.parse(String(req.body)));
        return { status: 200, body: {} };
      },
    },
  });
  await app.waitFor("project-open-p2");
  const y = (id: string) => app.layout(`project-open-${id}`)!.y;
  expect(y("p1") < y("p2")).toBe(true);
  const row = (id: string) => app.layout(`project-row-${id}`)!;
  const by = row("p1").y + 6 - (row("p2").y + row("p2").height / 2);
  await app.drag("project-open-p2", { y: by });
  expect(y("p2") < y("p1")).toBe(true);
  await app.drag("project-open-p1", "project-group-工作");
  await app.wait(100);
  expect(patches).toEqual([{ group: "工作" }]);
  expect(y("p1") > y("p3")).toBe(true);
});

test("typing after selecting reply text writes into a one-line field above the selection, sent quoting it", async () => {
  const sent: { content: string }[] = [];
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
      "GET *api/conversations/*": {
        status: 200,
        body: { messages: [{ id: "a1", role: "assistant", content: "这是一段可以被选中的助手回复文字，它写得足够长，会一直排到这一行的中间，好让拖动从文字上开始而不是空白处" }] },
      },
      "POST *api/conversations/*/messages": (req) => {
        sent.push(JSON.parse(String(req.body)));
        return { status: 201, body: {} };
      },
    },
  });
  await app.waitFor("text:这是一段可以被选中的助手回复文字，它写得足够长，会一直排到这一行的中间，好让拖动从文字上开始而不是空白处");
  await app.drag("text:这是一段可以被选中的助手回复文字，它写得足够长，会一直排到这一行的中间，好让拖动从文字上开始而不是空白处", { x: 80 });
  await app.waitFor("selection-comment-input");
  await app.type("selection-comment-input", "hi");
  expect(app.value("selection-comment-input")).toBe("hi");
  expect(app.shows("quote-block")).toBe(false);
  expect(app.layout("selection-comment")!.height).toBe(38);
  expect(app.value("composer-input")).toBe("");
  await app.press("selection-comment-send");
  await app.waitUntil(() => sent.length === 1);
  expect(sent[0]?.content.startsWith("> ")).toBe(true);
  expect(sent[0]?.content.endsWith("\n\nhi")).toBe(true);
  expect(app.shows("selection-comment")).toBe(false);
});

test("a sidebar row opens on the press going down, as macOS source lists do", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    },
  });
  await app.waitFor("project-open-p2");
  const held = await app.dragAndHold("project-open-p2", { x: 0 }, { hold: 50 }).then(
    () => true,
    (err: Error) => {
      if (err.message.includes("runs headless")) return false;
      throw err;
    },
  );
  if (!held) return;
  expect(app.count("text:准备处理 offer")).toBe(1);
  await app.drop();
});

test("the owner's shortcuts zoom the whole window, go back and forward, and start a new conversation", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    },
  });
  await app.waitFor("composer-input");
  const laidOutWidth = () => Math.round(app.layout("workspace-root")!.width);
  expect(laidOutWidth()).toBe(1280);
  await app.keyboard.press("mod+plus");
  expect(laidOutWidth()).toBe(Math.round(1280 / 1.1));
  expect(app.storage()[STORAGE_KEYS.ZOOM]).toBe("1.1");
  await app.keyboard.press("mod+0");
  expect(laidOutWidth()).toBe(1280);

  await app.press("project-open-p2");
  await app.waitFor("text:准备处理 offer");
  await app.keyboard.press("mod+[");
  await app.waitFor("text:你好，今天想推进什么？");
  await app.keyboard.press("mod+]");
  await app.waitFor("text:准备处理 offer");
  await app.keyboard.press("mod+n");
  await app.waitFor("text:你好，今天想推进什么？");
});

test("a restart shows the last synced sidebar and conversation before the server answers", async () => {
  const slow = {
    "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
    "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
    "GET *api/conversations/*": {
      status: 200,
      body: { messages: [{ id: "a1", role: "assistant", content: "上次同步的回复" }] },
    },
  };
  const first = await open("../../App.tsx", { platform: "macos", width: 1280, height: 820, network: slow });
  await first.waitFor("text:上次同步的回复");
  const storage = first.storage();
  const second = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 503, body: {} },
      "GET *api/conversations/*": { status: 503, body: {} },
    },
  });
  await second.waitFor("project-open-p2");
  await second.waitFor("text:上次同步的回复");
  await second.waitFor("connection-notice");
});

test("a message the owner sends passes the server's send contract", async () => {
  const bodies: unknown[] = [];
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "POST *api/conversations/*/messages": (req) => {
        const body = JSON.parse(String(req.body));
        bodies.push(body);
        const id = body.clientMessageId;
        const ok = typeof body.content === "string" && body.content.trim() !== "" &&
          typeof id === "string" && id.length > 0 && id.length <= 200;
        return ok ? { status: 201, body: {} } : { status: 400, body: { error: "invalid body" } };
      },
    },
  });
  await app.waitFor("composer-input");
  await app.type("composer-input", "你好");
  await app.press("composer-send-btn");
  await app.wait(100);
  expect(bodies.length).toBe(1);
  expect(app.texts().some((t) => t.startsWith("发送失败"))).toBe(false);
  expect(app.count("text:你好")).toBe(1);
});

test("an image the owner attached shows as the picture, not as its attachment token", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: "看这张图\n\n![shot.png](attachment:team-demo/att123.png)" },
          ],
        },
      },
      "GET *api/attachments/att123*": {
        status: 200,
        headers: { "content-type": "image/png" },
        body: png,
      },
    },
  });
  await app.waitFor("text:看这张图");
  await app.waitFor("message-image-att123");
  await app.waitUntil(() => !app.texts().includes("正在加载图片…"));
  expect(app.texts().some((t) => t.includes("attachment:") || t.startsWith("无法加载"))).toBe(false);
});

test("the sidebar lists only tasks that are running or waiting for the owner; the right panel keeps the rest, failures first", async () => {
  const failed = { id: "t9", title: "构建失败的任务", projectId: "p2", section: "failed", phase: "failed", seqNum: 9 };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: { ...MOCK_BOOTSTRAP, todos: [...MOCK_BOOTSTRAP.todos, failed] } },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    },
  });
  await app.waitFor("project-open-p2");
  await app.press("project-fold-p2");
  expect(app.count("text:双缓冲影子压缩")).toBe(1);
  expect(app.count("text:\u200e原生 macOS 客户端骨架")).toBe(0);
  expect(app.count("text:构建失败的任务")).toBe(1);
  await app.press("right-toggle-btn");
  expect(app.layout("tasks-section-failed")!.y < app.layout("tasks-section-needs_input")!.y).toBe(true);
  await app.press("tasks-section-resolved");
  await app.waitFor("text:\u200e原生 macOS 客户端骨架");
});

test("at the smallest window a long account name and long titles stay inside the sidebar", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 920,
    height: 600,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": {
        status: 200,
        body: { ...MOCK_BOOTSTRAP, user: { id: "u1", name: "Alex Chen With A Very Long Display Name" } },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    },
  });
  await app.waitFor("sidebar-usage-btn");
  const sidebar = app.layout("sidebar")!;
  const tree = (() => {
    try {
      return app.layoutTree();
    } catch (err) {
      if (err instanceof Error && err.message.includes("headless only")) return null;
      throw err;
    }
  })();
  if (!tree) return;
  const overflowing: string[] = [];
  const walk = (nodes: ReturnType<typeof app.layoutTree>, box: { x: number; width: number }) => {
    for (const n of nodes) {
      const f = n.frame;
      if (!n.hidden && (f.x < box.x - 0.5 || f.x + f.width > box.x + box.width + 0.5)) {
        overflowing.push(`${n.type}${n.testID ? `#${n.testID}` : ""} ${JSON.stringify(f)} in ${box.x},${box.width}`);
      }
      walk(n.children ?? [], box);
    }
  };
  const sidebarNode = (function find(nodes: ReturnType<typeof app.layoutTree>): (typeof nodes)[number] | null {
    for (const n of nodes) {
      if (n.testID === "sidebar") return n;
      const hit = find(n.children ?? []);
      if (hit) return hit;
    }
    return null;
  })(tree);
  walk(sidebarNode?.children ?? [], sidebar);
  expect(overflowing).toEqual([]);
});


const NATIVE_MENU_SETTLE_MS = 700;

test("the model picker lists only usable providers, puts recently used models on top and searches at the bottom; switching marks the transcript", async () => {
  const bootstrap = {
    ...MOCK_BOOTSTRAP,
    modelSources: {
      sources: [
        ...MOCK_BOOTSTRAP.modelSources.sources,
        { runtime: "grok", providerLabel: "Grok", runnable: false, models: [{ id: "grok-5", name: "Grok 5" }] },
      ],
    },
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "m-user", role: "user", content: "帮我看看今天的任务" },
            { id: "m-noise", role: "system", content: "routing updated" },
          ],
        },
      },
      "PUT *api/teams/team-demo/chief/threads/coord-1/model": { status: 200, body: { ok: true } },
    },
  });
  await app.waitFor("composer-plus-btn");
  const rowGap = () => app.layout("composer-input")!.y - app.layout("composer-plus-btn")!.y;
  const oneRow = rowGap();
  expect(Math.abs(oneRow)).toBeLessThan(12);
  await app.type("composer-input", "第一行");
  await app.keyboard.press("shift+enter");
  await app.type("composer-input", "第二行");
  await app.waitUntil(() => rowGap() < -20);
  await app.clear("composer-input");
  await app.waitUntil(() => rowGap() === oneRow);

  await app.press("composer-plus-btn");
  await app.waitFor("composer-plus-popover");
  expect(app.layout("composer-bar")!.width - app.layout("composer-plus-popover")!.width <= 4).toBe(true);
  await app.type("composer-plus-search", "远程");
  expect(app.shows("composer-action-files")).toBe(false);
  await app.clear("composer-plus-search");
  await app.waitFor("composer-action-files");
  await app.keyboard.press("down");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("right-pill-computers");

  await app.keyboard.press("shift+mod+m");
  await app.waitFor("model-picker-browser");
  expect(app.shows("model-provider-opencode-go")).toBe(true);
  expect(app.shows("model-provider-grok")).toBe(false);
  expect(app.shows("model-option-grok-5")).toBe(false);
  expect(app.shows("model-recent-deepseek-v4.1-flash")).toBe(false);
  const list = app.layout("model-picker-browser");
  const search = app.layout("model-picker-search");
  expect(search!.y > list!.y + list!.height - 60).toBe(true);
  await app.press("model-provider-opencode-go");
  await app.waitFor("model-option-deepseek-v4.1-flash");
  await app.press("model-option-deepseek-v4.1-flash");
  await app.waitFor("text:已切换到 DeepSeek V4.1 Flash");
  expect(app.layout("text:已切换到 DeepSeek V4.1 Flash")!.y > app.layout("text:帮我看看今天的任务")!.y).toBe(true);

  await app.press("model-picker-trigger");
  await app.waitFor("model-option-deepseek-v4.1-flash");
  await app.press("effort-option-max");
  await app.waitFor("text:Max");
  await app.type("model-picker-search", "helium");
  expect(app.shows("model-option-gemini-helium")).toBe(true);
  expect(app.shows("model-option-deepseek-v4.1-flash")).toBe(false);
  await app.keyboard.press("escape");

  await app.press("context-ring-trigger");
  await app.waitFor("已使用 4%");
  expect(app.menu()).toBe(null);
  expect(app.texts()).toContain("4万 / 96万");
  expect(app.texts().join(" ")).toContain("会自动压缩");
  await app.keyboard.press("escape");
});


test("the composer opens on the model the conversation runs, not the first favorite", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": {
        status: 200,
        body: {
          ...MOCK_BOOTSTRAP,
          coordinatorChief: {
            threadId: "coord-1",
            chief: {
              ...MOCK_BOOTSTRAP.coordinatorChief.chief,
              conversationModel: {
                choice: { provider: "opencode-go", modelId: "deepseek-v4.1-flash", thinkingLevel: "max" },
                next: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" },
              },
            },
          },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    },
  });
  await app.waitFor("text:DeepSeek V4.1 Flash");
  expect(app.texts()).toContain("Max");
  expect(app.texts()).not.toContain("Gemini Helium");
});

test("native tooltip computes zoom-aware, clamped, and flipped screen coordinates", () => {
  const bottomLeft = computeTooltipBounds({
    contentBounds: { origin: { x: 100, y: 80 }, size: { width: 1440, height: 900 } },
    displayBounds: { origin: { x: 0, y: 25 }, size: { width: 1920, height: 1055 } },
    trigger: { x: 180, y: 780, width: 32, height: 32 },
    tooltipSize: { width: 60, height: 28 },
    zoom: 1.1,
    placement: "top",
    offset: 6,
    margin: 6,
  });
  expect(bottomLeft.placement).toBe("top");
  const expectedTriggerTop = 80 + 780 * 1.1;
  const expectedBottomEdge = bottomLeft.y + Math.round(28 * 1.1);
  expect(Math.abs(expectedTriggerTop - expectedBottomEdge - 6 * 1.1)).toBeLessThanOrEqual(2);

  const flipped = computeTooltipBounds({
    contentBounds: { origin: { x: 100, y: 40 }, size: { width: 1440, height: 900 } },
    displayBounds: { origin: { x: 0, y: 25 }, size: { width: 1920, height: 1055 } },
    trigger: { x: 400, y: 4, width: 36, height: 28 },
    tooltipSize: { width: 120, height: 30 },
    zoom: 1.1,
    placement: "top",
    offset: 6,
    margin: 6,
  });
  expect(flipped.placement).toBe("bottom");
  expect(flipped.y).toBe(Math.round(40 + (4 + 28 + 6) * 1.1));

  const clamped = computeTooltipBounds({
    contentBounds: { origin: { x: 0, y: 40 }, size: { width: 1440, height: 900 } },
    displayBounds: { origin: { x: 0, y: 25 }, size: { width: 1920, height: 1055 } },
    trigger: { x: 4, y: 300, width: 28, height: 28 },
    tooltipSize: { width: 180, height: 30 },
    zoom: 1,
    placement: "top",
    offset: 6,
    margin: 6,
  });
  expect(clamped.x).toBe(6);

  const rightAligned = computeTooltipBounds({
    contentBounds: { origin: { x: 100, y: 40 }, size: { width: 1280, height: 820 } },
    displayBounds: { origin: { x: 0, y: 25 }, size: { width: 1920, height: 1055 } },
    trigger: { x: 1234, y: 56, width: 36, height: 36 },
    tooltipSize: { width: 180, height: 32 },
    zoom: 1,
    placement: "bottom",
    align: "end",
    offset: 6,
    margin: 6,
  });
  expect(rightAligned.placement).toBe("bottom");
  expect(rightAligned.x).toBe(100 + 1234 + 36 - 180);
});

test("presentDesktopDevices cleans technical names and isolates browser sessions", () => {
  const now = 1_700_000_000_000;
  const res = presentDesktopDevices(
    [
      { id: "d1", name: "Ian Mac mini Cairn.app", lastSeenAt: now - 1000, current: true },
      { id: "d2", name: "Browser", lastSeenAt: now - 5000 },
      { id: "d3", name: "Linux · Chrome", lastSeenAt: now - 20_000 },
      { id: "d4", name: "Cairn Desktop (macOS)", lastSeenAt: now - 30_000 },
      { id: "d5", name: "macOS", lastSeenAt: now - 900_000_000 },
    ],
    now,
  );
  expect(res.devices.map((d) => d.name)).toEqual(["Ian Mac mini", "Mac 桌面端", "另一台 Mac"]);
  expect(res.webSessions.map((d) => d.name)).toEqual(["网页浏览器", "Linux Chrome"]);
  expect(res.devices[0]?.current).toBe(true);
});

test("buildMcpDirectory loads shared catalog, deduplicates connected apps, and filters", () => {
  const all = buildMcpDirectory([]);
  expect(all.length).toBeGreaterThan(2000);

  const withoutGithub = buildMcpDirectory([{ slug: "github", title: "GitHub" }]);
  expect(withoutGithub.some((a) => a.id === "github")).toBe(false);

  const linearSearch = buildMcpDirectory([], { query: "linear", category: "productivity" });
  expect(linearSearch.some((a) => a.id === "linear")).toBe(true);

  const composioApp = all.find((a) => a.source === "composio");
  expect(Boolean(composioApp?.logoUrl?.startsWith("https://"))).toBe(true);
});

test("brand registry ships official WeChat and 4-color Slack vectors", () => {
  expect(BRAND_REGISTRY.wechat?.light).toContain("07C160");
  expect(BRAND_REGISTRY.slack?.light).toContain("E01E5A");
  expect(BRAND_REGISTRY.slack?.light).toContain("36C5F0");
  expect(BRAND_REGISTRY.slack?.light).toContain("2EB67D");
  expect(BRAND_REGISTRY.slack?.light).toContain("ECB22E");
});

test("a popup only moves when its anchor moved by more than a point", () => {
  expect(shouldMovePopup({ x: 100, y: 200 }, { x: 101, y: 200 })).toBe(false);
  expect(shouldMovePopup({ x: 100, y: 200 }, { x: 100, y: 205 })).toBe(true);
});

test("partitionMachineVendors separates managed accounts from detected-only unmanaged accounts", () => {
  const partitioned = partitionMachineVendors({
    id: "m-test",
    capabilities: {
      accounts: {
        antigravity: {
          activeAccountId: "a1",
          accounts: [{ id: "a1", identity: "pro@example.com", state: "signed-in" }],
        },
        claude: {
          accounts: [],
          detected: { identity: "detected@example.com" },
        },
        codex: {
          accounts: [],
          detected: { identity: "codex@example.com" },
        },
      },
    },
  });
  expect(partitioned.managed.map(([v]) => v)).toEqual(["antigravity"]);
  expect(partitioned.unmanaged.map(([v]) => v)).toEqual(["claude", "codex"]);
});

test("usage 53-week model computes quantile heatmap, streaks, provider rollups, privacy share card, and PNG bytes", () => {
  const days: DailyUsageDay[] = [
    { date: "2026-12-18", coordinator: 1000, tasks: 1000, outside: 0, machines: {}, input: 1000, output: 200, cacheRead: 800, cacheWrite: 0, models: { "anthropic:claude": 2000 }, projects: { p1: 2000 }, todos: ["t1"], cost: 1.5 },
    { date: "2026-12-19", coordinator: 3000, tasks: 2000, outside: 0, machines: {}, input: 1000, output: 500, cacheRead: 3500, cacheWrite: 0, models: { "anthropic:claude": 5000 }, projects: { p1: 5000 }, todos: ["t1", "t2"], cost: 2.0 },
    { date: "2026-12-20", coordinator: 4000, tasks: 6000, outside: 0, machines: {}, input: 2000, output: 1000, cacheRead: 7000, cacheWrite: 0, models: { "google:gemini": 10000 }, projects: { p2: 10000 }, todos: ["t3"], cost: 4.5 },
    { date: "2026-12-21", coordinator: 10000, tasks: 10000, outside: 0, machines: {}, input: 4000, output: 2000, cacheRead: 14000, cacheWrite: 0, models: { "google:gemini": 20000 }, projects: { p1: 20000 }, todos: ["t4"], cost: 8.0 },
  ];
  const grid = usageGrid(days, "2026-12-21", 53);
  expect(grid.weeks.length).toBe(53);
  const levels = grid.weeks.flat().map((c) => c.level);
  expect(Math.max(...levels)).toBe(4);
  expect(levels.includes(1)).toBe(true);

  const summary = usageSummary(days, {
    today: "2026-12-21",
    models: [
      { key: "anthropic:claude", name: "Claude Sonnet", provider: "anthropic" },
      { key: "google:gemini", name: "Gemini Pro", provider: "google" },
    ],
    projects: [
      { id: "p1", name: "Cairn" },
      { id: "p2", name: "Docs" },
    ],
  });
  expect(summary.total).toBe(37000);
  expect(summary.usedDays).toBe(4);
  expect(summary.currentStreak).toBe(4);
  expect(summary.longestStreak).toBe(4);
  expect(summary.tasksRun).toBe(4);
  expect(Math.abs((summary.cost ?? 0) - 16.0)).toBeLessThan(0.001);
  expect(summary.providers[0]?.provider).toBe("google");
  expect(summary.projects[0]?.name).toBe("Cairn");
  expect(summary.cacheHit).not.toBe(null);

  const masked = buildShareCardPayload(
    {
      days,
      models: [{ key: "google:gemini", name: "Gemini Pro", provider: "google" }],
      projects: [{ id: "p1", name: "SecretRepo" }],
    },
    "2026-12-21",
    { theme: "dark", hideProjectNames: true, rangeLabel: "过去一年", userName: "Ian" },
  );
  expect(maskPrivacyLabel("Ian")).toBe("I***");
  expect(maskPrivacyLabel("AI")).toBe("***");
  expect(maskPrivacyLabel("我")).toBe("***");
  expect(maskPrivacyLabel("Cairn")).toBe("C***n");
  expect(maskPrivacyLabel("SecretRepo")).toBe("S*****o");
  expect(maskPrivacyLabel("xmon@cairne.org")).toBe("x***@***");
  expect(masked.userLabel).toBe("I***");
  expect(masked.topProjects[0]?.label).toBe("S*****o");
  expect(summary.costCoverage).toBe("full");
  const html = buildUsageShareCardHtml(masked);
  expect(html).toContain('width="1600" height="1040"');
  expect(html).toContain("53 周活跃热力图");
  expect(html).toContain("update-share-card");
  expect(html).toContain("__updateShareCard");

  const validPngDataUrl =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const bytes = dataUrlToPngBytes(validPngDataUrl);
  expect(bytes[0]).toBe(0x89);
  expect(bytes[1]).toBe(0x50);
  expect(bytes[2]).toBe(0x4e);
  expect(bytes[3]).toBe(0x47);
});

test("machine popover drills in without switching default machine and keeps unmanaged accounts collapsed at bottom", async () => {
  const twoMachines = {
    ...MOCK_BOOTSTRAP,
    machines: [
      {
        ...MOCK_BOOTSTRAP.machines[0],
        capabilities: {
          ...MOCK_BOOTSTRAP.machines[0].capabilities,
          accounts: {
            antigravity: MOCK_BOOTSTRAP.machines[0].capabilities.accounts.antigravity,
            claude: { accounts: [], detected: { identity: "hidden@example.com" } },
          },
        },
      },
      {
        id: "m2",
        name: "Air",
        hostname: "air.local",
        online: true,
        capabilities: {
          computerName: "Air",
          osPlatform: "darwin",
          arch: "arm64",
          accounts: {
            codex: {
              activeAccountId: "c1",
              accounts: [{ id: "c1", identity: "air@example.com", state: "signed-in" }],
            },
          },
        },
      },
    ],
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": { status: 200, body: twoMachines },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/teams/*/memories": { status: 200, body: [] },
      "PATCH *api/machines/*": { status: 200, body: { ok: true } },
    },
  });
  await app.waitFor("place-menu-trigger");
  await app.press("place-menu-trigger");
  await app.waitFor("place-popover-list");

  await app.press("place-option-m1");
  await app.waitFor("place-popover-accounts");
  expect(app.shows("place-unmanaged-toggle")).toBe(true);
  expect(app.texts().join(" ")).not.toContain("hidden@example.com");
  await app.press("place-unmanaged-toggle");
  await app.waitFor("hidden@example.com");

  await app.press("Studio Mac mini");
  await app.waitFor("place-popover-list");
  await app.press("place-option-m2");
  await app.waitFor("place-set-default-m2");
  await app.press("place-set-default-m2");
  await app.waitFor("默认执行机");
});

test("partial usage cost hides misleading tiny totals on huge token volumes", () => {
  const days: DailyUsageDay[] = [
    { date: "2026-12-20", coordinator: 2_000_000_000, tasks: 2_200_000_000, outside: 0, machines: {}, input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: null },
    { date: "2026-12-21", coordinator: 100_000, tasks: 100_000, outside: 0, machines: {}, input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: 0.08 },
  ];
  const summary = usageSummary(days, { today: "2026-12-21" });
  expect(summary.costCoverage).toBe("partial");
  expect(summary.pricedDays).toBe(1);
  expect(formatUsageCostSummary(summary)).toEqual({ display: null, isPartial: true });
  const card = buildShareCardPayload({ days }, "2026-12-21", {
    theme: "light",
    hideProjectNames: false,
    rangeLabel: "过去一年",
  });
  expect(card.costText).toBe(null);
});

test("settings presenters dedupe IM channels, group skills, and translate technical terms", () => {
  const channels = dedupeImChannels([
    { id: "c1", platform: "slack", label: "Acme Workspace", status: "ready" },
    { id: "c2", platform: "wechat", label: "wx-ian", status: "pending" },
  ]);
  expect(channels.map((c) => c.key)).toEqual(["slack", "wechat"]);
  expect(channels[0]?.statusLabel).toBe("已连接");
  expect(channels[1]?.statusLabel).toBe("待确认");

  expect(formatSecretDelivery("plaintext")).toBe("环境直传");
  expect(formatSecretDelivery("http")).toBe("HTTP 代理注入");
  expect(formatSecretDelivery("env")).toBe("环境变量");
  expect(formatSecretKind("secret")).toBe("加密凭据");
  expect(formatSecretKind("env")).toBe("环境变量");
  expect(formatSecretKind("plaintext")).toBe("普通配置");
  expect(formatConnectorTransport("stdio")).toBe("本机运行");
});

test("macOS 27 settings overhaul: floating share popover, master-detail models, deduped IM, grouped skills, and human secret labels", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          ...MOCK_BOOTSTRAP,
          modelSources: {
            sources: [
              ...MOCK_BOOTSTRAP.modelSources.sources,
              { runtime: "grok", providerLabel: "Grok", runnable: false, models: [{ id: "grok-5", name: "Grok 5" }] },
              { runtime: "empty-prov", providerLabel: "Empty", runnable: true, models: [] },
            ],
          },
          skills: [
            { id: "s1", name: "diagnosing-bugs", description: "这是一段非常长的故障排查技能描述，用来验证点击行后在浮窗里完整展开显示而不撑开主列表。" },
          ],
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions/*/records*": {
        status: 200,
        body: {
          sessionId: "oar-1",
          latestGlobalSeq: 1,
          records: [
            {
              sessionId: "oar-1",
              runEpoch: 1,
              oarSeq: 1,
              globalSeq: 1,
              at: 1797000000000,
              kind: "user",
              payload: { text: "等待回答的任务" },
            },
          ],
        },
      },
      "GET *api/teams/*/memories": { status: 200, body: [] },
      "GET *api/teams/*/usage/conversations*": { status: 200, body: { conversations: [] } },
      "GET *api/teams/*/usage/daily*": {
        status: 200,
        body: {
          days: [
            { date: "2026-12-20", coordinator: 2_000_000_000, tasks: 2_200_000_000, input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: null },
            { date: "2026-12-21", coordinator: 100_000, tasks: 100_000, input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: 0.08 },
          ],
        },
      },
      "GET *im/pairing-requests": { status: 200, body: { requests: [] } },
      "GET *api/teams/*/im/connections": {
        status: 200,
        body: {
          connections: [
            { id: "im-1", platform: "slack", accountLabel: "Acme HQ", status: "ready" },
            { id: "im-2", platform: "wechat", accountLabel: "ian-wx", status: "ready" },
          ],
        },
      },
      "GET *api/teams/*/secrets": {
        status: 200,
        body: [
          { id: "sec-1", name: "DEMO_FLAG", delivery: "plaintext", kind: "env" },
          { id: "sec-2", name: "API_TOKEN", delivery: "http", kind: "secret" },
        ],
      },
      "GET *api/teams/*/mcp-connectors": {
        status: 200,
        body: [{ id: "c1", label: "browsermcp", transport: "stdio", command: "npx browsermcp" }],
      },
    },
  });

  await app.waitFor("project-row-p1");
  expect(app.texts().join(" ")).not.toContain("个等你回答");

  await app.keyboard.press("mod+,");
  await app.press("settings-nav-usage");
  await app.waitFor("usage-chart-card");
  await app.wait(80);
  expect(app.texts().join(" ")).not.toContain("$0.08");
  const cardYBefore = app.layout("usage-chart-card")!.y;
  await app.press("usage-export-open-btn");
  await app.waitFor("usage-share-popover");
  expect(app.layout("usage-chart-card")!.y).toBe(cardYBefore);
  await app.keyboard.press("escape");
  await app.wait(160);

  await app.press("settings-nav-models");
  await app.waitFor("source-opencode");
  expect(app.shows("source-grok")).toBe(false);
  await app.press("source-opencode");
  await app.waitFor("DeepSeek V4.1 Flash");

  await app.press("settings-nav-advanced");
  await app.press("settings-nav-im");
  await app.waitFor("Acme HQ");
  const imTexts = app.texts();
  expect(imTexts.filter((t) => t === "Slack").length).toBe(1);
  expect(imTexts.filter((t) => t === "微信").length).toBe(1);
  expect(imTexts.some((t) => t.startsWith("已配置"))).toBe(false);

  await app.press("settings-nav-skills");
  await app.waitFor("diagnosing-bugs");
  expect(app.texts().filter((t) => t === "已安装").length).toBe(0);
  await app.press("skill-menu-s1");
  expect(app.menu()?.some((item) => item.label === "停用")).toBe(true);

  await app.press("settings-nav-advanced");
  await app.press("settings-nav-secrets");
  await app.waitFor("DEMO_FLAG");
  const secJoined = app.texts().join(" ");
  expect(secJoined).toContain("环境直传");
  expect(secJoined).toContain("环境变量");
  expect(secJoined).toContain("HTTP 代理注入");
  expect(secJoined).toContain("加密凭据");
  expect(app.texts().includes("plaintext")).toBe(false);
  await app.press("secret-row-sec-1");
  await app.waitFor("secret-detail-sec-1");
  expect(app.texts().join(" ")).toContain("plaintext");
  await app.keyboard.press("escape");

  await app.press("settings-nav-apps");
  await app.waitFor("browsermcp");
  expect(app.texts().includes("stdio")).toBe(false);
  expect(app.texts().join(" ")).toContain("本机运行");
});

test("menu bar popover shows providers, machines and accounts with Runner, awake and settings actions only", async () => {
  const patches: { path: string; body: Record<string, unknown> }[] = [];
  const boot = {
    ...MOCK_BOOTSTRAP,
    machines: [
      {
        ...MOCK_BOOTSTRAP.machines[0],
        acceptsAutoDispatch: true,
        capabilities: {
          ...MOCK_BOOTSTRAP.machines[0].capabilities,
          osPlatform: "darwin",
          accounts: {
            codex: {
              activeAccountId: "c1",
              accounts: [
                {
                  id: "c1",
                  identity: "ian@cairne.org",
                  state: "signed-in",
                  usage: { windows: [{ id: "w1", durationMs: 18000000, usedPercent: 0 }] },
                },
              ],
            },
          },
        },
      },
      { id: "m-2", name: "tw-dev", online: true, acceptsAutoDispatch: false, capabilities: { osPlatform: "linux" } },
    ],
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: boot },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "PATCH *api/machines/*": (req) => {
        const body = JSON.parse(String(req.body ?? "{}")) as Record<string, unknown>;
        patches.push({ path: new URL(req.url).pathname, body });
        return { status: 200, body: { ...boot.machines[0], ...body } };
      },
    },
  });
  await app.waitFor("composer-input");
  await app.keyboard.press("mod+shift+s");
  await app.waitFor("tray-popover");
  expect(app.shows("tray-section-providers")).toBe(true);
  expect(app.shows("tray-section-machines")).toBe(true);
  expect(app.shows("tray-section-accounts")).toBe(true);
  expect(app.shows("tray-runner-btn")).toBe(true);
  expect(app.shows("tray-awake-btn")).toBe(true);
  expect(app.shows("tray-settings-btn")).toBe(true);
  expect(app.texts().join(" ")).not.toContain("New Thread");
  expect(app.texts().join(" ")).not.toContain("Quit");
  expect(app.texts().join(" ")).toContain("已暂停派单");
  expect(app.texts().join(" ")).toContain("剩 100%");
  await app.press("tray-runner-btn");
  await app.waitUntil(() => patches.length === 1);
  expect(patches[0]).toEqual({ path: "/api/machines/m1", body: { acceptsAutoDispatch: false } });
  await app.waitUntil(() => app.texts().includes("已暂停"));
  await app.press("tray-awake-btn");
  await app.press("tray-awake-btn");
  await app.press("tray-settings-btn");
  await app.waitFor("settings-window");
});

test("tray deduplicates subscription vendors, hides empty queue label, copy button shows checkmark without toast, and machines resolve non-loopback CLI install URL", async () => {
  const updates: string[] = [];
  const boot = {
    ...MOCK_BOOTSTRAP,
    machines: [
      {
        ...MOCK_BOOTSTRAP.machines[0],
        id: "m1",
        name: "Mac mini",
        online: true,
        running: [{ threadId: "t1", title: "build" }],
        queued: [{ threadId: "q1", title: "reconnect" }],
        capabilities: {
          ...MOCK_BOOTSTRAP.machines[0].capabilities,
          osPlatform: "darwin",
          runtimes: [
            { runtime: "claude", installState: "available", authState: "logged_in", version: "2.1.0" },
            { runtime: "codex", installState: "available", authState: "logged_in", version: "0.48.0" },
          ],
          accounts: {
            claude: { activeAccountId: "a1", accounts: [{ id: "a1", identity: "ok@example.com", state: "signed-in" }] },
            codex: { activeAccountId: "a2", accounts: [{ id: "a2", identity: "exp@example.com", state: "expired" }] },
          },
        },
      },
    ],
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 800,
    storage: { [STORAGE_KEYS.HOST]: JSON.stringify({ url: "http://127.0.0.1:4310", token: "t", name: "test" }) },
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: boot },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/remote/tailscale": { status: 200, body: { state: "ready", url: "https://mac-mini.tail-demo.ts.net", consentUrl: null } },
      "GET *api/remote/routes": { status: 200, body: { environmentId: "env-1", routes: [] } },
      "GET *api/remote/lan/hosts": { status: 200, body: { hosts: [] } },
      "GET *api/remote/tailnet/peers": {
        status: 200,
        body: {
          state: "ready",
          peers: [{ id: "peer-1", name: "ubuntu-box", os: "linux", readiness: "ready", enrolledMachineId: null }],
        },
      },
      "POST *api/machine/enroll/confirm": { status: 200, body: { machine: { id: "m-new", name: "vps" } } },
      "GET *api/conversations/*": {
        status: 200,
        body: { messages: [{ id: "u1", role: "user", createdAt: Date.now(), content: "测试消息" }] },
      },
      "POST *api/teams/team-demo/providers/runtimes/*/update": (req) => {
        const m = /\/runtimes\/([^/]+)\/update/.exec(new URL(req.url).pathname);
        if (m) updates.push(m[1]);
        return { status: 200, body: { ok: true } };
      },
    },
  });
  await app.waitFor("copy-message");
  await app.press("copy-message");
  await app.waitFor("copy-message-done");
  await app.waitUntil(() => app.clipboard() === "测试消息");
  expect(app.shows("toast-banner")).toBe(false);

  await app.keyboard.press("mod+shift+s");
  await app.waitFor("tray-popover");
  expect(app.shows("tray-section-machines")).toBe(true);
  expect(app.shows("tray-section-accounts")).toBe(true);
  expect(app.shows("tray-provider-claude")).toBe(false);
  expect(app.shows("tray-provider-codex")).toBe(false);
  await app.press("tray-settings-btn");
  await app.waitFor("settings-window");
  await app.press("settings-nav-machines");
  await app.waitFor("machines-add-btn");
  expect(app.texts().join(" ")).not.toContain("排队");
  await app.press("machines-add-btn");
  await app.waitFor("add-machine-sheet");
  await app.waitFor("desktop-server-url");
  expect(app.texts().join(" ")).toContain("https://mac-mini.tail-demo.ts.net");
  await app.press("add-machine-tab-tailnet");
  await app.waitFor("tailnet-peer-peer-1");
  await app.press("add-machine-tab-cli");
  await app.waitFor("cli-install-cmd");
  expect(app.texts().join(" ")).toContain("https://mac-mini.tail-demo.ts.net/install-runner.sh");
  expect(app.texts().join(" ")).toContain("cairn-runner start --server https://mac-mini.tail-demo.ts.net");
  expect(app.texts().join(" ")).not.toContain("127.0.0.1");
  await app.type("cli-approve-code-input", "ABCD-1234");
  await app.press("cli-approve-code-btn");
  await app.waitUntil(() => app.texts().join(" ").includes("已批准"));
  await app.press("add-machine-sheet-confirm");
  await app.waitFor("inspect-m1");
  await app.press("inspect-m1");
  await app.waitFor("runtime-detail-update-trigger");
  await app.press("runtime-detail-update-trigger");
  await app.waitFor("machine-update-all-m1");
  await app.press("machine-update-all-m1");
  await app.waitUntil(() => updates.includes("claude") && updates.includes("codex"));
  await app.waitFor("toast-banner >> nth=0");
  await app.press("toast-close >> nth=0");
  await app.waitUntil(() => !app.shows("toast-banner"), { timeout: 2000 });
});

test("add-machine sheet hides loopback install commands and routes to remote settings", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 800,
    storage: { [STORAGE_KEYS.HOST]: JSON.stringify({ url: "http://127.0.0.1:4310", token: "t", name: "test" }) },
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
      "GET *api/remote/tailscale": { status: 200, body: { state: "off", url: null, consentUrl: null } },
      "GET *api/remote/routes": { status: 200, body: { environmentId: "env-1", routes: [{ kind: "lan", url: "http://127.0.0.1:4310" }] } },
      "GET *api/remote/devices": { status: 200, body: { devices: [] } },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    },
  });
  await app.waitFor("composer-input");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-machines");
  await app.waitFor("machines-add-btn");
  await app.press("machines-add-btn");
  await app.waitFor("add-machine-loopback-warning");
  expect(app.shows("desktop-server-url")).toBe(false);
  expect(app.shows("cli-install-cmd")).toBe(false);
  expect(app.shows("cli-start-cmd")).toBe(false);
  await app.press("add-machine-open-remote");
  await app.waitUntil(() => app.texts().join(" ").includes("访问地址"));
});

test("coordinator renders runner_offline system notice card with clickable task chip", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 800,
    network: {
      "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            {
              id: "runner-offline-m1",
              role: "system",
              createdAt: Date.now() - 120_000,
              content: JSON.stringify({
                kind: "runner_offline",
                machineId: "m1",
                machineName: "Mac mini",
                lastSeenAt: Date.now() - 300_000,
                backAt: null,
                recoveredAt: null,
                todos: [{ id: "t1", seqNum: 5988, title: "双缓冲影子压缩", state: "waiting" }],
              }),
            },
          ],
        },
      },
    },
  });
  await app.waitFor("chief-runner-offline");
  expect(app.texts().join(" ")).toContain("Mac mini 已离线");
  expect(app.shows("runner-offline-todo-t1")).toBe(true);
});

test("settings search replaces local-pairing label, filters sections without touching main composer, and shortcuts sheet opens on ⌘/", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1120,
    height: 760,
    network: {
      "GET *api/bootstrap": { status: 200, body: MOCK_BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [], records: [] } },
      "GET *accounts*": { status: 200, body: { accounts: {} } },
    },
  });
  await app.waitFor("Coordinator");
  await app.keyboard.press("mod+/");
  await app.waitFor("shortcuts-sheet");
  await app.press("shortcuts-sheet-close");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-global-search");
  expect(app.texts().join(" ")).not.toContain("本机配对");
  expect(app.shows("settings-nav-advanced")).toBe(true);
  expect(app.shows("settings-nav-secrets")).toBe(false);
  await app.type("settings-global-search", "ubuntu");
  expect(app.shows("settings-nav-machines")).toBe(true);
  expect(app.shows("settings-nav-secrets")).toBe(false);
  await app.press("settings-global-search-clear");
  expect(app.shows("settings-nav-secrets")).toBe(false);
  await app.type("settings-global-search", "secret");
  expect(app.shows("settings-nav-secrets")).toBe(true);
  await app.press("settings-global-search-clear");
  await app.press("settings-nav-advanced");
  expect(app.shows("settings-nav-secrets")).toBe(true);
});
