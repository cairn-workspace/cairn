import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

const say = (id: string, role: string, content: unknown, at: number) => ({
  id,
  role,
  content,
  createdAt: at,
});

const made = (id: string, result: unknown, at: number) =>
  say(
    id,
    "assistant",
    {
      kind: "toolcall",
      call: {
        id,
        name: "dispatch_task",
        arguments: { title: id },
        result,
        startedAt: at - 1,
        endedAt: at,
      },
    },
    at,
  );

const TODOS = [
  {
    id: "t1",
    title: "Fix OAuth redirect",
    projectId: "p1",
    section: "working",
    phase: "building",
    seqNum: 12,
    latestBuildId: "conv-t1",
    execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
  },
];

const COORD_MESSAGES = [
  say("m1", "user", "Fix the OAuth callback redirect and verify the login flow.", 1_790_000_001_000),
  say("m2", "assistant", "Dispatched the task to track the OAuth redirect fix.", 1_790_000_002_000),
  made("d1", { id: "t1" }, 1_790_000_003_000),
];

const TASK_MESSAGES = [
  say("tm1", "user", "Fix OAuth redirect after login.", 1_790_000_004_000),
  say("tm2", "assistant", "Located the missing return_to parameter in the callback handler.", 1_790_000_005_000),
];

const AGENT_TODO = [
  { text: "Trace callback parameter loss", state: "done" },
  { text: "Preserve return_to across OAuth redirect", state: "doing" },
  { text: "Add regression test for redirect flow", state: "todo" },
];

type Route = StubResponse | ((req: StubRequest) => StubResponse);

const start = (extraNetwork: Record<string, Route> = {}) =>
  open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.APPEARANCE]: "light",
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
          todos: TODOS,
          machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/coord-1*": {
        status: 200,
        body: { messages: COORD_MESSAGES, agentTodo: null },
      },
      "GET *api/conversations/conv-t1*": {
        status: 200,
        body: { messages: TASK_MESSAGES, agentTodo: null },
      },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      ...extraNetwork,
    },
  });

test("before: task thread without agentTodo renders no checklist card", async () => {
  const app = await start();
  await app.waitFor("started-task-t1");
  await app.press("started-task-t1");
  await app.waitFor("task-thread-tab-t1");
  await app.waitFor("Located the missing return_to parameter in the callback handler.");

  expect(app.shows("task-thread-agent-todo")).toBe(false);
  await app.screenshot(`${SHOT_DIR}/before-no-checklist.png`);
});

test("after: task thread with agentTodo shows done, doing, and todo states and toggles collapse", async () => {
  const app = await start({
    "GET *api/conversations/conv-t1*": {
      status: 200,
      body: { messages: TASK_MESSAGES, agentTodo: AGENT_TODO },
    },
  });
  await app.waitFor("started-task-t1");
  await app.press("started-task-t1");
  await app.waitFor("task-thread-tab-t1");
  await app.waitFor("task-thread-agent-todo");
  await app.waitFor("Preserve return_to across OAuth redirect");

  expect(app.shows("task-thread-agent-todo-item-0")).toBe(true);
  expect(app.shows("task-thread-agent-todo-item-1")).toBe(true);
  expect(app.shows("task-thread-agent-todo-item-2")).toBe(true);
  expect(app.shows("task-thread-agent-todo-item-state-0")).toBe(true);
  expect(app.shows("task-thread-agent-todo-item-state-1")).toBe(true);
  expect(app.shows("task-thread-agent-todo-item-state-2")).toBe(true);
  expect(app.shows("Trace callback parameter loss")).toBe(true);
  expect(app.shows("Add regression test for redirect flow")).toBe(true);
  expect(app.shows("1/3")).toBe(true);

  await app.screenshot(`${SHOT_DIR}/after-checklist-expanded.png`);

  await app.press("task-thread-agent-todo-toggle");
  await app.waitFor("task-thread-agent-todo-collapsed-active");
  expect(app.shows("task-thread-agent-todo-list")).toBe(false);

  await app.screenshot(`${SHOT_DIR}/after-checklist-collapsed.png`);
});
