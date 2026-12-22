import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const task = (id: string, title: string) => ({ id, title, projectId: "p1", seqNum: 1, phase: "running", section: "working" });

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
          todos: [task("t1", "修复登录"), task("t2", "整理更新说明")],
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "PATCH *api/todos/t1": { status: 200, body: {} },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("composer-input");
  return app;
};

const titleOf = async (app: Awaited<ReturnType<typeof start>>, title: string) => app.waitUntil(() => app.texts().filter((t) => t === title).length === 3);

test("the arrows with Option and Command walk the sidebar's tasks and stop at the end", async () => {
  const app = await start();
  await app.keyboard.press("mod+alt+down");
  await titleOf(app, "修复登录");
  await app.keyboard.press("mod+alt+down");
  await titleOf(app, "整理更新说明");
  await app.keyboard.press("mod+alt+down");
  await titleOf(app, "整理更新说明");
  await app.keyboard.press("mod+alt+up");
  await titleOf(app, "修复登录");
});

test("the open task is renamed from the keyboard and the server is told", async () => {
  const app = await start();
  await app.keyboard.press("mod+alt+r");
  await app.wait(100);
  expect(app.shows("rename-task-input")).toBe(false);
  await app.keyboard.press("mod+alt+down");
  await titleOf(app, "修复登录");
  await app.keyboard.press("mod+alt+r");
  await app.waitFor("rename-task-input");
  await app.type("rename-task-input", "跳转");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("rename-task-input"));
  const sent = app.requests().filter((r) => r.method === "PATCH");
  expect(sent.length).toBe(1);
  expect(String(sent[0]!.body)).toContain("跳转");
});
