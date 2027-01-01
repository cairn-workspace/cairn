import { expect, test } from "nsh/test";
import { githubUpdatePermissionsUrlOf, requestError } from "../../src/lib/request-error";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertStableAcrossTransition } from "../assert-layout-stability";
import { open } from "../open-app";

const UPDATE_URL =
  "https://github.com/organizations/acme-org/settings/installations/777/permissions/update";

test("requestError extracts missingPermissions and safe GitHub updatePermissionsUrl from 403 payloads", () => {
  const err = requestError(
    403,
    JSON.stringify({
      error: "GitHub App lacks required permissions",
      missingPermissions: ["actions:read", "checks:read"],
      updatePermissionsUrl: UPDATE_URL,
    }),
  );
  expect(err.status).toBe(403);
  expect(err.missingPermissions).toEqual(["actions:read", "checks:read"]);
  expect(githubUpdatePermissionsUrlOf(err)).toBe(UPDATE_URL);

  const unsafe = requestError(
    403,
    JSON.stringify({
      error: "Forbidden",
      updatePermissionsUrl: "https://evil.example/phish",
    }),
  );
  expect(githubUpdatePermissionsUrlOf(unsafe)).toBeNull();
});

test("Settings GitHub row shows one-click Accept new permissions button when installation permissions are missing", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          githubLogin: "octocat",
          projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [],
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *data/composio/toolkits.json": { status: 200, body: { toolkits: [] } },
      "GET *api/teams/*/mcp-connectors": {
        status: 200,
        body: {
          connectors: [
            {
              id: "conn-gh",
              slug: "github",
              label: "GitHub",
              transport: "http",
              status: "connected",
            },
          ],
        },
      },
      "GET *api/teams/*/github/connection": {
        status: 200,
        body: {
          connected: true,
          login: "octocat",
          missingPermissions: ["actions:read", "checks:read", "issue_fields:read", "statuses:read"],
          updatePermissionsUrl: UPDATE_URL,
        },
      },
    },
  });

  await app.waitFor("Cairn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-apps");
  await app.press("settings-nav-apps");
  await app.waitFor("github-update-permissions-btn");
  await app.screenshot("dist/nsh-screenshots/8931-github-missing-permissions.png").catch(() => undefined);
  await app.press("github-update-permissions-btn");
  expect(app.openedUrls()).toContain(UPDATE_URL);
  await app.waitFor("github-permissions-pending");
  await app.waitFor("github-reopen-permissions-btn");
  await app.waitFor("github-cancel-permissions-btn");
  await app.press("github-cancel-permissions-btn");
  await app.waitUntil(() => !app.shows("github-permissions-pending"));
  expect(app.shows("github-update-permissions-btn")).toBe(true);
});

test("Settings GitHub Accept new permissions polls refresh=1 until permissions are granted and clears pending state", async () => {
  let connectionCalls = 0;
  let refreshCalls = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          githubLogin: "octocat",
          projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [],
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *data/composio/toolkits.json": { status: 200, body: { toolkits: [] } },
      "GET *api/teams/*/mcp-connectors": {
        status: 200,
        body: {
          connectors: [
            {
              id: "conn-gh",
              slug: "github",
              label: "GitHub",
              transport: "http",
              status: "connected",
            },
          ],
        },
      },
      "GET *api/teams/*/github/connection*": (req) => {
        connectionCalls += 1;
        if (req.url.includes("refresh=1")) {
          refreshCalls += 1;
          if (refreshCalls >= 2) {
            return { status: 200, body: { connected: true, login: "octocat" } };
          }
        }
        return {
          status: 200,
          body: {
            connected: true,
            login: "octocat",
            missingPermissions: ["actions:read", "checks:read"],
            updatePermissionsUrl: UPDATE_URL,
          },
        };
      },
    },
  });

  await app.waitFor("Cairn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-apps");
  await app.press("settings-nav-apps");
  await app.waitFor("github-update-permissions-btn");
  await app.press("github-update-permissions-btn");
  await app.waitFor("github-permissions-pending");
  await app.waitUntil(() => refreshCalls >= 2 && !app.shows("github-permissions-pending"), { timeout: 10_000 });
  expect(connectionCalls).toBeGreaterThanOrEqual(3);
  expect(app.shows("github-update-permissions-btn")).toBe(false);
  expect(app.texts().some((line) => line.includes("GitHub 权限已更新") || line.includes("GitHub permissions updated"))).toBe(true);
});

test("GithubRepoField shows Accept new permissions on 403 and preserves layout stability across retry", async () => {
  let repoCalls = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          githubLogin: "octocat",
          user: { id: "u1", name: "Alex Chen" },
          projects: [
            {
              id: "p1",
              name: "shop",
              repoKind: "github",
              githubRepo: "example/web",
              baseBranch: "main",
              repositories: [{ repoKind: "github", githubRepo: "example/web", baseBranch: "main" }],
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
      "GET *api/teams/team-demo/projects*": { status: 200, body: [] },
      "GET *api/projects/p1/branches": { status: 200, body: { defaultBranch: "main", branches: ["main"] } },
      "GET *api/github/repos*": () => {
        repoCalls += 1;
        if (repoCalls === 1) {
          return {
            status: 403,
            body: {
              error: "GitHub App lacks required permissions",
              missingPermissions: ["actions:read", "checks:read"],
              updatePermissionsUrl: UPDATE_URL,
            },
          };
        }
        return {
          status: 200,
          body: {
            repos: [{ id: 1, owner: "acme", name: "cairn-web", full_name: "acme/cairn-web", private: false }],
          },
        };
      },
    },
  });

  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-projects");
  await app.press("settings-project-row-p1");
  await app.waitFor("project-repo-add");
  await app.press("project-repo-add");
  await app.waitFor("add-repo-target");
  await app.waitFor("github-repo-error-update-permissions");
  await app.press("github-repo-error-update-permissions");
  expect(app.openedUrls()).toContain(UPDATE_URL);

  await assertStableAcrossTransition(
    app,
    {
      siblingTestIds: ["add-repo-target"],
      actionButtonTestIds: ["github-repo-toggle", "github-repo-refresh"],
      tolerancePx: 1,
    },
    async () => {
      await app.press("github-repo-retry");
      await app.waitFor("github-repo-option-acme/cairn-web");
    },
  );
});
