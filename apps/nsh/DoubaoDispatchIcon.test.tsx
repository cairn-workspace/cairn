import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import type { CairnTodo } from "./src/api/types";
import { createFakeTeamWs } from "./test/fake-team-ws";
import { open } from "./test/open-app";

const todo = (id: string, title: string, over: Record<string, unknown> = {}) => ({
  id, title, projectId: "p1", section: "working", phase: "building", seqNum: 1, oarSessionId: `oar-${id}`, execution: { runtime: "claude" }, ...over,
});
const say = (id: string, role: string, content: unknown, at: number) => ({ id, role, content, createdAt: at });
const made = (id: string, result: unknown, at: number) =>
  say(id, "assistant", { kind: "toolcall", call: { id, name: "dispatch_task", arguments: { title: id }, result, startedAt: at - 1, endedAt: at } }, at);
const TWO = [
  say("u", "user", "把豆包和 Codex 任务一起跑起来", 1000),
  say("a", "assistant", "两个任务已经派出去了。", 2000),
  made("d1", { id: "t1" }, 3000),
  made("d2", { id: "t2" }, 4000),
];

type Route = StubResponse | ((req: StubRequest) => StubResponse);
const start = (messages: unknown[], todos: unknown[], network: Record<string, Route> = {}) => {
  const ws = createFakeTeamWs(network);
  return open("./App.tsx", {
    platform: "macos", width: 1280, height: 820,
    network: {
      ...ws.network,
      ...network,
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
          todos, machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/*/records*": { status: 200, body: { records: [], summary: {}, latestGlobalSeq: 0 } },
      "GET *api/oar/sessions/*/events*": { status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", parts: [], open: true },
      ...network,
    },
  });
};

test("Doubao ACP dispatched tasks render the Doubao mark in dispatch rows, tabs, and task headers alongside Codex", async () => {
  const doubaoExec = { runtime: "acp", provider: "acp:doubao", modelId: "doubao/person-kimi-k3-2-flash" };
  const todos = [
    todo("t1", "整理竞品调研", { oarSessionId: undefined, latestBuildId: undefined, lastRunAt: undefined, execution: doubaoExec }),
    todo("t2", "补接口测试", { execution: { runtime: "codex", modelId: "gpt-5.1-codex" } }),
  ] as CairnTodo[];
  const app = await start(TWO, todos, {
    "GET *api/sessions/s-t1*": { status: 200, body: { session: { id: "s-t1", runtime: "acp", status: "running" }, todo: todos[0] } },
    "GET *api/sessions/s-t2*": { status: 200, body: { session: { id: "s-t2", runtime: "codex", status: "running" }, todo: todos[1] } },
  });
  await app.setColorScheme("light");
  await app.waitFor("started-task-t2");
  expect(app.shows("task-group")).toBe(true);
  expect(app.shows("task-agent-acp-doubao")).toBe(true);
  expect(app.shows("task-agent-codex")).toBe(true);
  await app.screenshot("dist/nsh-screenshots/doubao-01-dispatch-card-light.png").catch(() => {});

  await app.press("started-task-t1");
  await app.waitFor("task-thread-tab-t1");
  await app.waitFor("right-task-tab-t1");
  expect(app.shows("right-task-tab-t1")).toBe(true);
  expect(app.shows("task-before-log-model")).toBe(true);
  expect(app.shows("task-agent-acp-doubao")).toBe(true);
  await app.screenshot("dist/nsh-screenshots/doubao-02-task-tab-and-header-light.png").catch(() => {});

  await app.press("started-task-t2");
  await app.waitFor("task-thread-tab-t2");
  expect(app.shows("right-task-tab-t2")).toBe(true);
  await app.screenshot("dist/nsh-screenshots/doubao-03-codex-sibling-light.png").catch(() => {});

  await app.press("right-task-tab-t1");
  await app.waitFor("text:整理竞品调研");
  expect(app.shows("right-task-tab-t1")).toBe(true);
});
