import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const SHOT_PREFIX = "pr-7684-account-import";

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
            codex: {
              accounts: [],
              detected: { identity: "alex@example.com" },
            },
          },
        },
      },
      {
        id: "m2",
        name: "MacBook Pro",
        kind: "local",
        online: true,
        capabilities: {
          osPlatform: "darwin",
          computerName: "MacBook Pro",
          accounts: {
            codex: {
              activeAccountId: "codex-1",
              accounts: [
                {
                  id: "codex-1",
                  label: "Work",
                  identity: "work@example.com",
                  plan: "Plus",
                  state: "signed-in",
                  paused: false,
                },
              ],
            },
          },
        },
      },
    ],
    topModels: { models: [], updatedAt: 100 },
    routingSettings: {
      rules: [
        {
          use: "coordinator",
          provider: "codex",
          modelId: "gpt-5.4",
          thinkingLevel: null,
          machineId: null,
          updatedAt: 50,
        },
      ],
      ruleIssues: [],
    },
    modelSources: {
      sources: [
        {
          provider: "codex",
          providerLabel: "Codex",
          runnable: true,
          models: [{ id: "gpt-5.4", name: "GPT-5.4", thinkingLevels: ["low", "medium", "high"] }],
        },
      ],
    },
  };
}

async function capture(
  target: { screenshot: (path?: string | null) => Promise<Uint8Array> },
  filename: string,
) {
  try {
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

test("Settings -> Models account import button shows pending disabled state and inline error with retry", async () => {
  let loginCalls = 0;
  let releaseFirstLogin: (() => void) | null = null;
  const firstLoginGate = new Promise<void>((resolve) => {
    releaseFirstLogin = resolve;
  });

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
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
      "POST *api/teams/team-demo/machines/m1/accounts/codex/login": async () => {
        loginCalls += 1;
        if (loginCalls === 1) {
          await firstLoginGate;
          return { status: 500, body: { error: "Runner unreachable" } };
        }
        return { status: 200, body: { loginId: "login-2" } };
      },
      "GET *api/teams/team-demo/machines/m1/accounts/login/login-2": {
        status: 200,
        body: { state: "completed", accountId: "acct-2", identity: "alex@example.com" },
      },
    },
  });

  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("models-split-card");
  await app.waitFor("account-import-m1-codex");
  await app.wait(250);

  await capture(app.window("settings"), "01-idle.png");

  await app.press("account-import-m1-codex");
  await app.waitUntil(() => loginCalls === 1);
  await app.waitUntil(() => {
    const joined = app.texts().join(" ");
    return joined.includes("正在导入…") || joined.includes("Importing…");
  });

  await app.press("account-import-m1-codex");
  await app.wait(50);
  expect(loginCalls).toBe(1);

  releaseFirstLogin?.();
  await app.waitFor("account-import-error-m1-codex");
  if (app.shows("account-login-sheet-cancel")) {
    await app.press("account-login-sheet-cancel");
    await app.wait(150);
  }

  expect(app.shows("account-import-error-m1-codex")).toBe(true);
  const errorTexts = app.texts().join(" ");
  expect(errorTexts).toContain("Runner unreachable");
  expect(errorTexts.includes("重试") || errorTexts.includes("Retry")).toBe(true);

  await capture(app.window("settings"), "02-error.png");

  await app.press("account-import-m1-codex");
  await app.waitUntil(() => loginCalls === 2);
  await app.waitUntil(() => !app.shows("account-import-error-m1-codex"));
  expect(app.shows("account-import-error-m1-codex")).toBe(false);
});
