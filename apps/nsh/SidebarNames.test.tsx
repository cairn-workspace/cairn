import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const start = async (projects: Record<string, unknown>[], patch: (id: string, body: unknown) => number = () => 200) => {
  const patches: unknown[] = [];
  const app = await open("./App.tsx", {
    platform: "macos", width: 1280, height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo", user: { id: "u1", name: "Alex Chen", locale: "zh" }, todos: [], machines: [], projects,
          chiefThreads: [{ id: "chief-1", title: "Coordinator" }], coordinatorChief: { threadId: "chief-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "PATCH *api/projects/*": (req) => {
        const id = req.url.split("/").at(-1)!;
        const body = JSON.parse(String(req.body));
        patches.push([id, body]);
        return { status: patch(id, body), body: {} };
      },
    },
  });
  await app.waitFor("project-open-p1");
  return { app, patches };
};
const SHOP = { id: "p1", name: "小店", group: null };
const NOTES = { id: "p2", name: "读书笔记", group: "生活" };
const TRIPS = { id: "p3", name: "旅行", group: "生活" };

test("a project is renamed where it stands: Return saves, Esc keeps the old name, an empty name changes nothing", async () => {
  const { app, patches } = await start([SHOP, NOTES]);
  const rename = async () => {
    await app.rightClick("project-row-p1");
    await app.chooseMenuItem("重命名");
    await app.waitFor("project-name-p1");
  };
  await rename();
  await app.type("project-name-p1", "网店");
  await app.keyboard.press("escape");
  expect([app.texts().includes("小店"), app.shows("project-name-p1"), patches.length]).toEqual([true, false, 0]);
  await rename();
  await app.type("project-name-p1", " ");
  await app.keyboard.press("enter");
  expect([app.texts().includes("小店"), patches.length]).toEqual([true, 0]);
  await app.press("project-open-p1");
  await app.press("project-open-p1");
  await app.waitFor("project-name-p1");
  await app.type("project-name-p1", "网店");
  await app.keyboard.press("enter");
  await app.waitFor("text:网店");
  expect(patches).toEqual([["p1", { name: "网店" }]]);
});

test("a project moves to a group from its menu, and a new group is asked its name", async () => {
  const { app, patches } = await start([SHOP, NOTES]);
  await app.rightClick("project-row-p1");
  await app.chooseMenuItem("移到分组 > 生活");
  await app.wait(50);
  expect(patches).toEqual([["p1", { group: "生活" }]]);
  await app.rightClick("project-row-p1");
  await app.chooseMenuItem("移到分组 > 新建分组…");
  await app.waitFor("new-group-input");
  await app.type("new-group-input", "工作");
  await app.keyboard.press("enter");
  await app.waitFor("project-group-工作");
  expect(patches[1]).toEqual(["p1", { group: "工作" }]);
  expect(app.shows("project-group-项目")).toBe(true);
  expect(app.shows("sidebar-empty-projects")).toBe(false);
});

test("a group is renamed with everything in it, or dissolved while its projects stay", async () => {
  const { app, patches } = await start([SHOP, NOTES, TRIPS]);
  await app.rightClick("project-group-生活");
  await app.chooseMenuItem("重命名分组");
  await app.waitFor("group-name-生活");
  await app.type("group-name-生活", "业余");
  await app.keyboard.press("enter");
  await app.waitFor("project-group-业余");
  expect(app.shows("project-group-生活")).toBe(false);
  expect(patches).toEqual([["p2", { group: "业余" }], ["p3", { group: "业余" }]]);
  await app.rightClick("project-group-业余");
  await app.chooseMenuItem("解散分组");
  await app.wait(50);
  expect(app.shows("project-group-业余")).toBe(false);
  expect(app.shows("project-open-p2") && app.shows("project-open-p3")).toBe(true);
  expect(patches.slice(2)).toEqual([["p2", { group: null }], ["p3", { group: null }]]);
  await app.rightClick("project-group-项目");
  expect(app.menu()).toBe(null);
});

test("a name the server refuses goes back to the old one and says so", async () => {
  const { app } = await start([SHOP], () => 500);
  await app.rightClick("project-row-p1");
  await app.chooseMenuItem("重命名");
  await app.waitFor("project-name-p1");
  await app.type("project-name-p1", "网店");
  await app.keyboard.press("enter");
  await app.waitFor("text:项目名称没有保存，请重试");
  await app.waitFor("text:小店");
});

test("the plus that makes a project shows only while the pointer is on its heading", async () => {
  const { app } = await start([SHOP]);
  const shown = () => app.viewStyle("new-project-shown")?.opacity;
  await app.hover("project-open-p1");
  await app.wait(200);
  expect(shown()).toBe(0);
  await app.hover("project-group-项目");
  await app.wait(200);
  expect(shown()).toBe(1);
});

test("the first and last row of a menu follow its round corners, the rows between keep theirs", async () => {
  const { app } = await start([SHOP]);
  await app.press("open-settings-btn");
  await app.waitFor("account-menu-settings");
  const corners = (id: string) => {
    const style = app.viewStyle(`account-menu-${id}`)!;
    const [top, , , bottom] = style.cornerRadii ?? [];
    return [top, bottom];
  };
  const [plain] = corners("manual");
  expect([corners("settings"), corners("changelog")]).toEqual([[14, plain], [plain, 14]]);
});
