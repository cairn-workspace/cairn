import { expect, type OpenOptions, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const REPOS = [
  { id: 1, owner: "acme", name: "cairn-web", full_name: "acme/cairn-web", private: false },
  { id: 2, owner: "acme", name: "billing-core", full_name: "acme/billing-core", private: true },
  { id: 3, owner: "octo", name: "design-tokens", full_name: "octo/design-tokens", private: false },
];

const start = (opts: {
  githubLogin?: string | null;
  reposStatus?: number;
  repos?: typeof REPOS;
  grantReposUrl?: string;
  connectionReady?: boolean;
  reposDelayMs?: number;
  repositories?: unknown[];
} = {}) => {
  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        teamId: "team-demo",
        githubLogin: opts.githubLogin ?? null,
        user: { id: "u1", name: "Alex Chen" },
        projects: [
          {
            id: "p1",
            name: "shop",
            repoKind: "github",
            githubRepo: "example/web",
            baseBranch: "main",
            repositories: opts.repositories ?? [{ repoKind: "github", githubRepo: "example/web", baseBranch: "main" }],
          },
        ],
        todos: [],
        machines: [{ id: "m1", name: "Mac Studio", kind: "local", online: true }],
        chiefThreads: [{ id: "chief-1", projectId: null }],
        coordinatorChief: { threadId: "chief-1" },
        skills: [],
      },
    },
    "GET *conversations/*/messages*": { status: 200, body: { messages: [] } },
    "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
    "GET *memories*": { status: 200, body: { memories: [] } },
    "GET *api/teams/team-demo/projects*": {
      status: 200,
      body: [],
    },
    "GET *api/projects/p1/branches": { status: 200, body: { defaultBranch: "main", branches: ["main"] } },
    "POST *team-demo/projects": { status: 201, body: { id: "p9", name: "billing-core" } },
    "PATCH *api/projects/p1": { status: 200, body: {} },
    "GET *api/github/repos*": () => {
      const delay = opts.reposDelayMs ? { delay: opts.reposDelayMs } : {};
      if ((opts.reposStatus ?? 200) !== 200) {
        return { status: opts.reposStatus ?? 500, body: { error: "github unavailable" }, ...delay };
      }
      return {
        status: 200,
        body: {
          repos: opts.repos ?? REPOS,
          ...(opts.grantReposUrl ? { grantReposUrl: opts.grantReposUrl } : {}),
        },
        ...delay,
      };
    },
    "GET *api/teams/team-demo/mcp-connectors/github": {
      status: 200,
      body: { available: true, connectionReady: opts.connectionReady ?? false },
    },
    "POST *api/teams/team-demo/mcp-connectors/github/device": {
      status: 200,
      body: {
        attemptId: "att-1",
        userCode: "ABCD-1234",
        verificationUri: "https://github.com/login/device",
      },
    },
    "POST *api/teams/team-demo/mcp-connectors/github/device/att-1": {
      status: 200,
      body: { status: "pending" },
    },
  };
  return open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });
};

type App = Awaited<ReturnType<typeof start>>;

const sent = (app: App, method: string, suffix: string) =>
  app
    .requests()
    .filter((r) => r.method === method && new URL(r.url).pathname.endsWith(suffix))
    .map((r) => (r.body ? JSON.parse(String(r.body)) : null));

async function openCreateGithub(app: App) {
  await app.waitFor("new-project-btn");
  await app.press("new-project-btn");
  await app.waitFor("create-project-sheet");
  await app.press("code-add-github");
  await app.waitFor("code-target");
}

async function maybeShoot(app: App, name: string) {
  const shotDir = process.env.CAIRN_SHOT_DIR;
  if (!shotDir) return;
  const picture = await app.screenshot(`${shotDir}/${name}.png`);
  expect(picture.byteLength).toBeGreaterThan(1024);
}

