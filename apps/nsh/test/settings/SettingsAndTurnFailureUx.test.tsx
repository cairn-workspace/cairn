import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { setLocale } from "../../src/i18n";
import { quotaLines } from "../../src/lib/accounts";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const BASE_BOOTSTRAP = {
  teamId: "team-demo",
  githubLogin: "octocat",
  user: { id: "u1", name: "Alex Chen", displayName: "Alex Chen", locale: "zh" },
  projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
  todos: [],
  machines: [{ id: "m1", name: "MacBook Pro", kind: "local", online: true }],
  chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
  topModels: { models: [{ provider: "openai", modelId: "gpt-6-sol", thinkingLevel: null }], updatedAt: 1 },
  routingSettings: {
    rules: [{ use: "coordinator", provider: "openai", modelId: "gpt-6-sol", thinkingLevel: null, machineId: null, updatedAt: 1 }],
    ruleIssues: [],
  },
  modelSources: {
    sources: [
      {
        provider: "openai",
        providerLabel: "OpenAI",
        runnable: true,
        models: [
          {
            id: "gpt-6-sol",
            name: "GPT-6 Sol",
            thinkingLevels: ["low", "high"],
          },
        ],
      },
    ],
  },
};

function baseNetwork(extra: Record<string, unknown> = {}) {
  return {
    "GET *api/bootstrap": { status: 200, body: BASE_BOOTSTRAP },
    "GET *api/teams/team-demo/projects*": { status: 200, body: BASE_BOOTSTRAP.projects },
    "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    "GET *api/usage*": { status: 200, body: { days: [], totals: { input: 0, output: 0, costUsd: 0 } } },
    "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: { connectors: [] } },
    "GET *data/composio/toolkits.json": { status: 200, body: { toolkits: [] } },
    ...extra,
  };
}

function failedTurn(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    role: "assistant",
    content: JSON.stringify({
      kind: "chief_turn_error",
      message: "Upstream gateway returned HTTP 502 while streaming response",
      provider: "openai",
      model: "gpt-6-sol",
      elapsedMs: 12400,
      ...overrides,
    }),
  };
}

test("settings reopens the last visited section and persists navigation changes", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.SETTINGS_SECTION]: "models",
    },
    network: baseNetwork(),
  });
  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("models-split-card");

  await app.press("settings-nav-projects");
  await app.waitFor("settings-project-row-p1");
  expect(app.storage()[STORAGE_KEYS.SETTINGS_SECTION]).toBe("projects");

  await app.press("settings-history-back");
  await app.waitFor("models-split-card");
  expect(app.storage()[STORAGE_KEYS.SETTINGS_SECTION]).toBe("models");

  await app.press("settings-history-forward");
  await app.waitFor("settings-project-row-p1");
  expect(app.storage()[STORAGE_KEYS.SETTINGS_SECTION]).toBe("projects");
});

test("settings normalizes legacy account section to usage and falls back on unknown values", async () => {
  const legacy = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.SETTINGS_SECTION]: "account",
    },
    network: baseNetwork(),
  });
  await legacy.waitFor("project-row-p1");
  await legacy.keyboard.press("mod+,");
  await legacy.waitFor("settings-window");
  expect(legacy.accessibility("settings-title") ?? legacy.texts().join(" ")).toBeTruthy();
  expect(legacy.texts().join(" ")).toContain("用量");

  const unknown = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.SETTINGS_SECTION]: "nonexistent-section",
    },
    network: baseNetwork(),
  });
  await unknown.waitFor("project-row-p1");
  await unknown.keyboard.press("mod+,");
  await unknown.waitFor("close-behavior-picker");
});

test("settings menu item reopens the last visited section instead of forcing usage", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.SETTINGS_SECTION]: "models",
    },
    network: baseNetwork(),
  });
  await app.waitFor("project-row-p1");
  await app.press("open-settings-btn");
  await app.waitFor("account-menu-settings");
  await app.press("account-menu-settings");
  await app.waitFor("models-split-card");
});

