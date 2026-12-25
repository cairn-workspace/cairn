import { expect, test } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const REPOS = [
  { repoKind: "github", githubRepo: "example/web", baseBranch: "main" },
  { repoKind: "github", githubRepo: "example/api", baseBranch: null },
];
const memory = (n: number) => ({ id: `mem${n}`, title: `约定 ${n}`, content: `内容 ${n}`, projectId: "p1", updatedAt: 1700000000000 - n });
const TREES = [
  { id: "w1", machineId: "m1", projectId: "p1", branch: "cairn/task-done", todoId: "t1", lastUsedAt: 1700000000000, sizeBytes: 3 * 1024 ** 3 },
  { id: "w2", machineId: "m1", projectId: "p1", branch: "cairn/task-busy", running: true },
  { id: "w3", machineId: "m1", projectId: "p1", branch: "cairn/task-draft", onlyHere: true },
  { id: "w4", machineId: "m2", projectId: "p1", branch: "cairn/task-away" },
];

const start = async (server: { repositories?: unknown; gitSettings?: unknown; refuse?: boolean; shipInstruction?: string } = {}) => {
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
          projects: [{ id: "p1", name: "shop", repoKind: "github", githubRepo: "example/web", baseBranch: "main", repositories: server.repositories, shipInstruction: server.shipInstruction }],
          gitSettings: server.gitSettings,
          todos: [{ id: "t1", title: "修复登录", projectId: "p1", phase: "building", section: "working", lastRunAt: Date.now() - 180_000, execution: { runtime: "codex", modelId: "gpt-6", machineId: "m2" } }],
          prs: [],
          machines: [
            { id: "m1", name: "Studio", kind: "local", online: true },
            { id: "m2", name: "Mini", kind: "local", online: false },
          ],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
          skills: [],
        },
      },
      "GET *api/conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *memories*": { status: 200, body: { memories: [1, 2, 3, 4, 5].map(memory) } },
      "GET *api/projects/p1/branches": { status: 200, body: { defaultBranch: "main", branches: ["main"] } },
      "PATCH *api/projects/p1": server.refuse ? { status: 409, body: { error: "仓库打不开" } } : { status: 200, body: {} },
      "PATCH *git-settings": server.refuse ? { status: 500, body: {} } : { status: 200, body: { branchPrefix: "alex", autoFixNewPrs: false } },
      "GET *api/teams/team-demo/worktrees": { status: 200, body: { worktrees: TREES } },
      "DELETE *worktrees*": server.refuse ? { status: 409, body: { error: "任务刚刚开始用它" } } : { status: 200, body: {} },
    },
  });
  await app.waitFor("new-project-btn");
  return app;
};
type App = Awaited<ReturnType<typeof start>>;
const GIT = { branchPrefix: "cairn", autoFixNewPrs: true };

const sent = (app: App, method: string) =>
  app.requests().filter((r) => r.method === method).map((r) => ({ path: new URL(r.url).pathname, body: r.body ? JSON.parse(String(r.body)) : null }));

async function settings(app: App, page: string) {
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  if (!app.shows(`settings-nav-${page}`)) await app.press("settings-nav-advanced-toggle");
  await app.press(`settings-nav-${page}`);
}

async function projectPage(app: App) {
  await settings(app, "projects");
  await app.press("settings-project-row-p1");
  await app.waitFor("project-settings-detail-p1");
}

test("a server that keeps one repository per project gets no list and no add button", async () => {
  const app = await start();
  await projectPage(app);
  expect(app.shows("project-repositories")).toBe(false);
  expect(app.shows("project-repo-add")).toBe(false);
  expect(app.shows("git-edit-repo-p1")).toBe(true);
  expect(app.shows("仓库来源")).toBe(false);
});

test("a project's repositories can be added, made the default and removed", async () => {
  const app = await start({ repositories: REPOS });
  await projectPage(app);
  expect(app.shows("git-edit-repo-p1")).toBe(false);

  await app.press("project-repo-add");
  await app.waitFor("add-repo-target");
  await app.type("add-repo-target", "example/api");
  expect(app.shows("已经在这个项目里")).toBe(true);
  expect(app.enabled("add-repo-sheet-confirm")).toBe(false);
  await app.clear("add-repo-target");
  await app.type("add-repo-target", "https://github.com/example/docs.git");
  await app.press("add-repo-sheet-confirm");
  await app.waitUntil(() => sent(app, "PATCH").length === 1);
  expect(sent(app, "PATCH")[0]!.body).toEqual({ repositories: [...REPOS, { repoKind: "github", githubRepo: "example/docs", baseBranch: null }] });
  await app.waitUntil(() => !app.shows("add-repo-sheet"));

  await app.press("project-repo-menu-example/api");
  await app.chooseMenuItem("设为默认");
  await app.waitUntil(() => sent(app, "PATCH").length === 2);
  expect(sent(app, "PATCH")[1]!.body.repositories[0].githubRepo).toBe("example/api");

  app.onDialog(() => "移除");
  await app.press("project-repo-menu-example/web");
  await app.chooseMenuItem("从项目移除…");
  await app.waitUntil(() => sent(app, "PATCH").length === 3);
  expect(sent(app, "PATCH")[2]!.body.repositories.map((r: { githubRepo: string }) => r.githubRepo)).not.toContain("example/web");
});

