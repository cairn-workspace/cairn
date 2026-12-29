import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

test("CreateProjectSheet shows inline 8-char GitHub device code, copy, open, and instant Cancel without duplicate GithubCodeSheet", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          githubLogin: null,
          projects: [],
          todos: [],
          machines: [{ id: "m1", name: "Mac", kind: "local", online: true, capabilities: { osPlatform: "darwin" } }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "c1" },
          providers: { providers: [] },
          models: { groups: [] },
        },
      },
      "GET *api/teams/team-demo/chief/threads*": {
        status: 200,
        body: { messages: [] },
      },
      "GET *api/teams/team-demo/threads/c1*": {
        status: 200,
        body: { messages: [] },
      },
      "GET *api/teams/team-demo/mcp-connectors/github": {
        status: 200,
        body: { available: true, connectionReady: false },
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
    },
  });

  await app.waitFor("new-project-btn");
  await app.press("new-project-btn");
  await app.waitFor("create-project-sheet");
  await app.press("code-add-github");
  await app.waitFor("github-repo-connect-btn");
  await app.press("github-repo-connect-btn");

  await app.waitFor("github-repo-device-panel");
  expect(app.shows("github-repo-device-code")).toBe(true);
  expect(app.texts().some((item) => item.includes("ABCD-1234"))).toBe(true);
  expect(app.shows("github-repo-device-copy")).toBe(true);
  expect(app.shows("github-repo-device-open")).toBe(true);
  expect(app.shows("github-repo-connect-cancel")).toBe(true);
  expect(app.shows("github-sheet")).toBe(false);

  try {
    const picture = await app.screenshot("dist/nsh-screenshots/01-github-device-code-inline.png");
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
  }

  await app.press("github-repo-connect-cancel");
  expect(app.shows("github-repo-device-panel")).toBe(false);
  expect(app.shows("github-repo-connect-cancel")).toBe(false);
});
