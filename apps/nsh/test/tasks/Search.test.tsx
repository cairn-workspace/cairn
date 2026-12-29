import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const MODELS = [{ id: "model-a", name: "Model A" }];
const PROVIDERS = [
  ["opencode-go", "OpenCode Go"],
  ["doubao", "豆包（Doubao）"],
  ["deepseek", "DeepSeek"],
  ["openrouter", "OpenRouter"],
  ["moonshot", "Moonshot"],
  ["zhipu", "智谱 GLM"],
  ["minimax", "MiniMax"],
  ["qwen", "通义千问"],
] as const;

const TODOS = [
  { id: "wait", title: "确认发布窗口", projectId: "p1", section: "needs_input", phase: "waiting", seqNum: 1, lastRunAt: 1 },
  ...Array.from({ length: 30 }, (_, i) => ({
    id: `run-${i}`,
    title: `进行中的任务 ${i}`,
    projectId: "p1",
    section: "working",
    phase: "running",
    seqNum: 100 + i,
    lastRunAt: 1_000 - i,
  })),
  { id: "old", title: "整理旧日志", projectId: "p2", section: "resolved", phase: "done", seqNum: 42, lastRunAt: 2 },
];

const start = () =>
  open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
          projects: [
            { id: "p1", name: "cairn", group: "项目" },
            { id: "p2", name: "offer", group: "项目" },
          ],
          todos: TODOS,
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          providers: {
            providers: PROVIDERS.map(([providerId, label]) => ({
              id: `prov-${providerId}`,
              providerId,
              label,
              baseUrl: "https://example.com/v1",
              enabled: true,
              models: MODELS,
            })),
          },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    },
  });

const waitForSearch = async (app: Awaited<ReturnType<typeof start>>) => {
  await app.waitFor("sidebar-search-btn");
  await app.keyboard.press("mod+k");
  await app.waitFor("search-palette-overlay");
};

test("⌘K opens on this conversation's actions, then what waits for the owner, then recent tasks, and Return opens the highlighted one", async () => {
  const app = await start();
  await waitForSearch(app);
  const shown = app.texts();
  const headings = shown.slice(shown.indexOf("复制最新回复")).filter((t) => ["复制最新回复", "等你处理", "最近"].includes(t));
  expect(headings).toEqual(["复制最新回复", "等你处理", "最近"]);
  await app.type("搜索内容", "进行中的任务 0");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("search-palette-overlay"));
  await app.waitFor("text:\u200e进行中的任务 0");
});

test("search finds a finished task by title, number and project, and Return opens it", async () => {
  const app = await start();
  for (const words of ["旧日志", "#42", "offer"]) {
    await waitForSearch(app);
    await app.type("搜索内容", words);
    await app.waitFor("text:整理旧日志");
    await app.keyboard.press("escape");
    expect(app.shows("search-palette-overlay")).toBe(true);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("search-palette-overlay"));
  }
});

test("the search button opens on tasks and the scopes have a row of their own", async () => {
  const app = await start();
  await app.waitFor("sidebar-search-btn");
  await app.press("sidebar-search-btn");
  await app.waitFor("search-palette-overlay");
  expect(app.accessibility("search-scope-tasks")?.selected).toBe(true);
  expect(app.texts().includes("复制最新回复")).toBe(false);
  const field = app.layout("search-palette")!;
  const scopes = app.layout("search-palette-scopes")!;
  expect(scopes.y - field.y).toBeGreaterThan(36);
});

test("⌘K runs what the window can do, with its shortcut beside it", async () => {
  const app = await start();
  await waitForSearch(app);
  await app.type("搜索内容", "右侧面板");
  await app.waitFor("text:显示或隐藏右侧面板");
  await app.keyboard.press("enter");
  await app.waitFor("right-close-btn");
});

test("⌘K opens and closes while the message box has the focus", async () => {
  const app = await start();
  await app.waitFor("composer-input");
  await app.type("composer-input", "草稿");
  await app.keyboard.press("mod+k");
  await app.waitFor("search-palette-overlay");
  await app.keyboard.press("mod+k");
  await app.waitUntil(() => !app.shows("search-palette-overlay"));
  expect(app.value("composer-input")).toContain("草稿");
});

