import { mkdir } from "fs/promises";
import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const SHOT_PREFIX = "pr-7944-subscription-import";

function makeBootstrap() {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen" },
    projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [],
    machines: [
      {
        id: "m1",
        name: "Mac Studio",
        kind: "local",
        online: true,
        capabilities: {
          osPlatform: "darwin",
          computerName: "Mac Studio",
          accounts: {
            claude: {
              accounts: [],
              detected: { identity: "alex@anthropic.test" },
              canSignIn: true,
            },
            codex: {
              accounts: [],
              detected: { identity: "alex@openai.test" },
              canSignIn: true,
            },
          },
        },
      },
    ],
    topModels: { models: [], updatedAt: 100 },
    routingSettings: { rules: [], ruleIssues: [] },
    modelSources: { sources: [] },
  };
}

async function capture(
  target: { screenshot: (path?: string | null) => Promise<Uint8Array> },
  filename: string,
) {
  try {
    await mkdir("dist/nsh-screenshots", { recursive: true });
    const picture = await target.screenshot(`dist/nsh-screenshots/${SHOT_PREFIX}-${filename}`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      !msg.includes("real platform") &&
      !msg.includes("headless") &&
      !msg.includes("draws nothing") &&
      !msg.includes("unsupported")
    ) {
      throw err;
    }
  }
}

test("ProviderSubscriptionTab disables selection while pending, shows persistent InlineActionFeedback on failure, and recovers on retry", async () => {
  let loginCalls = 0;
  let releasePending = false;
  let shouldFailFirstBatch = true;
  const vendorByLogin = new Map<string, string>();

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.SETTINGS_SECTION]: "models",
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: makeBootstrap() },
      "GET *api/teams/team-demo/projects*": { status: 200, body: makeBootstrap().projects },
      "GET *api/teams/team-demo/machines/server/accounts": { status: 200, body: { accounts: {} } },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/usage*": { status: 200, body: { days: [], totals: { input: 0, output: 0, costUsd: 0 } } },
      "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: { connectors: [] } },
      "GET *data/composio/toolkits.json": { status: 200, body: { toolkits: [] } },
      "POST *machines/m1/accounts/claude/login": () => {
        loginCalls += 1;
        const id = `login-${loginCalls}`;
        vendorByLogin.set(id, "claude");
        return { status: 202, body: { loginId: id } };
      },
      "POST *machines/m1/accounts/codex/login": () => {
        loginCalls += 1;
        const id = `login-${loginCalls}`;
        vendorByLogin.set(id, "codex");
        return { status: 202, body: { loginId: id } };
      },
      "GET *machines/m1/accounts/logins/*": (req) => {
        const loginId = req.url.split("/").pop() ?? "";
        const callIndex = Number(loginId.replace("login-", ""));
        if (callIndex === 1 && !releasePending) {
          return { status: 200, body: { state: "starting" } };
        }
        if (shouldFailFirstBatch && callIndex <= 2) {
          return { status: 200, body: { state: "failed", error: "Runner unreachable" } };
        }
        const vendor = vendorByLogin.get(loginId) ?? "claude";
        return { status: 200, body: { state: "completed", accountId: `acct-${vendor}`, identity: `${vendor}@example.com` } };
      },
    },
  });

  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("provider-add");
  await app.press("provider-add");
  await app.waitFor("provider-sheet");
  await app.waitFor("provider-detected-list");
  await app.wait(200);

  const settings = app.window("settings");
  const idleImportBtn = app.layout("provider-import-selected")!;
  expect(idleImportBtn.width).toBeGreaterThan(0);
  expect(app.enabled("provider-detected-claude")).toBe(true);
  expect(app.enabled("provider-detected-codex")).toBe(true);
  expect(app.enabled("provider-detected-toggle-all")).toBe(true);

  await capture(settings, "01-idle.png");

  await app.press("provider-import-selected");
  await app.waitUntil(() => loginCalls === 1);
  await app.wait(100);

  expect(app.enabled("provider-detected-claude")).toBe(false);
  expect(app.enabled("provider-detected-codex")).toBe(false);
  expect(app.enabled("provider-detected-toggle-all")).toBe(false);

  const pendingImportBtn = app.layout("provider-import-selected")!;
  expect(Math.abs(pendingImportBtn.width - idleImportBtn.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(pendingImportBtn.y - idleImportBtn.y)).toBeLessThanOrEqual(1);

  releasePending = true;
  await app.waitFor("provider-import-error");
  expect(app.shows("provider-sheet")).toBe(true);
  expect(app.shows("provider-import-error-retry")).toBe(true);
  expect(app.shows("provider-import-error-dismiss")).toBe(true);
  expect(app.texts().some((line) => line.includes("Runner unreachable"))).toBe(true);

  const errorImportBtn = app.layout("provider-import-selected")!;
  expect(Math.abs(errorImportBtn.width - idleImportBtn.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(errorImportBtn.y - idleImportBtn.y)).toBeLessThanOrEqual(1);

  await capture(settings, "02-error.png");

  shouldFailFirstBatch = false;
  await app.press("provider-import-error-retry");
  await app.waitUntil(() => !app.shows("provider-sheet"));
  expect(app.shows("provider-sheet")).toBe(false);

  await app.wait(200);
  await capture(settings, "03-retry-success.png");
});
