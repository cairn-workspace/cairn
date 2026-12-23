import { expect, type OpenOptions, test } from "nsh/test";
import { dockStep } from "./src/components/StartPage";
import { open } from "./test/open-app";

const HEIGHT = 728;

async function openStart(options: { height?: number; coordinator?: boolean; todos?: Record<string, unknown>[]; network?: Extract<OpenOptions["network"], Record<string, unknown>> } = {}) {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1106,
    height: options.height ?? HEIGHT,
    storage: { "cairn.onboarding.done.v1": "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "t",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
          todos: options.todos ?? [],
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "POST *api/conversations/*/messages": { status: 201, body: {}, delay: 5000 },
      ...options.network,
    },
  });
  await app.waitFor("start-page", { timeout: 10000 });
  return app;
}

test("an empty conversation has its composer in the middle, and the first message sends it to the bottom", async () => {
  const app = await openStart();
  const middle = app.layout("composer-bar")!;
  expect(Math.abs(middle.y + middle.height / 2 - HEIGHT / 2)).toBeLessThan(12);

  await app.type("composer-input", "看看登录为什么跳回首页");
  await app.press("composer-send-btn");
  await app.waitFor("text:看看登录为什么跳回首页");
  expect(app.count("start-page")).toBe(0);
  const docked = app.layout("composer-bar")!;
  expect(HEIGHT - (docked.y + docked.height)).toBeLessThan(20);
});

test("the suggestions come from the real tasks, and picking one that waits opens it", async () => {
  const app = await openStart({ todos: [
    { id: "w1", title: "确认发布窗口", projectId: "p1", section: "needs_input", phase: "waiting", lastRunAt: 5 },
    { id: "d1", title: "修复登录跳转", projectId: "p1", section: "resolved", phase: "done", lastRunAt: 9 },
  ] });
  expect(app.texts().filter((t) => t.includes("「"))).toEqual(["处理「确认发布窗口」", "继续「修复登录跳转」"]);
  await app.press("start-suggestion-waiting");
  await app.waitUntil(() => !app.shows("start-page"));
});

test("a suggestion fills the composer, and each kind of conversation has its own", async () => {
  const app = await openStart();
  await app.press("text:梳理今日待办");
  expect(app.count("text:梳理今日待办")).toBe(2);
  await app.press("project-open-p1");
  await app.waitFor("text:准备处理 cairn");
  expect(app.count("text:梳理今日待办")).toBe(0);
  expect(app.shows("start-suggestion-goal")).toBe(true);
});

test("the command menu stays inside a short window", async () => {
  const app = await openStart({ height: 480 });
  await app.type("composer-input", "/");
  await app.waitFor("composer-suggestions");
  expect(app.layout("composer-suggestions")!.y).toBeGreaterThan(40);
});

test("the first message of a project without a conversation starts one there", async () => {
  const started: unknown[] = [];
  const app = await openStart({
    network: {
      "POST *api/teams/*/chief/threads": (request) => {
        started.push((JSON.parse(request.body ?? "{}") as { projectId: unknown }).projectId);
        return { status: 201, body: {} };
      },
    },
  });
  await app.press("project-open-p1");
  await app.waitFor("text:准备处理 cairn");
  await app.type("composer-input", "你好");
  await app.press("composer-send-btn");
  await app.wait(500);
  expect(started).toEqual(["p1"]);
});

test("sending slides the message box down once: what arrives meanwhile keeps it going, and opening or switching never slides", () => {
  const start = { view: "coordinator", lifted: true };
  const talking = { view: "coordinator", lifted: false };
  expect(dockStep(start, talking)).toBe("slide");
  expect(dockStep(talking, talking)).toBe("keep");
  expect(dockStep(talking, start)).toBe("settle");
  expect(dockStep(start, { view: "p:p1", lifted: false })).toBe("settle");
});

test("reading the conversation again after sending keeps what is on screen until the answer is here", async () => {
  let sent = false;
  const app = await openStart({
    network: {
      "GET *api/conversations/*": () => (sent ? { status: 200, body: { messages: [{ id: "u1", role: "user", content: "看看登录", createdAt: 1 }] }, delay: 1500 } : { status: 200, body: { messages: [] } }),
      "POST *api/conversations/*/messages": () => {
        sent = true;
        return { status: 201, body: {} };
      },
    },
  });
  await app.type("composer-input", "看看登录");
  await app.press("composer-send-btn");
  await app.waitUntil(() => sent);
  await app.wait(1600);
  expect(app.shows("start-page")).toBe(false);
});

test("the command menu is as wide as the box it belongs to", async () => {
  const app = await openStart();
  await app.type("composer-input", "/");
  await app.waitFor("composer-suggestions");
  expect(app.layout("composer-suggestions")!.width).toBe(app.layout("composer-bar")!.width);
});
