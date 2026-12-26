import { expect, test } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR;

async function startSidebarApp() {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [
            { id: "p1", name: "orbit", icon: "rocket", color: "teal", group: null },
            { id: "p2", name: "atlas", icon: "compass", color: "blue", group: "工作" },
          ],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/conversations/*/messages*": { status: 200, body: { messages: [] } },
      "PATCH *api/projects/*": { status: 200, body: { ok: true } },
    },
  });
  await app.waitFor("project-open-p1");
  return app;
}

test("project can be renamed in place via context menu and cancelled with Escape", async () => {
  const app = await startSidebarApp();
  await app.rightClick("project-row-p1");
  await app.chooseMenuItem("重命名");
  await app.waitFor("project-rename-input-p1");
  await app.type("project-rename-input-p1", "nebula");
  await app.keyboard.press("enter");
  await app.waitFor("text:nebula");
  if (SHOT_DIR) await app.screenshot(`${SHOT_DIR}/01-sidebar-project-renamed.png`);
  expect(
    app.requests().some((r) => r.method === "PATCH" && r.url.includes("/api/projects/p1")),
  ).toBe(true);

  const patchCountBeforeEsc = app.requests().filter((r) => r.method === "PATCH").length;
  await app.rightClick("project-row-p1");
  await app.chooseMenuItem("重命名");
  await app.waitFor("project-rename-input-p1");
  await app.type("project-rename-input-p1", "discarded");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("project-rename-input-p1"));
  expect(app.texts()).toContain("nebula");
  expect(app.requests().filter((r) => r.method === "PATCH").length).toBe(patchCountBeforeEsc);
});

test("project can move to a new group typed in place, and groups can be renamed or dissolved without losing projects", async () => {
  const app = await startSidebarApp();
  await app.rightClick("project-row-p1");
  await app.chooseMenuItem("移到分组 > 新建分组…");
  await app.waitFor("group-rename-input-新分组");
  await app.type("group-rename-input-新分组", "核心");
  await app.keyboard.press("enter");
  await app.waitFor("project-group-核心");
  if (SHOT_DIR) await app.screenshot(`${SHOT_DIR}/02-sidebar-groups.png`);

  await app.rightClick("project-group-核心");
  await app.chooseMenuItem("重命名");
  await app.waitFor("group-rename-input-核心");
  await app.type("group-rename-input-核心", "交付");
  await app.keyboard.press("enter");
  await app.waitFor("project-group-交付");

  await app.rightClick("project-group-交付");
  await app.chooseMenuItem("解散分组");
  await app.waitUntil(() => !app.shows("project-group-交付"));
  expect(app.shows("project-row-p1")).toBe(true);
});

test("hovering the project heading reveals the new project button and opens the create sheet", async () => {
  const app = await startSidebarApp();
  await app.hover("project-group-项目");
  await app.press("new-project-btn");
  await app.waitFor("create-project-sheet");
});
