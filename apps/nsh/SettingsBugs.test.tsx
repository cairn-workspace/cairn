import { expect, test } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const BASE_BOOTSTRAP = {
  teamId: "team-demo",
  githubLogin: "octocat",
  user: {
    id: "u1",
    name: "Ada Lovelace",
    displayName: "Ada Lovelace",
  },
  projects: [
    { id: "p1", name: "网店", icon: "globe", color: null, githubRepo: "acme/shop", repoKind: "github", baseBranch: "main" },
    { id: "p3", name: "读书笔记", icon: "folder", color: null },
  ],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  todos: [],
  machines: [{ id: "m1", name: "MacBook Pro", kind: "local", online: true }],
};

async function openSettingsApp(extraNetwork: Record<string, unknown> = {}) {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: BASE_BOOTSTRAP },
      "GET *api/teams/team-demo/projects*": { status: 200, body: BASE_BOOTSTRAP.projects },
      "GET *messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/usage*": { status: 200, body: { days: [], totals: { input: 0, output: 0, costUsd: 0 } } },
      "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: { connectors: [] } },
      "GET *data/composio/toolkits.json": { status: 200, body: { toolkits: [] } },
      ...extraNetwork,
    },
  });
  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  return app;
}

test("settings sidebar omits the redundant account profile button while general keeps account info", async () => {
  const app = await openSettingsApp();
  await app.waitFor("settings-global-search");
  expect(app.shows("settings-account-detail")).toBe(false);
  await app.press("settings-nav-general");
  await app.waitFor("account-name");
  expect(app.shows("GitHub · octocat")).toBe(true);
});

test("projects settings exposes a plus button that opens the create project sheet", async () => {
  let projects: Record<string, unknown>[] = [...BASE_BOOTSTRAP.projects];
  const createdNames: string[] = [];
  const app = await openSettingsApp({
    "GET *api/bootstrap": () => ({ status: 200, body: { ...BASE_BOOTSTRAP, projects } }),
    "GET *api/teams/team-demo/projects*": () => ({ status: 200, body: projects }),
    "POST *api/teams/team-demo/projects": (req: { body: unknown }) => {
      const body = JSON.parse(String(req.body)) as { name: string };
      createdNames.push(body.name);
      const next = { id: "p2", name: body.name, icon: "folder", color: null };
      projects = [...projects, next];
      return { status: 201, body: next };
    },
  });
  await app.press("settings-nav-projects");
  await app.waitFor("settings-project-row-p1");
  await app.waitFor("settings-project-row-p3");
  expect(app.shows("读书笔记")).toBe(true);
  expect(app.texts().join(" ")).not.toContain("未关联代码仓库");
  await app.waitFor("projects-new");
  await app.press("projects-new");
  await app.waitFor("create-project-sheet");
  await app.type("project-name", "新项目");
  await app.keyboard.press("enter");
  await app.waitUntil(() => createdNames.length === 1);
  expect(createdNames).toEqual(["新项目"]);
  await app.waitFor("settings-project-row-p2");
});

test("settings global search matches devices keywords and keeps apps searchable", async () => {
  const app = await openSettingsApp();
  await app.waitFor("settings-global-search");
  const deviceQueries = [
    "browser",
    "browser mcp",
    "Browser MCP",
    "cua",
    "cua-driver",
    "权限",
    "设备",
    "手机",
    "模拟器",
    "iphone",
    "android",
  ];
  for (const query of deviceQueries) {
    await app.type("settings-global-search", query);
    expect(app.shows("settings-nav-machines")).toBe(true);
    await app.press("settings-global-search-clear");
  }
  for (const query of ["apps", "mcp"]) {
    await app.type("settings-global-search", query);
    expect(app.shows("settings-nav-apps")).toBe(true);
    await app.press("settings-global-search-clear");
  }
});

test("returning to apps settings within TTL reuses cache without refetching", async () => {
  let appsFetches = 0;
  const app = await openSettingsApp({
    "GET *api/teams/team-demo/mcp-connectors": () => {
      appsFetches += 1;
      return {
        status: 200,
        body: { connectors: [{ id: "conn-1", name: "GitHub", status: "connected" }] },
      };
    },
  });
  await app.press("settings-nav-apps");
  await app.waitUntil(() => appsFetches === 1);
  await app.waitFor("settings-apps-section");
  await app.press("settings-nav-general");
  await app.waitFor("check-update-btn");
  await app.press("settings-nav-apps");
  await app.waitFor("settings-apps-section");
  await app.wait(100);
  expect(appsFetches).toBe(1);
});

test("opening settings defaults to the General section without needing a click", async () => {
  const app = await openSettingsApp();
  await app.waitFor("check-update-btn");
  await app.waitFor("account-name");
  expect(app.shows("GitHub · octocat")).toBe(true);
});

async function maybeShoot(app: Awaited<ReturnType<typeof openSettingsApp>>, name: string) {
  try {
    const picture = await app.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
  }
}

test("remote settings hides the relay deploy guide behind the + menu sheet", async () => {
  const app = await openSettingsApp({
    "GET *api/remote/routes": { status: 200, body: { routes: [{ label: "局域网", url: "http://192.0.2.10:8787" }] } },
    "GET *api/remote/devices": { status: 200, body: [] },
  });
  await app.press("settings-nav-remote");
  await app.waitFor("pairing-new");
  expect(app.shows("copy-relay-deploy-cmd")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("E2EE 中继（Cloudflare Workers）");
  await maybeShoot(app, "01-remote-settings-clean");
  await app.press("pairing-new");
  await app.chooseMenuItem("自部署中继…");
  await app.waitFor("relay-guide-sheet");
  await app.waitFor("copy-relay-deploy-cmd");
  await app.waitFor("open-relay-docs-btn");
  const visible = app.texts().join(" ");
  expect(visible).toContain("E2EE 中继（Cloudflare Workers）");
  expect(visible).toContain("cd infra/workers/relay-worker && npx wrangler deploy");
  expect(visible).toContain("部署到自己的 Cloudflare 免费账号，端到端加密零明文");
  await maybeShoot(app, "02-relay-guide-sheet");
});
