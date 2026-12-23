import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { writeFile } from "fs/promises";
import { homedir } from "os";
import { open } from "./test/open-app";

const say = (id: string, role: string, content: unknown, at: number) => ({ id, role, content, createdAt: at });
const made = (id: string, result: unknown, at: number) =>
  say(id, "assistant", { kind: "toolcall", call: { id, name: "dispatch_task", arguments: { title: id }, result, startedAt: at - 1, endedAt: at } }, at);
const rec = (sessionId: string, globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId, runEpoch: 1, oarSeq: globalSeq, globalSeq, at: 1_790_000_000_000 + globalSeq * 1000, kind, payload,
});
const page = (...records: ReturnType<typeof rec>[]): StubResponse => ({
  status: 200, body: { records, summary: {}, latestGlobalSeq: records.at(-1)?.globalSeq ?? 0 },
});
const sse = (parts: { body: string; delay?: number }[] = []): StubResponse => ({
  status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", parts, open: true,
});

const TODOS = [
  {
    id: "t1",
    title: "修复登录跳转",
    projectId: "p1",
    section: "working",
    phase: "building",
    seqNum: 12,
    oarSessionId: "oar-t1",
    execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
  },
  {
    id: "t2",
    title: "整理发布说明",
    projectId: "p1",
    section: "needs_input",
    phase: "waiting",
    seqNum: 13,
    oarSessionId: "oar-t2",
    execution: { runtime: "codex", modelId: "gpt-5.4", machineId: "m1" },
  },
];

const COORD_MESSAGES = [
  say("m1", "user", "帮我同时推进登录跳转修复和发布说明整理。", 1_790_000_001_000),
  say("m2", "assistant", "主对话保持在线，两个任务已经并行派发。", 1_790_000_002_000),
  made("d1", { id: "t1" }, 1_790_000_003_000),
  made("d2", { id: "t2" }, 1_790_000_004_000),
];

type Route = StubResponse | ((req: StubRequest) => StubResponse);

const start = (extraNetwork: Record<string, Route> = {}, extraBoot: Record<string, unknown> = {}) =>
  open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { "cairn.onboarded.v1": "1", "cairn.appearance": "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
          todos: TODOS,
          machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
          ...extraBoot,
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: COORD_MESSAGES } },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-t1/records*": page(
        rec("oar-t1", 1, "user", { text: "修复 OAuth 登录完成后未跳回原页面。" }),
        rec("oar-t1", 2, "assistant", { text: "任务一回复：已定位回调参数丢失。" }),
      ),
      "GET *api/oar/sessions/oar-t2/records*": page(
        rec("oar-t2", 1, "user", { text: "汇总本周已合并 PR 并起草发布说明。" }),
        rec("oar-t2", 2, "assistant", { text: "任务二回复：已整理 14 项改动摘要。" }),
      ),
      "GET *api/oar/sessions/*/events*": sse(),
      ...extraNetwork,
    },
  });

test("clicking a task opens a Safari-style task-thread tab in RightPanel while keeping Coordinator visible on the left", async () => {
  const app = await start();
  await app.waitFor("started-task-t1");
  expect(app.shows("right-panel")).toBe(false);

  await app.press("started-task-t1");
  await app.waitFor("task-thread-tab-t1");
  await app.waitFor("任务一回复：已定位回调参数丢失。");

  expect(app.shows("right-panel")).toBe(true);
  expect(app.shows("right-pill-task-thread")).toBe(true);
  expect(app.shows("主对话保持在线，两个任务已经并行派发。")).toBe(true);
  expect(app.shows("task-group")).toBe(true);
});

test("opening a second task adds a second pill tab, deduplicates re-clicks, and keeps thread state isolated", async () => {
  const app = await start();
  await app.waitFor("started-task-t1");

  await app.press("started-task-t1");
  await app.waitFor("任务一回复：已定位回调参数丢失。");

  await app.press("worker-row-t2");
  await app.waitFor("task-thread-tab-t2");
  await app.waitFor("任务二回复：已整理 14 项改动摘要。");

  expect(app.count("right-pill-task-thread")).toBe(2);
  expect(app.shows("主对话保持在线，两个任务已经并行派发。")).toBe(true);
  expect(app.shows("任务一回复：已定位回调参数丢失。")).toBe(false);

  await app.press("started-task-t1");
  await app.waitFor("task-thread-tab-t1");
  await app.waitFor("任务一回复：已定位回调参数丢失。");
  expect(app.count("right-pill-task-thread")).toBe(2);
  expect(app.shows("任务二回复：已整理 14 项改动摘要。")).toBe(false);
});

