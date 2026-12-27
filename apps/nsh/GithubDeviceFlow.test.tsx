import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported")) throw err;
  }
}

function baseBootstrap(githubLogin?: string) {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", locale: "en" },
    ...(githubLogin ? { githubLogin } : {}),
    projects: [],
    todos: [],
    machines: [],
    chiefThreads: [{ id: "chief-1", projectId: null, title: "Main" }],
    coordinatorChief: { threadId: "chief-1" },
  };
}

function startApp(options: {
  pollStatus?: () => { status: number; body: Record<string, unknown> };
  deviceReply?: { status: number; body: Record<string, unknown> };
  connectedAfterPoll?: () => boolean;
  colorScheme?: "light" | "dark";
}) {
  return open("./App.tsx", {
    platform: "macos",
    colorScheme: options.colorScheme ?? "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: baseBootstrap(options.connectedAfterPoll?.() ? "octocat" : undefined),
      }),
      "GET *conversations/chief-1/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: { connectors: [] } },
      "GET *api/teams/team-demo/mcp-connectors/github": {
        status: 200,
        body: { available: true, connectionReady: false },
      },
      "POST *api/teams/team-demo/mcp-connectors/github/device": options.deviceReply ?? {
        status: 200,
        body: {
          attemptId: "att-1",
          userCode: "ABCD-1234",
          verificationUri: "https://github.com/login/device",
        },
      },
      "POST *api/teams/team-demo/mcp-connectors/github/device/att-1": () =>
        options.pollStatus ? options.pollStatus() : { status: 200, body: { status: "pending" } },
      "GET *api/teams/team-demo/mcp-connectors/github/repos*": {
        status: 200,
        body: {
          repos: [{ id: 1, full_name: "octocat/hello-world", private: false }],
        },
      },
    },
  });
}

test("Create Project shows inline 8-char GitHub device code, suppresses duplicate sheet, and supports instant Cancel", async () => {
  let polls = 0;
  const app = await startApp({
    pollStatus: () => {
      polls += 1;
      return { status: 200, body: { status: "pending" } };
    },
  });

  await app.waitFor("new-project-btn");
  await app.press("new-project-btn");
  await app.waitFor("create-project-sheet");
  await app.press("code-add-github");
  await app.waitFor("github-repo-connect-btn");
  await app.press("github-repo-connect-btn");

  await app.waitFor("github-repo-device-code");
  await app.waitFor("github-repo-code-value");
  await app.waitFor("github-repo-copy-btn");
  await app.waitFor("github-repo-open-btn");
  await app.waitFor("github-repo-cancel-btn");

  expect(app.texts().join(" ")).toContain("ABCD-1234");
  expect(app.shows("github-sheet")).toBe(false);

  await new Promise((r) => setTimeout(r, 250));
  await maybeShoot(app, "01-create-project-github-code");

  const pollsBeforeCancel = polls;
  await app.press("github-repo-cancel-btn");
  await app.waitFor("github-repo-connect-btn");
  expect(app.shows("github-repo-device-code")).toBe(false);
  expect(app.enabled("github-repo-connect-btn")).toBe(true);

  await new Promise((r) => setTimeout(r, 200));
  expect(polls).toBe(pollsBeforeCancel);
});

test("GitHub device flow transitions to connected state once polling completes", async () => {
  let isConnected = false;
  const app = await startApp({
    connectedAfterPoll: () => isConnected,
    pollStatus: () => {
      isConnected = true;
      return { status: 200, body: { status: "complete" } };
    },
  });

  await app.waitFor("new-project-btn");
  await app.press("new-project-btn");
  await app.waitFor("create-project-sheet");
  await app.press("code-add-github");
  await app.waitFor("github-repo-connect-btn");
  await app.press("github-repo-connect-btn");

  await app.waitFor("github-repo-device-code");
  await app.waitFor("github-repo-toggle", { timeout: 6000 });
  expect(app.shows("github-repo-device-code")).toBe(false);
  expect(app.shows("github-repo-connect-row")).toBe(false);
});

test("GitHub device flow clears code and busy state on error", async () => {
  const app = await startApp({
    pollStatus: () => ({ status: 200, body: { status: "expired" } }),
  });

  await app.waitFor("new-project-btn");
  await app.press("new-project-btn");
  await app.waitFor("create-project-sheet");
  await app.press("code-add-github");
  await app.waitFor("github-repo-connect-btn");
  await app.press("github-repo-connect-btn");

  await app.waitFor("github-repo-device-code");
  await app.waitFor("github-repo-connect-btn", { timeout: 6000 });
  expect(app.shows("github-repo-device-code")).toBe(false);
  expect(app.enabled("github-repo-connect-btn")).toBe(true);
});
