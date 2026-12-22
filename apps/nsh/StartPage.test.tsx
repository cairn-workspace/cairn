import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const HEIGHT = 728;

async function openStart(options: { height?: number; coordinator?: boolean } = {}) {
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
          todos: [],
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "POST *api/conversations/*/messages": { status: 201, body: {}, delay: 5000 },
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

test("a suggestion fills the composer, and each kind of conversation has its own", async () => {
  const app = await openStart();
  await app.press("text:梳理今日待办");
  expect(app.count("text:梳理今日待办")).toBe(2);
  await app.press("project-open-p1");
  await app.waitFor("text:准备处理 cairn");
  expect(app.count("text:梳理今日待办")).toBe(0);
  expect(app.count("text:列出没做完的任务")).toBe(1);
});

test("the command menu stays inside a short window", async () => {
  const app = await openStart({ height: 480 });
  await app.type("composer-input", "/");
  await app.waitFor("composer-suggestions");
  expect(app.layout("composer-suggestions")!.y).toBeGreaterThan(40);
});

test("a project without a conversation says so in plain words", async () => {
  const app = await openStart();
  await app.press("project-open-p1");
  await app.waitFor("text:准备处理 cairn");
  await app.type("composer-input", "你好");
  await app.press("composer-send-btn");
  await app.waitFor("text:这个项目还没有可用的对话，请稍后再试");
});