test("a repository the server refuses stays in the sheet and says why", async () => {
  const app = await start({ repositories: REPOS, refuse: true });
  await projectPage(app);
  await app.press("project-repo-add");
  await app.waitFor("add-repo-target");
  await app.type("add-repo-target", "example/private");
  await app.press("add-repo-sheet-confirm");
  await app.waitFor("项目没有保存：仓库打不开");
  expect(app.shows("add-repo-sheet")).toBe(true);
  expect(app.shows("project-repo-example/private")).toBe(false);
});

test("a project puts goal and instructions above git settings and memories below, three at first", async () => {
  const app = await start();
  await projectPage(app);
  await app.waitFor("memory-row-mem1");
  const order = app.texts();
  expect(order.indexOf("目标")).toBeLessThan(order.indexOf("代码仓库"));
  expect(order.indexOf("项目说明")).toBeLessThan(order.indexOf("代码仓库"));
  expect(order.indexOf("代码仓库")).toBeLessThan(order.indexOf("项目记忆"));
  expect(app.shows("memory-row-mem4")).toBe(false);
  await app.press("project-memories-all");
  expect(app.shows("memory-row-mem5")).toBe(true);
});

test("a memory opens in a sheet, saves with ⌘↩ and can be put away unchanged", async () => {
  const app = await start();
  await projectPage(app);
  await app.waitFor("memory-row-mem1");
  await app.press("memory-row-mem1");
  await app.waitFor("memory-editor");
  expect(app.value("memory-editor")).toBe("内容 1");
  await app.press("memory-sheet-cancel");
  await app.waitUntil(() => !app.shows("memory-sheet"));
  await app.press("memory-row-mem2");
  await app.waitFor("memory-editor");
  expect(app.value("memory-editor")).toBe("内容 2");
  await app.type("memory-editor", "改过的内容");
  await app.keyboard.press("mod+enter");
  await app.waitUntil(() => app.requests().some((r) => r.url.includes("mem2") && JSON.stringify(r).includes("改过的内容")));
});

test("deleting a memory asks first, and nothing looks busy until the answer", async () => {
  const app = await start();
  await projectPage(app);
  await app.waitFor("memory-row-mem1");
  await app.press("memory-row-mem1");
  await app.waitFor("memory-editor");
  let answer = "取消";
  let blocked: boolean | undefined;
  app.onDialog(() => {
    blocked = !app.enabled("memory-delete");
    return answer;
  });
  await app.press("memory-delete");
  await app.waitUntil(() => blocked !== undefined);
  expect(blocked).toBe(false);
  expect(app.shows("memory-editor")).toBe(true);
  expect(sent(app, "DELETE")).toEqual([]);
  answer = "删除";
  await app.press("memory-delete");
  await app.waitUntil(() => sent(app, "DELETE").length === 1);
  expect(JSON.stringify(sent(app, "DELETE")[0])).toContain("mem1");
});

test("a server without Git settings gets no switch, prefix or worktree list", async () => {
  const app = await start();
  await settings(app, "git");
  await app.waitFor("git-autofix-summary");
  for (const id of ["git-autofix-toggle", "git-branch-prefix", "git-worktrees-open"]) expect(app.shows(id)).toBe(false);
  expect(sent(app, "GET").some((r) => r.path.endsWith("/worktrees"))).toBe(false);
});

