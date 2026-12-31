import { expect, test } from "nsh/test";
import { githubUpdatePermissionsUrlOf, requestError } from "../../src/lib/request-error";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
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
});
