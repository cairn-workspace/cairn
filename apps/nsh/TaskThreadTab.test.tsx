import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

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

const start = (extraNetwork: Record<string, Route> = {}) =>
  open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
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
  expect(app.shows("task-state")).toBe(false);
  expect(menu.y).toBeGreaterThan(tab.y - 1);
  expect(menu.y + menu.height).toBeLessThan(tab.y + tab.height + 1);
});

test("a connected app's tool keeps its raw name, without the app's name repeated at the start, and has the full name inside", async () => {
  const call = (seq: number, tool: string) => rec("oar-t1", seq, "tool", { callId: `c${seq}`, stage: "ended", result: "ok", tool, input: { q: "x" }, output: "ok" });
  const app = await start({
    "GET *api/oar/sessions/oar-t1/records*": page(
      rec("oar-t1", 1, "user", { text: "查一下" }),
      call(2, "connector_linear__list_issues"),
      call(3, "mcp__github__github_create_pull_request"),
      rec("oar-t1", 4, "assistant", { text: "查好了。" }),
    ),
  });
  await app.waitFor("started-task-t1");
  await app.press("started-task-t1");
  await app.waitFor("查好了。");
  await app.press("trace-turn");
  await app.waitFor("list_issues");
  expect(app.shows("create_pull_request")).toBe(true);
  expect(app.shows("github_create_pull_request")).toBe(false);
  await app.press("work-tool-row >> nth=1");
  await app.waitFor("work-tool-full-name");
  expect(app.shows("github_create_pull_request")).toBe(true);
});

test("TaskThreadTab composer shows the worker model picker and switches the worker model without changing Coordinator", async () => {
  const switched: StubRequest[] = [];
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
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
          coordinatorChief: {
            threadId: "coord-1",
            chief: {
              conversationModel: {
                choice: { provider: "anthropic", modelId: "claude-opus-4-6", thinkingLevel: "medium" },
              },
            },
          },
          providers: {
            providers: [
              { id: "prov-anthropic", providerId: "anthropic", label: "Anthropic", enabled: true },
              { id: "prov-openai", providerId: "openai", label: "OpenAI", enabled: true },
            ],
          },
          modelSources: {
            sources: [
              {
                provider: "anthropic",
                providerLabel: "Anthropic",
                runtime: "claude",
                runnable: true,
                models: [
                  {
                    id: "claude-opus-4-6",
                    name: "Claude Opus 4.6",
                    thinkingLevels: ["low", "medium", "high"],
                    thinkingDefault: "medium",
                  },
                  {
                    id: "claude-sonnet-4-6",
                    name: "Claude Sonnet 4.6",
                    thinkingLevels: ["low", "medium", "high"],
                    thinkingDefault: "medium",
                  },
                ],
              },
              {
                provider: "openai",
                providerLabel: "OpenAI",
                runtime: "codex",
                runnable: true,
                models: [
                  {
                    id: "gpt-5.4",
                    name: "GPT-5.4",
                    thinkingLevels: ["low", "medium", "high"],
                    thinkingDefault: "medium",
                  },
                ],
              },
            ],
          },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: COORD_MESSAGES } },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-t1/records*": page(
        rec("oar-t1", 1, "user", { text: "修复 OAuth 登录完成后未跳回原页面。" }),
        rec("oar-t1", 2, "assistant", { text: "任务一回复：已定位回调参数丢失。" }),
      ),
      "GET *api/oar/sessions/oar-t1/model": {
        status: 200,
        body: {
          choice: { provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: "high" },
        },
      },
      "PUT *api/oar/sessions/oar-t1/model": (req) => {
        switched.push(req);
        return { status: 200, body: { applied: "next_turn" } };
      },
      "GET *api/oar/sessions/*/events*": sse(),
    },
  });

  await app.waitFor("started-task-t1");
  await app.press("started-task-t1");
  await app.waitFor("task-thread-composer-bar");
  await app.waitFor("task-thread-model-picker");
  expect(app.shows("Claude Sonnet 4.6")).toBe(true);
  await app.screenshot("dist/nsh-screenshots/task-thread-model-01-before-switch.png").catch(() => {});

  await app.press("task-thread-model-picker");
  await app.waitFor("task-thread-model-picker-browser");
  await app.screenshot("dist/nsh-screenshots/task-thread-model-02-picker-open.png").catch(() => {});
  await app.press("model-provider-openai");
  await app.waitFor("model-option-gpt-5.4");
  await app.press("model-option-gpt-5.4");

  await app.waitUntil(() => switched.length === 1);
  expect(String(switched[0]!.body)).toContain("gpt-5.4");
  expect(app.shows("GPT-5.4")).toBe(true);
  expect(app.shows("Claude Opus 4.6")).toBe(true);
  await app.screenshot("dist/nsh-screenshots/task-thread-model-03-after-switch.png").catch(() => {});
});
