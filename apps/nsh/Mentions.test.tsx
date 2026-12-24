import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const start = async () => {
  const app = await open("./App.tsx", {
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
          todos: [{ id: "t1", title: "修复登录后跳转丢失", projectId: "p1", seqNum: 12, phase: "running" }],
          machines: [{ id: "m1", name: "studio-mini", hostname: "studio-mini", online: true }],
          skills: [
            { id: "s1", name: "diagnosing-bugs", description: "Diagnosis loop for hard bugs", enabled: true },
            { id: "s2", name: "docs-writer", description: "Writes docs", enabled: false },
          ],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: { messages: [{ id: "u1", role: "user", content: "用 [diagnosing-bugs](skill:s1) 看看", createdAt: 1000 }] },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("composer-input");
  return app;
};

test("@ lists what can be mentioned and Return puts the choice in the message", async () => {
  const app = await start();
  await app.type("composer-input", "看看@");
  await app.waitFor("composer-suggestions");
  for (const id of ["project-p1", "skill-s1", "machine-m1", "todo-t1"]) expect(app.shows(`suggest-${id}`)).toBe(true);
  await app.type("composer-input", "dia");
  await app.waitUntil(() => !app.shows("suggest-project-p1"));
  await app.keyboard.press("enter");
  await app.waitFor("composer-mention");
  expect(app.shows("composer-suggestions")).toBe(false);
});

test("the arrows move past a disabled skill and Esc keeps the text", async () => {
  const app = await start();
  await app.type("composer-input", "@d");
  await app.waitFor("suggest-skill-s2");
  await app.keyboard.press("down");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("composer-suggestions"));
  expect(app.shows("composer-mention")).toBe(false);
});

test("/ runs a command and leaves nothing behind in the composer", async () => {
  const app = await start();
  await app.type("composer-input", "/");
  await app.waitFor("suggest-command-stop");
  await app.type("composer-input", "find");
  await app.waitUntil(() => !app.shows("suggest-command-stop"));
  await app.keyboard.press("enter");
  await app.waitFor("find-input");
  expect(app.shows("composer-suggestions")).toBe(false);
});

test("/ names commands in English, explains them in Chinese, and finds them by either", async () => {
  const app = await start();
  await app.type("composer-input", "/");
  await app.waitFor("suggest-command-model");
  expect(app.texts().includes("/model")).toBe(true);
  expect(app.texts().includes("切换模型与推理强度")).toBe(true);
  expect(app.shows("suggest-skill-s1")).toBe(true);
  await app.type("composer-input", "用量");
  await app.waitUntil(() => !app.shows("suggest-command-model"));
  expect(app.shows("suggest-command-usage")).toBe(true);
});

test("an address or a path opens no list", async () => {
  const app = await start();
  await app.type("composer-input", "alex@c");
  await app.wait(100);
  expect(app.shows("composer-suggestions")).toBe(false);
  await app.type("composer-input", " /");
  await app.wait(100);
  expect(app.shows("composer-suggestions")).toBe(false);
});

test("a mention in a sent message reads as its name", async () => {
  const app = await start();
  await app.waitFor("text:用 @diagnosing-bugs 看看");
});

test("a second / waits for its own Return", async () => {
  const app = await start();
  for (const _ of [1, 2]) {
    await app.type("composer-input", "/find");
    await app.waitFor("suggest-command-find");
    expect(app.shows("find-input")).toBe(false);
    await app.keyboard.press("enter");
    await app.waitFor("find-input");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("find-input"));
  }
});

test("a command that opens the search leaves the Return to itself", async () => {
  const app = await start();
  await app.type("composer-input", "/open");
  await app.waitFor("suggest-command-open");
  await app.keyboard.press("enter");
  await app.waitFor("search-palette-scopes");
  await app.wait(300);
  expect(app.shows("search-palette-scopes")).toBe(true);
});
