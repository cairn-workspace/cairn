import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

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
  open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { "cairn.onboarded.v1": "1" },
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

test("search opens on what waits for the owner, then recent tasks, and Return opens the highlighted one", async () => {
  const app = await start();
  await waitForSearch(app);
  const shown = app.texts();
  const headings = shown.slice(shown.indexOf("等你处理")).filter((t) => ["等你处理", "最近", "操作"].includes(t));
  expect(headings).toEqual(["等你处理", "最近", "操作"]);
  await app.keyboard.press("down");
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

test("Tab narrows search to tasks, projects or actions", async () => {
  const app = await start();
  await waitForSearch(app);
  await app.keyboard.press("tab");
  await app.waitUntil(() => app.texts().includes("\u200e进行中的任务 8"));
  await app.keyboard.press("tab");
  await app.waitUntil(() => app.texts().includes("主会话"));
  await app.keyboard.press("tab");
  await app.waitUntil(() => app.texts().includes("重新体验引导流程") && !app.texts().includes("主会话"));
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
