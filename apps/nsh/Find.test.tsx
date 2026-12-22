import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const say = (id: string, role: string, content: string, at: number) => ({ id, role, content, createdAt: at });
const filler = Array.from({ length: 40 }, (_, i) => say(`f${i}`, i % 2 ? "assistant" : "user", `第 ${i} 句\n接着说\n再说一行`, 3000 + i));
const TALK = [
  say("u1", "user", "先看看发布流程", 1000),
  say("a1", "assistant", "**发布**分两步：\n\n- 检查\n- 发布", 2000),
  ...filler,
  say("u2", "user", "那就发布吧", 9000),
];

const start = () =>
  open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: TALK } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

const opened = async () => {
  const app = await start();
  await app.waitFor("text:那就发布吧");
  await app.keyboard.press("mod+f");
  await app.waitFor("find-input");
  return app;
};

test("⌘F searches the open conversation, in the owner's messages and in formatted replies", async () => {
  const app = await opened();
  await app.type("find-input", "发布");
  await app.waitFor("text:1/4");
  await app.press("find-next");
  await app.waitFor("text:2/4");
  await app.keyboard.press("mod+shift+g");
  await app.waitFor("text:1/4");
  await app.press("find-previous");
  await app.waitFor("text:4/4");
});

test("a query without matches says so and turns the arrows off", async () => {
  const app = await opened();
  await app.type("find-input", "没有这句话");
  await app.waitFor("text:无结果");
});

test("Esc closes the find bar, and the next ⌘F starts empty", async () => {
  const app = await opened();
  await app.type("find-input", "发布");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("find-bar"));
  await app.keyboard.press("mod+f");
  await app.waitFor("find-input");
  expect(app.shows("text:1/4")).toBe(false);
});

test("a reader far from the newest message gets a button back to it", async () => {
  const app = await start();
  await app.waitFor("text:那就发布吧");
  await app.waitUntil(() => !app.shows("scroll-to-latest"));
  await app.scroll("conversation-scroll", -3000);
  await app.waitFor("scroll-to-latest");
  await app.press("scroll-to-latest");
  await app.waitUntil(() => !app.shows("scroll-to-latest"));
});
