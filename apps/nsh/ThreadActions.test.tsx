import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const task = (id: string, title: string, spec?: string) => ({ id, title, spec, projectId: "p1", seqNum: 1, phase: "running", section: "working" });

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
          todos: [task("t1", "修复登录", "登录后回到原来的页面"), task("t2", "整理更新说明")],
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "PATCH *api/todos/t1": { status: 200, body: {} },
      "POST *api/todos/t1/archive": { status: 200, body: {} },
      "POST *api/todos/t1/unarchive": { status: 200, body: {} },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("composer-input");
  return app;
};

const titleOf = async (app: Awaited<ReturnType<typeof start>>, title: string) => app.waitUntil(() => app.texts().filter((t) => t === title).length === 2);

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

test("the palette offers what the open conversation can do, renaming only for a task", async () => {
  const app = await start();
  await app.keyboard.press("mod+k");
  await app.waitFor("复制整段对话");
  expect(app.shows("重命名任务…")).toBe(false);
  await app.press("复制整段对话");
  await app.waitFor("这个对话还没有内容");
  await app.keyboard.press("mod+alt+down");
  await titleOf(app, "修复登录");
  await app.keyboard.press("mod+k");
  await app.waitFor("重命名任务…");
  await app.press("重命名任务…");
  await app.waitFor("rename-task-input");
});

test("the title fades while another app is in front and comes back with the app", async () => {
  const app = await start();
  const opacity = () => Number((app.viewStyle("thread-title-trigger")?.opacity ?? 1).toFixed(2));
  expect(opacity()).toBe(1);
  await app.setLifecycle("inactive");
  expect(opacity()).toBe(0.4);
  await app.setLifecycle("active");
  expect(opacity()).toBe(1);
});

test("a task without a log shows what was asked as a message, and always what state it is in", async () => {
  const app = await start();
  await app.keyboard.press("mod+alt+down");
  await app.waitFor("登录后回到原来的页面");
  expect(app.shows("user-bubble")).toBe(true);
  await app.keyboard.press("mod+alt+down");
  await app.waitFor("task-before-log-state");
  expect(app.shows("user-bubble")).toBe(false);
});

test("a task and the open conversation copy an address that opens in the browser", async () => {
  const app = await start();
  await app.rightClick("修复登录 >> nth=0");
  await app.chooseMenuItem("复制链接");
  await app.waitUntil(() => app.clipboard() === "https://cairn.test/app?thread=t1");
  await app.waitFor("已复制链接");
  await app.rightClick("project-row-p1");
  await app.chooseMenuItem("复制链接");
  await app.waitUntil(() => app.clipboard() === "https://cairn.test/app/project/p1");
});

test("archiving a task says so, leaves its page, and can be undone", async () => {
  const app = await start();
  await app.keyboard.press("mod+alt+down");
  await titleOf(app, "修复登录");
  await app.rightClick("修复登录 >> nth=0");
  await app.chooseMenuItem("归档任务");
  await app.waitFor("已归档「修复登录」");
  await app.waitUntil(() => !app.shows("task-thread-tab-t1"));
  await app.press("task-archive-undo");
  await app.waitFor("已恢复「修复登录」");
  expect(app.requests().filter((r) => r.url.includes("archive")).map((r) => r.url.split("/").pop())).toEqual(["archive", "unarchive"]);
});

test("the account button opens Cairn's own menu with settings, help and news", async () => {
  const app = await start();
  await app.press("open-settings-btn");
  await app.waitFor("account-menu-changelog");
  const menu = ["设置…", "使用手册", "发送反馈…", "加入社区", "更新日志"];
  expect(app.texts().filter((text) => menu.includes(text))).toEqual(menu);
  await app.press("account-menu-settings");
  await app.waitUntil(() => !app.shows("account-menu-changelog"));
});
