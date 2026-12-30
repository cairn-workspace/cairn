import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const SHOT_PREFIX = "after";

function makeBootstrap(locale: "zh" | "en", now: number, refreshed = false) {
  const isoIn = (ms: number) => new Date(now + ms).toISOString();
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;
  return {
    teamId: "team-demo",
    githubLogin: "octocat",
    user: { id: "u1", name: "Alex Chen", displayName: "Alex Chen", locale },
    projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
    todos: [],
    machines: [
      {
        id: "m1",
        name: "MacBook Pro",
        kind: "local",
        online: true,
        capabilities: {
          osPlatform: "darwin",
          arch: "arm64",
          hardware: { cpuCores: 12, memoryTotalMb: 36864, diskFreeMb: 245760 },
          accounts: {
            antigravity: {
              activeAccountId: "agy-1",
              accounts: [
                {
                  id: "agy-1",
                  label: "Personal Ultra",
                  identity: "ultra@example.com",
                  plan: "Google AI Ultra",
                  state: "signed-in",
                  paused: false,
                  usage: {
                    updatedAt: now - (refreshed ? 0 : 2 * min),
                    windows: [
                      {
                        id: "gemini-weekly",
                        name: "Weekly Limit Remaining",
                        durationMs: 7 * day,
                        scope: { kind: "models", name: "Gemini Models" },
                        usedPercent: refreshed ? 59.1 : 58.3,
                        resetsAt: isoIn(5 * day + 12 * hour + 18 * min),
                      },
                      {
                        id: "gemini-5h",
                        name: "Five Hour Limit Remaining",
                        durationMs: 5 * hour,
                        scope: { kind: "models", name: "Gemini Models" },
                        usedPercent: 15.6,
                        resetsAt: isoIn(4 * hour + 32 * min),
                      },
                      {
                        id: "3p-weekly",
                        name: "Weekly Limit Remaining",
                        durationMs: 7 * day,
                        scope: { kind: "models", name: "Claude and GPT models" },
                        usedPercent: 52.2,
                        resetsAt: isoIn(5 * day + 12 * hour + 19 * min),
                      },
                      {
                        id: "3p-5h",
                        name: "Five Hour Limit Remaining",
                        durationMs: 5 * hour,
                        scope: { kind: "models", name: "Claude and GPT models" },
                        usedPercent: 3.2,
                        resetsAt: isoIn(4 * hour + 45 * min),
                      },
                    ],
                  },
                },
                {
                  id: "agy-2",
                  label: "Backup Pro",
                  identity: "pro@example.com",
                  plan: "Google AI Pro",
                  state: "signed-in",
                  paused: false,
                  usage: {
                    updatedAt: now - 2 * min,
                    windows: [
                      {
                        id: "gemini-weekly",
                        name: "Weekly Limit Remaining",
                        durationMs: 7 * day,
                        scope: { kind: "models", name: "Gemini Models" },
                        usedPercent: 0,
                        resetsAt: "1970-01-01T00:00:00Z",
                      },
                      {
                        id: "3p-5h",
                        name: "Five Hour Limit Remaining",
                        durationMs: 5 * hour,
                        scope: { kind: "models", name: "Claude and GPT models" },
                        usedPercent: 25,
                        resetsAt: isoIn(37 * min),
                      },
                    ],
                  },
                },
              ],
            },
            claude: {
              activeAccountId: "claude-1",
              accounts: [
                {
                  id: "claude-1",
                  label: "Claude Max",
                  identity: "alex@example.com",
                  plan: "Max 5x",
                  state: "signed-in",
                  paused: false,
                  usage: {
                    updatedAt: now - 4 * min,
                    windows: [
                      {
                        id: "five_hour",
                        name: "five_hour",
                        durationMs: 5 * hour,
                        scope: { kind: "account" },
                        usedPercent: 22,
                        resetsAt: isoIn(3 * hour + 18 * min),
                      },
                      {
                        id: "seven_day",
                        name: "seven_day",
                        durationMs: 7 * day,
                        scope: { kind: "account" },
                        usedPercent: 37.5,
                        resetsAt: isoIn(24 * hour + 2 * min),
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    ],
    chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
    coordinatorChief: { threadId: "coord-1", chief: {} },
    topModels: {
      models: [{ provider: "antigravity", modelId: "gemini-4-neon", thinkingLevel: "high" }],
      updatedAt: 1,
    },
    routingSettings: {
      rules: [
        {
          use: "coordinator",
          provider: "antigravity",
          modelId: "gemini-4-neon",
          thinkingLevel: "high",
          machineId: null,
          updatedAt: 1,
        },
      ],
      ruleIssues: [],
    },
    modelSources: {
      sources: [
        {
          provider: "antigravity",
          providerLabel: "Antigravity",
          runnable: true,
          models: [
            { id: "gemini-4-neon", name: "Gemini Neon", thinkingLevels: ["low", "medium", "high"] },
            { id: "gemini-4-carbon", name: "Gemini Carbon", thinkingLevels: ["low", "medium", "high"] },
            { id: "claude-opus-5-5", name: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high"] },
          ],
        },
        {
          provider: "claude-code",
          providerLabel: "Claude Code",
          runnable: true,
          models: [
            { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", thinkingLevels: ["low", "medium", "high"] },
          ],
        },
      ],
    },
  };
}

async function capture(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, filename: string) {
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

test("models header refresh button, glass search, decimal quota, and relative countdowns (zh-CN)", async () => {
  const now = Date.now();
  let refreshCalls = 0;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.SETTINGS_SECTION]: "models",
    },
    network: {
      "GET *api/bootstrap": () => {
        const boot = makeBootstrap("zh", now, refreshCalls > 0);
        return { status: 200, body: boot };
      },
      "GET *api/teams/team-demo/projects*": { status: 200, body: makeBootstrap("zh", now).projects },
      "GET *api/teams/team-demo/machines/server/accounts": { status: 200, body: { accounts: {} } },
      "POST *api/teams/team-demo/account-logins/refresh": () => {
        refreshCalls += 1;
        return { status: 202, body: { asked: 1 } };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/usage*": { status: 200, body: { days: [], totals: { input: 0, output: 0, costUsd: 0 } } },
      "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: { connectors: [] } },
      "GET *data/composio/toolkits.json": { status: 200, body: { toolkits: [] } },
    },
  });
  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("models-split-card");
  await app.waitFor("source-antigravity");
  await app.press("source-antigravity");
  await app.waitFor("models-refresh");
  await app.waitFor("models-search-open");
  await app.wait(300);

  const initialTexts = app.texts().join(" ");
  expect(initialTexts).toContain("41.7%");
  expect(initialTexts).not.toContain("剩 41.7%");
  expect(initialTexts).toContain("84.4%");
  expect(initialTexts).toContain("47.8%");
  expect(initialTexts).toContain("96.8%");
  expect(initialTexts).toContain("100%");
  expect(initialTexts).not.toContain("100.0%");
  expect(initialTexts).not.toContain("1月1日");
  expect(initialTexts).toContain("5天12时");
  expect(initialTexts).toContain("4时");
  expect(initialTexts).toContain("36分");

  await capture(app.window("settings"), "01-models-header-collapsed.png");

  await app.press("models-refresh");
  await app.waitUntil(() => refreshCalls === 1 && app.texts().join(" ").includes("40.9%"));
  expect(refreshCalls).toBe(1);

  await app.press("models-search-open");
  await app.waitFor("models-search-input");
  await app.type("models-search-input", "Gemini");
  await app.wait(350);
  expect(app.texts().join(" ")).toContain("Gemini Neon");
  await capture(app.window("settings"), "02-models-search-expanded.png");

  await app.press("models-search-clear");
  await app.wait(200);
  expect(app.texts().join(" ")).toContain("Claude Opus 5.5");
});