test("effort rail hides fake default stop and shows real effort stop when thinkingDefault is absent", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    network: baseNetwork(),
  });
  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  await app.press("route-model");
  await app.waitFor("effort-rail");
  expect(app.shows("effort-option-default")).toBe(false);
  expect(app.shows("effort-option-low")).toBe(true);
  expect(app.shows("effort-option-high")).toBe(true);
  expect(app.accessibility("effort-option-high")?.selected).toBe(true);
  const triggerText = app.accessibility("route-model")?.label ?? "";
  expect(triggerText).not.toMatch(/默认|Default/);
  expect(triggerText).toContain("High");
});

test("quota reset countdown uses two-unit relative duration with absolute tooltip and filters epoch", () => {
  const now = new Date(2026, 11, 26, 14, 0).getTime();
  const in5d12h = new Date(now + (5 * 24 + 12) * 3_600_000).toISOString();
  const sample = {
    id: "acc-1",
    usage: {
      windows: [
        {
          id: "weekly",
          name: "weekly",
          durationMs: 604_800_000,
          usedPercent: 40,
          resetsAt: in5d12h,
        },
        {
          id: "epoch",
          name: "weekly",
          durationMs: 604_800_000,
          usedPercent: 0,
          resetsAt: "1970-01-01T00:00:00Z",
        },
      ],
    },
  };
  setLocale("zh-CN");
  expect(quotaLines(sample, now)[0]?.reset).toBe("5天12时");
  expect(quotaLines(sample, now)[0]?.resetTitle).toBe("周五 02:00 刷新");
  expect(quotaLines(sample, now)[1]?.reset).toBe("");
  setLocale("en-US");
  try {
    expect(quotaLines(sample, now)[0]?.reset).toBe("5d 12h");
    expect(quotaLines(sample, now)[0]?.resetTitle).toBe("Resets Fri 02:00");
    expect(quotaLines(sample, now)[1]?.reset).toBe("");
  } finally {
    setLocale("zh-CN");
  }
});

test("turn failure divider omits verbose subtitle, expands selectable detail card, copies diagnostic text, and retries", async () => {
  let retried = 0;
  let answered = false;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    network: baseNetwork({
      "GET *api/conversations/*": () => ({
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: "hi" },
            failedTurn("e1"),
            ...(answered ? [{ id: "a1", role: "assistant", content: "ok" }] : []),
          ],
        },
      }),
      "POST *chief/threads/coord-1/retry": () => {
        retried += 1;
        answered = true;
        return { status: 200, body: {} };
      },
    }),
  });
  await app.waitFor("turn-failure");
  await app.waitFor("turn-failure-detail");
  await app.waitFor("turn-failure-retry");
  expect(app.shows("turn-failure-detail-card")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("未能识别具体原因");
  expect(app.texts().join(" ")).not.toContain("服务商返回了错误，本轮未完成");

  await app.press("turn-failure-detail");
  await app.waitFor("turn-failure-detail-card");
  expect(app.texts().join(" ")).toContain("收起");
  expect(app.texts().join(" ")).toContain("OpenAI · gpt-6-sol · 12\u00a0秒");
  expect(app.texts().join(" ")).toContain("Upstream gateway returned HTTP 502 while streaming response");

  await app.press("turn-failure-copy");
  await app.waitFor("turn-failure-copy-done");
  expect(app.clipboard() ?? "").toContain("OpenAI · gpt-6-sol · 12\u00a0秒");
  expect(app.clipboard() ?? "").toContain("Upstream gateway returned HTTP 502 while streaming response");

  await app.press("turn-failure-detail");
  await app.waitUntil(() => !app.shows("turn-failure-detail-card"));
  expect(app.texts().join(" ")).toContain("详情");

  await app.press("turn-failure-retry");
  await app.waitFor("ok");
  expect(retried).toBe(1);
});
