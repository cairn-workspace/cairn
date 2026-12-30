import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

function projectBootstrap(baseBranch: string | null = "main") {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen" },
    projects: [
      {
        id: "p1",
        name: "Cairn",
        icon: "code",
        group: "Projects",
        repoKind: "github",
        githubRepo: "cairn-workspace/cairn",
        baseBranch,
      },
    ],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [],
    machines: [],
  };
}

function sent(app: Awaited<ReturnType<typeof open>>, method: string, path: string) {
  return app
    .requests()
    .filter((r) => r.method === method && r.url.includes(path))
    .map((r) => (r.body ? JSON.parse(r.body) : null));
}

async function openProjectSettings(
  bootstrap: ReturnType<typeof projectBootstrap>,
  extraNetwork: Record<string, { status: number; body: unknown }> = {},
) {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/projects/p1/branches": {
        status: 200,
        body: {
          defaultBranch: "main",
          branches: [
            { name: "main", isDefault: true },
            { name: "develop", isDefault: false },
            { name: "release/v2", isDefault: false },
          ],
        },
      },
      ...extraNetwork,
    },
  });
  await app.waitFor("Cairn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-projects");
  await app.press("settings-nav-projects");
  await app.waitFor("settings-project-row-p1");
  await app.press("settings-project-row-p1");
  await app.waitFor("project-base-branch-trigger-p1");
  return app;
}

test("loads, filters, and saves a project baseBranch in project settings", async () => {
  const app = await openProjectSettings(projectBootstrap("main"), {
    "PATCH *api/projects/p1": {
      status: 200,
      body: { id: "p1", baseBranch: "release/v2" },
    },
  });

  await app.press("project-base-branch-trigger-p1");
  await app.waitFor("project-base-branch-search");
  await app.waitFor("project-base-branch-option-develop");
  await app.waitFor("project-base-branch-option-release/v2");

  await app.type("project-base-branch-search", "release");
  await app.waitUntil(() => !app.shows("project-base-branch-option-develop"));
  expect(app.shows("project-base-branch-option-release/v2")).toBe(true);

  await app.press("project-base-branch-option-release/v2");
  await app.waitUntil(() => sent(app, "PATCH", "/api/projects/p1").length === 1);
  expect(sent(app, "PATCH", "/api/projects/p1")[0]).toEqual({ baseBranch: "release/v2" });
  await app.waitFor("release/v2");
});

test("resets baseBranch to null when selecting the default branch option", async () => {
  const app = await openProjectSettings(projectBootstrap("release/v2"), {
    "PATCH *api/projects/p1": {
      status: 200,
      body: { id: "p1", baseBranch: null },
    },
  });

  await app.press("project-base-branch-trigger-p1");
  await app.waitFor("project-base-branch-option-default");
  await app.press("project-base-branch-option-default");

  await app.waitUntil(() => sent(app, "PATCH", "/api/projects/p1").length === 1);
  expect(sent(app, "PATCH", "/api/projects/p1")[0]).toEqual({ baseBranch: null });
  await app.waitFor("main（默认）");
});

test("shows an inline error when loading branches fails", async () => {
  const app = await openProjectSettings(projectBootstrap("main"), {
    "GET *api/projects/p1/branches": {
      status: 500,
      body: { error: "GitHub token expired" },
    },
  });

  await app.waitFor("project-base-branch-error");
  await app.waitFor("GitHub token expired");
  await app.waitFor("project-base-branch-retry");
  await app.press("project-base-branch-retry");
  await app.waitUntil(() => sent(app, "GET", "/api/projects/p1/branches").length >= 2);
});

test("keeps the current baseBranch unchanged and reports an error when saving fails", async () => {
  const app = await openProjectSettings(projectBootstrap("develop"), {
    "PATCH *api/projects/p1": {
      status: 500,
      body: { error: "Database busy" },
    },
  });

  await app.press("project-base-branch-trigger-p1");
  await app.waitFor("project-base-branch-option-release/v2");
  await app.press("project-base-branch-option-release/v2");

  await app.waitUntil(() => sent(app, "PATCH", "/api/projects/p1").length === 1);
  await app.waitFor("toast-banner");
  expect(app.texts().some((line) => line.includes("Database busy"))).toBe(true);
  expect(app.count("project-base-branch-error")).toBe(0);
  await app.waitFor("develop");
});