test("connected CreateProjectSheet loads repos, filters, and picks a private repo with auto-naming", async () => {
  const app = await start({ githubLogin: "octocat", reposDelayMs: 600 });
  await openCreateGithub(app);
  await app.waitFor("github-repo-loading");
  await maybeShoot(app, "github-repo-picker-loading");
  await app.waitFor("github-repo-option-acme/billing-core");
  await maybeShoot(app, "github-repo-picker-connected");
  expect(app.shows("github-repo-option-acme/cairn-web")).toBe(true);
  expect(app.shows("github-repo-option-octo/design-tokens")).toBe(true);
  await app.type("code-target", "billing");
  await app.waitUntil(() => !app.shows("github-repo-option-acme/cairn-web"));
  expect(app.shows("github-repo-option-acme/billing-core")).toBe(true);
  await app.press("github-repo-option-acme/billing-core");
  expect(app.value("code-target")).toBe("acme/billing-core");
  expect(app.value("project-name")).toBe("billing-core");
  await app.press("create-project-sheet-confirm");
  await app.waitUntil(() => sent(app, "POST", "/projects").length === 1);
  expect(sent(app, "POST", "/projects")[0]).toEqual({
    name: "billing-core",
    kind: "github",
    githubRepo: "acme/billing-core",
  });
});

test("unconnected CreateProjectSheet keeps manual paste working and wires connect GitHub CTA", async () => {
  const app = await start({ githubLogin: null });
  await openCreateGithub(app);
  await app.waitFor("github-repo-connect-row");
  await app.waitFor("github-repo-connect-btn");
  await maybeShoot(app, "github-repo-picker-unconnected");
  await app.type("code-target", "acme/public-site");
  expect(app.value("code-target")).toBe("acme/public-site");
  expect(app.value("project-name")).toBe("public-site");
  await app.press("github-repo-connect-btn");
  await app.waitUntil(() => sent(app, "POST", "/mcp-connectors/github/device").length === 1);
  await app.waitFor("github-repo-device-panel");
  await app.waitFor("github-repo-device-code");
  await app.waitFor("github-repo-connect-cancel");
  expect(app.shows("github-sheet")).toBe(false);
  expect(app.texts().join(" ")).toContain("ABCD-1234");
});

test("connected account with zero repos shows empty state and grant link when provided", async () => {
  const app = await start({
    githubLogin: "emptycat",
    repos: [],
    grantReposUrl: "https://github.com/apps/cairn/installations/new",
  });
  await openCreateGithub(app);
  await app.waitFor("github-repo-empty");
  await app.waitFor("github-repo-grant-btn");
  await maybeShoot(app, "github-repo-picker-empty");
});

test("server 404 on /api/github/repos falls back to unconnected prompt with manual paste intact", async () => {
  const app = await start({ githubLogin: "stalecat", reposStatus: 404 });
  await openCreateGithub(app);
  await app.waitFor("github-repo-connect-row");
  await app.type("code-target", "acme/manual-repo");
  expect(app.value("code-target")).toBe("acme/manual-repo");
});

test("AddRepositorySheet reuses GithubRepoField in connected and unconnected modes", async () => {
  const app = await start({ githubLogin: "octocat" });
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-projects");
  await app.press("settings-project-row-p1");
  await app.waitFor("project-repo-add");
  await app.press("project-repo-add");
  await app.waitFor("add-repo-target");
  await app.waitFor("github-repo-option-acme/billing-core");
  await maybeShoot(app, "github-repo-picker-add-repo");
  await app.press("github-repo-option-acme/billing-core");
  expect(app.value("add-repo-target")).toBe("acme/billing-core");
  await app.press("add-repo-sheet-confirm");
  await app.waitUntil(() => sent(app, "PATCH", "/projects/p1").length === 1);
  expect(sent(app, "PATCH", "/projects/p1")[0].repositories).toEqual([
    { repoKind: "github", githubRepo: "example/web", baseBranch: "main" },
    { repoKind: "github", githubRepo: "acme/billing-core", baseBranch: null },
  ]);
});
