import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const SHOP = { id: "p1", name: "网店", icon: "globe", color: null, githubRepo: "acme/shop", repoKind: "github", baseBranch: "main" };
const OLD = { id: "p9", name: "旧官网", icon: "globe", archivedAt: 1_760_000_000_000 };

async function projectPage(fail = false) {
  let projects: Record<string, unknown>[] = [SHOP];
  let archived: Record<string, unknown>[] = [OLD];
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects,
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [],
        },
      }),
      "GET *api/teams/team-demo/projects*": () => ({ status: 200, body: [...projects, ...archived] }),
      "GET *messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *branches*": { status: 200, body: { defaultBranch: "main", branches: [] } },
      "PATCH *api/projects/p1": (req) => {
        if (fail) return { status: 500, body: { error: "这个名称已经被团队里的另一个项目使用，请换一个名称后再保存一次。如果这个项目已经归档，请先恢复它，再改名" } };
        projects = projects.map((p) => ({ ...p, ...JSON.parse(String(req.body)) }));
        return { status: 200, body: projects[0] };
      },
      "POST *api/projects/p1/archive": () => {
        archived = [...archived, { ...projects[0], archivedAt: 1 }];
        projects = [];
        return { status: 200, body: {} };
      },
      "POST *api/projects/*/unarchive": (req) => {
        const id = req.url.split("/").at(-2);
        projects = [...projects, ...archived.filter((p) => p.id === id).map((p) => ({ ...p, archivedAt: null }))];
        archived = archived.filter((p) => p.id !== id);
        return { status: 200, body: {} };
      },
    },
  });
  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-projects");
  await app.waitFor("settings-project-row-p1");
  return app;
}

const patches = (app: Awaited<ReturnType<typeof open>>) =>
  app
    .requests()
    .filter((r) => r.method === "PATCH")
    .map((r) => JSON.parse(String(r.body)));

test("the project page changes the name, icon, goal and instructions", async () => {
  const app = await projectPage();
  await app.press("settings-project-row-p1");
  await app.clear("project-rename");
  await app.type("project-rename", "新网店");
  await app.keyboard.press("enter");
  await app.waitUntil(() => patches(app).length === 1);
  await app.press("project-icon-btn");
  await app.press("project-icon-rocket >> nth=0");
  await app.waitUntil(() => patches(app).length === 2);
  await app.press("project-color-teal");
  await app.waitUntil(() => patches(app).length === 3);
  await app.keyboard.press("escape");
  await app.type("project-instructions", "改动后跑测试");
  await app.press("project-instructions-save");
  await app.waitUntil(() => patches(app).length === 4 && !app.shows("project-instructions-save"));
  await app.type("project-description", "先不写");
  await app.press("project-description-cancel");
  expect(app.shows("project-description-save")).toBe(false);
  expect(patches(app)).toEqual([{ name: "新网店" }, { icon: "rocket" }, { color: "teal" }, { instructions: "改动后跑测试" }]);
});

test("a name that was not saved goes back, and the whole reason is on screen", async () => {
  const app = await projectPage(true);
  await app.press("settings-project-row-p1");
  await app.clear("project-rename");
  await app.type("project-rename", "官网");
  await app.keyboard.press("enter");
  await app.waitFor("toast-banner >> nth=0");
  expect(app.texts().join(" ")).toContain("请先恢复它，再改名");
  expect(app.layout("toast-banner >> nth=0")!.height).toBeGreaterThan(30);
  await app.wait(3500);
  expect(app.shows("toast-banner >> nth=0")).toBe(true);
});

test("a project is archived, found again and restored", async () => {
  const app = await projectPage();
  await app.waitFor("project-restore-p9");
  await app.press("settings-project-row-p1");
  await app.press("project-archive");
  await app.waitFor("project-restore-p1");
  await app.waitUntil(() => !app.shows("project-row-p1"));
  await app.press("project-restore-p1");
  await app.waitFor("settings-project-row-p1");
  await app.waitUntil(() => app.shows("project-row-p1") && !app.shows("project-restore-p1"));
  expect(app.shows("project-restore-p9")).toBe(true);
});

test("the sidebar menu archives the open project, and the message undoes it", async () => {
  const app = await projectPage();
  await app.keyboard.press("escape");
  await app.press("project-open-p1");
  await app.rightClick("project-row-p1");
  await app.chooseMenuItem("归档项目");
  await app.waitUntil(() => !app.shows("project-row-p1"));
  await app.waitFor("project-restore-p1");
  expect(app.texts().filter((text) => text === "网店").length).toBe(1);
  await app.press("project-archive-undo >> nth=0");
  await app.waitFor("project-row-p1");
});