test("opening a task replaces an active new-tab chooser, and closing and restoring a task-thread tab works cleanly", async () => {
  const app = await start();
  await app.waitFor("started-task-t1");

  await app.keyboard.press("mod+t");
  await app.waitFor("new-tab-page");
  expect(app.shows("right-pill-new-tab")).toBe(true);

  await app.press("started-task-t1");
  await app.waitFor("task-thread-tab-t1");
  expect(app.shows("right-pill-new-tab")).toBe(false);
  expect(app.count("right-pill-task-thread")).toBe(1);

  await app.keyboard.press("mod+w");
  await app.waitUntil(() => !app.shows("task-thread-tab-t1"));
  expect(app.shows("right-pill-task-thread")).toBe(false);

  await app.keyboard.press("mod+shift+t");
  await app.waitFor("task-thread-tab-t1");
  await app.waitFor("任务一回复：已定位回调参数丢失。");
  expect(app.count("right-pill-task-thread")).toBe(1);
});

test("TasksTab, SearchPalette, and stepTask all open task-thread tabs in RightPanel without leaving Coordinator", async () => {
  const app = await start();
  await app.waitFor("started-task-t1");

  await app.press("right-toggle-btn");
  await app.waitFor("task-row-t1");
  await app.press("task-row-t1");
  await app.waitFor("task-thread-tab-t1");
  expect(app.shows("主对话保持在线，两个任务已经并行派发。")).toBe(true);

  await app.keyboard.press("mod+alt+down");
  await app.waitFor("task-thread-tab-t2");
  expect(app.count("right-pill-task-thread")).toBe(2);
  expect(app.shows("主对话保持在线，两个任务已经并行派发。")).toBe(true);

  await app.keyboard.press("mod+k");
  await app.waitFor("search-palette-overlay");
  await app.type("搜索内容", "修复登录跳转");
  await app.keyboard.press("enter");
  await app.waitFor("task-thread-tab-t1");
  expect(app.count("right-pill-task-thread")).toBe(2);
});

test("sending a follow-up inside TaskThreadTab posts to that task without mutating Coordinator", async () => {
  const sent: StubRequest[] = [];
  const app = await start({
    "POST *api/oar/sessions/oar-t1/input": (req) => {
      sent.push(req);
      return { status: 200, body: { ok: true } };
    },
  });
  await app.waitFor("started-task-t1");
  await app.press("started-task-t1");
  await app.waitFor("task-thread-composer-input");

  await app.type("task-thread-composer-input", "顺便补一条单元测试");
  await app.press("task-thread-send-btn");

  await app.waitUntil(() => sent.length === 1);
  expect(String(sent[0]!.body)).toContain("顺便补一条单元测试");
  expect(app.shows("主对话保持在线，两个任务已经并行派发。")).toBe(true);
});