test("Tab narrows search to tasks, projects or actions", async () => {
  const app = await start();
  await waitForSearch(app);
  await app.keyboard.press("tab");
  await app.waitUntil(() => app.texts().includes("\u200e进行中的任务 8"));
  await app.keyboard.press("tab");
  await app.waitUntil(() => app.texts().includes("主会话"));
  await app.keyboard.press("tab");
  await app.waitUntil(() => app.texts().includes("复制最新回复") && !app.texts().includes("主会话"));
});

test("the model picker shows every provider row whole and keeps both columns", async () => {
  const app = await start();
  await app.waitFor("model-picker-trigger");
  await app.keyboard.press("shift+mod+m");
  await app.waitFor("model-provider-qwen");
  const last = app.layout("model-provider-qwen")!;
  const effort = app.layout("effort-rail")!;
  expect(last.y + last.height <= effort.y).toBe(true);
  const name = app.layout("text:豆包（Doubao）")!;
  const row = app.layout("model-provider-doubao")!;
  expect(name.width >= 95).toBe(true);
  expect(row.height).toBe(36);
  await app.press("model-provider-doubao");
  expect(app.layout("model-option-model-a")!.x > row.x + row.width).toBe(true);
});

const OFFER_MESSAGES = [
  { id: "msg-0", role: "user", content: "Kickoff notes for the Q4 rollout checklist.", createdAt: 1700000000000 },
  { id: "msg-1", role: "assistant", content: "Reviewed the deployment checklist and staged the dry run.", createdAt: 1700000001000 },
  { id: "msg-target", role: "assistant", content: "Shipped the telemetry migration after the canary check.", createdAt: 1700000002000 },
  ...Array.from({ length: 16 }, (_, i) => ({
    id: `msg-later-${i}`,
    role: i % 2 === 0 ? "user" : "assistant",
    content: `Follow-up status note #${i + 1}: verified metrics, dashboards, alerts, and rollout step ${i + 1} across all regions without regressions.`,
    createdAt: 1700000003000 + i * 60_000,
  })),
];

test("search finds words inside messages and opens the conversation at that message", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
          projects: [
            { id: "p1", name: "cairn", group: "项目" },
            { id: "p2", name: "offer", group: "项目" },
          ],
          todos: TODOS,
          machines: [],
          chiefThreads: [
            { id: "coord-1", title: "Coordinator" },
            { id: "thread-offer", projectId: "p2", title: "offer" },
          ],
          providers: {
            providers: PROVIDERS.map(([providerId, label]) => ({
              id: `prov-${providerId}`,
              providerId,
              label,
              baseUrl: "https://example.com/v1",
              enabled: true,
              models: MODELS,
            })),
          },
        },
      },
      "GET *api/search*": {
        status: 200,
        body: {
          todos: [],
          projects: [],
          messages: [
            {
              id: "msg-target",
              threadId: "thread-offer",
              projectId: "p2",
              projectName: "offer",
              role: "assistant",
              snippet: "Shipped the telemetry migration after the canary check.",
              createdAt: 1700000002000,
            },
          ],
        },
      },
      "GET *api/conversations/thread-offer*": {
        status: 200,
        body: { messages: OFFER_MESSAGES },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    },
  });
  await waitForSearch(app);
  await app.type("搜索内容", "telemetry migration");
  await app.waitFor("text:Shipped the telemetry migration after the canary check.");
  await app.wait(150);
  await app.screenshot("dist/nsh-screenshots/01-search-message-hit.png").catch(() => undefined);
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("search-palette-overlay"));
  await app.waitFor("jumped-message-msg-target");
  const targetBox = app.layout("jumped-message-msg-target")!;
  expect(targetBox.y).toBeGreaterThanOrEqual(0);
  expect(targetBox.y).toBeLessThan(700);
  await app.wait(150);
  await app.screenshot("dist/nsh-screenshots/02-jumped-to-message.png").catch(() => undefined);
});