test("the branch prefix is checked before it is sent, and auto-fix can be turned off", async () => {
  const app = await start({ gitSettings: GIT });
  await settings(app, "git");
  await app.waitFor("git-branch-prefix");
  await app.clear("git-branch-prefix");
  await app.type("git-branch-prefix", "my branch");
  await app.submit("git-branch-prefix");
  expect(app.shows("只能用英文字母、数字和 . _ - /")).toBe(true);
  expect(sent(app, "PATCH").length).toBe(0);
  await app.clear("git-branch-prefix");
  await app.type("git-branch-prefix", "alex");
  await app.submit("git-branch-prefix");
  await app.waitUntil(() => sent(app, "PATCH").length === 1);
  expect(sent(app, "PATCH")[0]!.body).toEqual({ branchPrefix: "alex" });
  await app.nativeEvent("git-autofix-toggle", "change", { checked: false });
  await app.waitUntil(() => sent(app, "PATCH").length === 2);
  expect(sent(app, "PATCH")[1]!.body).toEqual({ autoFixNewPrs: false });
});

test("worktrees in use or on an offline computer stay, and the bulk removal leaves unpushed work alone", async () => {
  const app = await start({ gitSettings: GIT });
  await settings(app, "git");
  await app.waitFor("git-worktrees-open");
  expect(app.shows("git-refresh") || app.shows("git-search")).toBe(false);
  await app.press("git-worktrees-open");
  await app.waitFor("git-refresh");
  await app.waitFor("worktree-w1");
  expect(app.shows("移除 1 个用完的…")).toBe(true);
  expect(app.texts().join(" ")).toContain("3\u00a0GB");

  await app.press("worktree-menu-w2");
  expect(app.menu()?.find((m) => m.label === "移除（任务正在用）")?.disabled).toBe(true);
  await app.closeMenu();
  await app.press("worktree-menu-w4");
  expect(app.menu()?.find((m) => m.label === "移除（电脑离线）")?.disabled).toBe(true);
  await app.closeMenu();

  let asked = "";
  app.onDialog((d) => {
    asked = JSON.stringify(d);
    return "取消";
  });
  await app.press("worktree-menu-w3");
  await app.chooseMenuItem("移除…");
  await app.waitUntil(() => asked.includes("无法恢复"));
  expect(sent(app, "DELETE").length).toBe(0);

  app.onDialog(() => "移除");
  await app.press("git-worktrees-clean");
  await app.waitUntil(() => !app.shows("worktree-w1"));
  expect(sent(app, "DELETE").map((r) => r.path)).toEqual(["/api/teams/team-demo/worktrees/m1/w1"]);
  expect(app.shows("worktree-w3")).toBe(true);
});

test("a worktree the server refuses to remove stays in the list", async () => {
  const app = await start({ gitSettings: GIT, refuse: true });
  await settings(app, "git");
  await app.waitFor("git-worktrees-open");
  await app.press("git-worktrees-open");
  await app.waitFor("worktree-w1");
  app.onDialog(() => "移除");
  await app.press("git-worktrees-clean");
  await app.waitFor("没有移除：任务刚刚开始用它");
  expect(app.shows("worktree-w1")).toBe(true);
});

test("a task without a log says how long it has been going and on which computer", async () => {
  const app = await start();
  await app.keyboard.press("mod+alt+down");
  await app.waitFor("task-before-log-state");
  expect(app.shows("3 分钟前开工，还没有传来第一条记录")).toBe(true);
  expect(app.shows("Mini（离线）")).toBe(true);
});

test("a project without a merge note has no row for it: the project notes cover that", async () => {
  const app = await start();
  await projectPage(app);
  expect(app.shows("git-edit-ship-p1")).toBe(false);
});

test("an existing merge note can still be changed, over several lines", async () => {
  const app = await start({ shipInstruction: "squash 合并" });
  await projectPage(app);
  await app.press("git-edit-ship-p1");
  await app.waitFor("git-ship-input-p1");
  await app.type("git-ship-input-p1", "等 CI 全绿\n用 squash 合并");
  await app.press("git-ship-save-p1");
  await app.waitUntil(() => sent(app, "PATCH").length === 1);
  expect(sent(app, "PATCH")[0]!.body).toEqual({ shipInstruction: "squash 合并等 CI 全绿\n用 squash 合并" });
});

test("a folder is named by its last part, with the path below", async () => {
  const app = await start({ repositories: [{ repoKind: "local", localPath: "/Users/alex/Code/docs", localMachineId: "m1", baseBranch: "next" }] });
  await projectPage(app);
  expect(app.shows("docs")).toBe(true);
  expect(app.shows("/Users/alex/Code/docs · Studio · next")).toBe(true);
});

test("the Git page counts the other repositories and finds them", async () => {
  const app = await start({ repositories: REPOS, gitSettings: GIT });
  await settings(app, "git");
  await app.waitFor("git-worktrees-open");
  expect(app.shows(`${REPOS[0]!.githubRepo} 等 ${REPOS.length} 个仓库`)).toBe(true);
});
