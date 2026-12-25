import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const say = (id: string, role: string, content: string, at: number) => ({ id, role, content, createdAt: at });

async function start(messages = [
  say("u1", "user", "先看看发布流程", 1),
  say("a1", "assistant", "好的。", 2),
  say("u2", "user", "那就发布吧\n\n![a.png](attachment:team-demo/a.png)", 3),
]) {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: [], todos: [], machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }], coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("composer-input");
  if (messages.length > 0) await app.waitFor("text:先看看发布流程");
  await app.keyboard.press("mod+l");
  return app;
}

test("up in an empty message box brings back what was sent, down goes forward again", async () => {
  const app = await start();
  await app.keyboard.press("up");
  await app.waitUntil(() => app.value("composer-input") === "那就发布吧");
  await app.keyboard.press("up");
  await app.waitUntil(() => app.value("composer-input") === "先看看发布流程");
  await app.keyboard.press("up");
  await app.wait(100);
  expect(app.value("composer-input")).toBe("先看看发布流程");
  await app.keyboard.press("down");
  await app.waitUntil(() => app.value("composer-input") === "那就发布吧");
  await app.keyboard.press("down");
  await app.waitUntil(() => app.value("composer-input") === "");
});

test("up leaves words being written alone", async () => {
  const app = await start();
  await app.type("composer-input", "正在写的话");
  await app.keyboard.press("up");
  await app.wait(150);
  expect(app.value("composer-input")).toBe("正在写的话");
});

test("a conversation without sent messages has nothing to bring back", async () => {
  const app = await start([]);
  await app.keyboard.press("up");
  await app.wait(150);
  expect(app.value("composer-input")).toBe("");
});
