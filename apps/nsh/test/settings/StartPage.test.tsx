import { expect, type OpenOptions, test } from "nsh/test";
import { open } from "../open-app";
import { draftStorageKey, STORAGE_KEYS } from "../../src/lib/storage-keys";

const HEIGHT = 728;

async function openStart(options: { height?: number; coordinator?: boolean; todos?: Record<string, unknown>[]; network?: Extract<OpenOptions["network"], Record<string, unknown>> } = {}) {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1106,
    height: options.height ?? HEIGHT,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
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
  await app.waitUntil(() => app.count("start-page") === 0);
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
  await app.waitUntil(() => app.shows("right-panel") && app.texts().includes("等你确认"));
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

test("the box is empty as soon as the message is in the conversation", async () => {
  const app = await openStart();
  await app.type("composer-input", "看看登录");
  await app.press("composer-send-btn");
  await app.waitFor("text:看看登录");
  expect(app.value("composer-input") ?? "").toBe("");
});

test("a message that could not be sent comes back into the box", async () => {
  const app = await openStart({ network: { "POST *api/conversations/*/messages": { status: 500, body: { error: "x" } } } });
  await app.type("composer-input", "看看登录");
  await app.press("composer-send-btn");
  await app.waitUntil(() => app.value("composer-input") === "看看登录" && app.shows("start-page"));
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

test("the sent words stay out of the box while the new conversation is fetched", async () => {
  let started = false;
  const app = await openStart({
    network: {
      "POST *api/teams/*/chief/threads": () => {
        started = true;
        return { status: 201, body: {} };
      },
      "GET *api/conversations/*": () => ({ status: 200, body: { messages: [] }, delay: started ? 1500 : 0 }),
    },
  });
  await app.press("project-open-p1");
  await app.waitFor("text:准备处理 cairn");
  await app.type("composer-input", "你好");
  await app.press("composer-send-btn");
  await app.waitUntil(() => started);
  const seen = new Set<string>();
  for (let i = 0; i < 10; i++) {
    seen.add(app.value("composer-input") ?? "");
    await app.wait(100);
  }
  expect([...seen]).toEqual([""]);
});

test("words typed while a message is on its way are kept", async () => {
  const app = await openStart({ network: { "POST *api/conversations/*/messages": { status: 201, body: {}, delay: 600 } } });
  await app.type("composer-input", "看看登录");
  await app.press("composer-send-btn");
  await app.waitFor("text:看看登录");
  await app.type("composer-input", "再看看注册");
  await app.wait(1200);
  expect(app.value("composer-input")).toBe("再看看注册");
  expect(JSON.parse(app.storage()[draftStorageKey("chief")]).content).toBe("再看看注册");
});