test("a long task keeps its state and its menu in reach at the end of the record", async () => {
  const app = await start({
    "GET *api/oar/sessions/oar-t1/records*": page(
      rec("oar-t1", 1, "user", { text: "修复 OAuth 登录完成后未跳回原页面。" }),
      rec("oar-t1", 2, "assistant", { text: Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 段说明。`).join("\n\n") }),
    ),
  });
  await app.press("started-task-t1");
  await app.waitFor("第 60 段说明。");
  await app.wait(900);
  const tab = app.layout("task-thread-tab-t1")!;
  const menu = app.layout("task-thread-menu-btn")!;
  expect(menu.y).toBeGreaterThan(tab.y - 1);
  expect(menu.y + menu.height).toBeLessThan(tab.y + 60);
});

const uploads: Record<string, Route> = {
  "POST *api/uploads/grant": { status: 200, body: { uploadUrl: "/up", grant: "g", key: "team-demo/x1.md", attachmentId: "x1" } },
  "POST *up/upload": { status: 200, body: {} },
};

const CATALOG = {
  modelSources: {
    sources: [
      {
        provider: "anthropic",
        providerLabel: "Anthropic",
        runnable: true,
        models: [
          { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thinkingLevels: ["low", "high"] },
          { id: "claude-opus-4-6", name: "Claude Opus 4.6", thinkingLevels: ["low", "high"] },
        ],
      },
    ],
  },
};

test("the model picked in a task is that task's, and the Coordinator keeps its own", async () => {
  const chosen: string[] = [];
  const app = await start(
    {
      "GET *api/oar/sessions/oar-t1/model": { status: 200, body: { choice: { provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: null } } },
      "PUT *": (req) => {
        chosen.push(`${req.url.replace(/^.*\/api/, "")} ${String(req.body)}`);
        return { status: 200, body: {} };
      },
    },
    CATALOG,
  );
  await app.press("started-task-t1");
  await app.waitFor("task-model-trigger");
  await app.waitUntil(() => app.texts().includes("Claude Sonnet 4.6"));
  await app.press("task-model-trigger");
  await app.waitFor("Claude Opus 4.6");
  await app.press("Claude Opus 4.6");
  await app.waitUntil(() => chosen.length === 1);
  expect(chosen[0]).toContain("/oar/sessions/oar-t1/model");
  expect(chosen[0]).toContain("claude-opus-4-6");
  await app.waitUntil(() => app.texts().includes("Claude Opus 4.6"));
});

test("a file dropped on a task waits in that task's box and is sent there", async () => {
  await writeFile(`${homedir()}/task-notes.md`, "hi");
  const sent: string[] = [];
  const app = await start({
    ...uploads,
    "POST *api/oar/sessions/oar-t1/input": (req) => {
      sent.push(String(req.body));
      return { status: 200, body: { ok: true } };
    },
  });
  await app.press("started-task-t1");
  await app.waitFor("task-thread-composer-input");
  await app.dropFiles("task-thread-tab-t1", [`file://${homedir()}/task-notes.md`]);
  await app.waitFor("text:Markdown");
  expect(app.layout("file-tile")!.x).toBeGreaterThan(app.layout("task-thread-tab-t1")!.x - 1);
  await app.waitUntil(() => !app.texts().includes("上传中…"));
  await app.press("task-thread-send-btn");
  await app.waitUntil(() => sent.length === 1);
  expect(sent[0]!).toContain("task-notes.md");
  await app.waitUntil(() => !app.shows("pending-attachments"));
});

test("a task held by a limit says when it goes on, and that can be switched off and on", async () => {
  const back = Date.now() + 2 * 3_600_000;
  let resumeAt: number | null = back;
  const asked: unknown[] = [];
  const held = () => TODOS.map((one) => (one.id === "t1" ? { ...one, quotaWait: { kind: "quota", providerId: "claude", label: null, retryAfterMs: null, probeAt: back, userResumeAt: resumeAt } } : one));
  const app = await start({
    "GET *api/bootstrap": () => ({
      status: 200,
      body: {
        teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: [{ id: "p1", name: "cairn" }], todos: held(),
        machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
        chiefThreads: [{ id: "coord-1", title: "Coordinator" }], coordinatorChief: { threadId: "coord-1", chief: {} },
      },
    }),
    "POST *api/todos/t1/resume": (req) => {
      const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
      asked.push(body);
      resumeAt = body.resume ? back : null;
      return { status: 200, body: { userResumeAt: resumeAt } };
    },
  });
  await app.waitFor("started-task-t1");
  await app.press("started-task-t1");
  await app.waitFor("task-auto-continue");
  expect(app.texts().join("\n")).toContain("到时自动继续");
  await app.press("task-auto-continue-toggle");
  await app.waitUntil(() => app.texts().join("\n").includes("不会自动继续"));
  await app.press("task-auto-continue-toggle");
  await app.waitUntil(() => app.texts().join("\n").includes("到时自动继续"));
  expect(asked).toEqual([{ resume: false }, { resume: true }]);
});

test("a task that is not held says nothing about going on", async () => {
  const app = await start();
  await app.waitFor("started-task-t1");
  await app.press("started-task-t1");
  await app.waitFor("task-thread-tab-t1");
  expect(app.shows("task-auto-continue")).toBe(false);
});

test("the record being read stays where it is while earlier ones arrive above it", async () => {
  const all = Array.from({ length: 80 }, (_, i) => rec("oar-t1", i + 1, "error", { message: `第 ${i + 1} 条：${"用来撑高的内容。".repeat(12)}` }));
  const app = await start({
    "GET *api/oar/sessions/oar-t1/records*": (req) => (req.url.includes("beforeSeq") ? page(...all.slice(0, 40)) : page(...all.slice(40))),
  });
  await app.waitFor("started-task-t1");
  await app.press("started-task-t1");
  await app.waitFor("load-earlier-records");
  await app.wait(700);
  await app.scroll("task-thread-scroll-t1", -20_000);
  await app.wait(300);
  const line = `text:${(all[40]!.payload as { message: string }).message}`;
  const before = app.layout(line)!.y;
  await app.press("load-earlier-records");
  await app.waitUntil(() => !app.shows("load-earlier-records"));
  await app.wait(700);
  expect(Math.abs(app.layout(line)!.y - before)).toBeLessThan(60);
});
