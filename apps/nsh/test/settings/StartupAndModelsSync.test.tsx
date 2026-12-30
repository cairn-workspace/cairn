import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const HOST_URL = "https://cairn.test";

const delayedJson = (body: unknown, delay: number): StubResponse => ({
  status: 200,
  headers: { "content-type": "application/json" },
  body: "",
  parts: [{ delay, body: JSON.stringify(body) }],
  open: false,
});

const DOUBAO_MODELS = [
  { id: "9", name: "Auto", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" },
  { id: "seed-2-2-preview", name: "豆包 2.2 Turbo", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "high" },
];

const EMPTY_BOOT = {
  teamId: "team-demo",
  user: { id: "u1", name: "xmon", email: "xmon@example.com", locale: "zh" },
  projects: [],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  coordinatorChief: { threadId: "c1", chief: { conversationId: "c1" } },
  todos: [],
  machines: [],
  topModels: { models: [], updatedAt: 100 },
  routingSettings: { rules: [], ruleIssues: [] },
  modelSources: { sources: [] },
  providers: { providers: [] },
};

const UNIMPORTED_DOUBAO_BOOT = {
  ...EMPTY_BOOT,
  machines: [
    {
      id: "m1",
      name: "MacBook Air",
      kind: "local",
      online: true,
      capabilities: {
        osPlatform: "darwin",
        computerName: "MacBook Air",
        accounts: {
          doubao: {
            activeAccountId: null,
            accounts: [],
            canSignIn: true,
            detected: { identity: "ID 12345" },
          },
        },
        acp: {
          agents: [{ id: "doubao", name: "豆包 (Doubao)", status: "available", models: DOUBAO_MODELS }],
        },
      },
    },
  ],
  routingSettings: {
    rules: [],
    ruleIssues: [],
    coordinatorDefault: { reason: "acp", provider: "acp:doubao", modelId: "9" },
  },
  modelSources: {
    sources: [
      {
        runtime: "acp",
        provider: "acp:doubao",
        providerLabel: "豆包 (Doubao)",
        installed: true,
        runnable: true,
        hostname: "MacBook Air",
        machineId: "m1",
        models: DOUBAO_MODELS,
      },
    ],
  },
};

const CONNECTED_DOUBAO_BOOT = {
  ...EMPTY_BOOT,
  coordinatorChief: {
    threadId: "c1",
    chief: {
      conversationId: "c1",
      conversationModel: {
        choice: { provider: "acp:doubao", modelId: "seed-2-2-preview", thinkingLevel: "high" },
      },
    },
  },
  machines: [
    {
      id: "m1",
      name: "MacBook Air",
      kind: "local",
      online: true,
      capabilities: {
        osPlatform: "darwin",
        computerName: "MacBook Air",
        accounts: {
          doubao: {
            activeAccountId: "a1",
            accounts: [{ id: "a1", label: "豆包", identity: "ID 12345", state: "signed-in" }],
            canSignIn: true,
          },
        },
        acp: {
          agents: [{ id: "doubao", name: "豆包 (Doubao)", status: "available", models: DOUBAO_MODELS }],
        },
      },
    },
  ],
  routingSettings: {
    rules: [],
    ruleIssues: [],
    coordinatorDefault: { reason: "acp", provider: "acp:doubao", modelId: "seed-2-2-preview" },
  },
  modelSources: {
    sources: [
      {
        runtime: "acp",
        provider: "acp:doubao",
        providerLabel: "豆包 (Doubao)",
        installed: true,
        runnable: true,
        hostname: "MacBook Air",
        machineId: "m1",
        models: DOUBAO_MODELS,
      },
    ],
  },
};

const CONNECTED_ANTHROPIC_BOOT = {
  ...EMPTY_BOOT,
  coordinatorChief: {
    threadId: "c1",
    chief: {
      conversationId: "c1",
      conversationModel: {
        choice: { provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: "high" },
      },
    },
  },
  modelSources: {
    sources: [
      {
        provider: "anthropic",
        providerLabel: "Anthropic",
        runnable: true,
        models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thinkingLevels: ["low", "medium", "high"] }],
      },
    ],
  },
  providers: { providers: [{ id: "p1", providerId: "anthropic", label: "Anthropic", enabled: true }] },
};

test("cached empty workspace renders StartPage, empty projects, and 待接入模型 immediately without jump", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1120,
    height: 760,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.LEGACY_ONBOARDED]: "1",
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({ cacheKey: HOST_URL, hostUrl: HOST_URL, data: UNIMPORTED_DOUBAO_BOOT }),
      [STORAGE_KEYS.CACHE_MESSAGES]: JSON.stringify([{ conversationId: "c1", messages: [] }]),
    },
    network: {
      "GET *api/bootstrap": delayedJson(EMPTY_BOOT, 1200),
      "GET *conversations/*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
    },
  });
  await app.waitFor("start-page");
  expect(app.shows("sidebar-empty-projects")).toBe(true);
  expect(app.texts()).toContain("待接入模型");
  expect(app.texts()).not.toContain("Auto");
  const beforeY = app.layout("composer-bar")?.y ?? 0;

  await app.wait(1500);
  expect(app.shows("start-page")).toBe(true);
  const afterY = app.layout("composer-bar")?.y ?? 0;
  expect(Math.abs(afterY - beforeY)).toBeLessThanOrEqual(2);
});

test("cached workspace without cached messages shows loading skeleton and does not flash StartPage", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1120,
    height: 760,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.LEGACY_ONBOARDED]: "1",
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({ cacheKey: HOST_URL, hostUrl: HOST_URL, data: EMPTY_BOOT }),
    },
    network: {
      "GET *api/bootstrap": delayedJson(EMPTY_BOOT, 1200),
      "GET *conversations/*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
    },
  });
  await app.waitFor("nav-coordinator");
  await app.wait(250);
  expect(app.shows("start-page")).toBe(false);
  expect(app.accessibility("正在加载对话记录") !== null || app.texts().join(" ").includes("正在加载")).toBe(true);
  await app.waitFor("start-page");
});

test("unimported detected Doubao shows 待接入模型 consistently across composer and settings", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1120,
    height: 760,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: UNIMPORTED_DOUBAO_BOOT },
      "GET *conversations/*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
    },
  });
  await app.waitFor("model-picker-trigger");
  expect(app.texts()).toContain("待接入模型");
  expect(app.texts()).not.toContain("Auto");

  await app.press("model-picker-trigger");
  expect(app.shows("model-picker-browser")).toBe(false);
  await app.waitFor("models-empty-sources");
  await app.waitFor("provider-sheet");
  expect(app.shows("default-model-picker")).toBe(false);
  expect(app.accessibility("route-model")?.label).toBe("接入模型");

  await app.press("provider-sheet-close");
  await app.waitUntil(() => !app.shows("provider-sheet"));
  await app.press("route-model");
  expect(app.shows("default-model-picker")).toBe(false);
  await app.waitFor("provider-sheet");
});

test("connected Doubao renders consistently across composer, picker, and settings", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1120,
    height: 760,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: CONNECTED_DOUBAO_BOOT },
      "GET *conversations/*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
    },
  });
  await app.waitFor("model-picker-trigger");
  expect(app.texts()).toContain("豆包 2.2 Turbo");
  expect(app.texts()).not.toContain("待接入模型");

  await app.press("model-picker-trigger");
  await app.waitFor("model-picker-browser");
  expect(app.shows("id:model-provider-acp:doubao")).toBe(true);

  await app.keyboard.press("Escape");
  await app.waitUntil(() => !app.shows("model-picker-browser"));
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("id:source-acp:doubao");
  expect(app.shows("models-empty-sources")).toBe(false);
  expect(app.texts()).toContain("豆包 2.2 Turbo");
});

test("empty DefaultModel route-model shows 待接入模型 CTA and opens AddProviderSheet instead of empty popover", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1040,
    height: 760,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: EMPTY_BOOT },
      "GET *conversations/*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
    },
  });
  await app.waitFor("nav-coordinator");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("route-model");
  expect(app.accessibility("route-model")?.label).toBe("接入模型");

  await app.press("route-model");
  expect(app.shows("default-model-picker")).toBe(false);
  await app.waitFor("provider-sheet");
});

test("dirty machine non-runnable dsh and fx sources never appear in ModelsSection, pickableModelGroups, or default choice", async () => {
  const dirtyBoot = {
    ...EMPTY_BOOT,
    coordinatorChief: {
      threadId: "c1",
      chief: {
        conversationId: "c1",
        conversationModel: {
          next: { provider: "dsh", modelId: "deepseek-official/deepseek-flash" },
        },
      },
    },
    routingSettings: {
      rules: [],
      ruleIssues: [],
      coordinatorDefault: {
        reason: "provider",
        provider: "dsh",
        modelId: "deepseek-official/deepseek-flash",
      },
    },
    modelSources: {
      sources: [
        {
          runtime: "dsh",
          provider: "dsh",
          providerLabel: "DSH",
          installed: true,
          runnable: false,
          hostname: "MacBook Air",
          machineId: "m1",
          models: [
            { id: "deepseek-official/deepseek-flash", name: "DeepSeek Flash" },
            { id: "deepseek-official/deepseek-v4-pro", name: "DeepSeek V4 Pro" },
          ],
        },
        {
          runtime: "fx",
          provider: "fx",
          providerLabel: "fx",
          installed: true,
          runnable: false,
          hostname: "MacBook Air",
          machineId: "m1",
          models: [{ id: "fx-default", name: "FX Default" }],
        },
      ],
    },
    modelRouting: {
      connections: [
        {
          id: "dsh:m1",
          vendor: "dsh",
          kind: "subscription",
          models: ["deepseek-official/deepseek-flash"],
          available: true,
        },
      ],
    },
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1120,
    height: 760,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: dirtyBoot },
      "GET *conversations/*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
    },
  });
  await app.waitFor("model-picker-trigger");
  expect(app.texts()).toContain("待接入模型");
  expect(app.texts()).not.toContain("DeepSeek Flash");
  expect(app.texts()).not.toContain("FX Default");

  await app.press("model-picker-trigger");
  expect(app.shows("model-picker-browser")).toBe(false);
  await app.waitFor("models-empty-sources");
  expect(app.shows("source-dsh")).toBe(false);
  expect(app.shows("source-fx")).toBe(false);
  expect(app.accessibility("route-model")?.label).toBe("接入模型");
});

test("cached connected model hydrates composer label immediately without flashing Auto", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1120,
    height: 760,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.LEGACY_ONBOARDED]: "1",
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({ cacheKey: HOST_URL, hostUrl: HOST_URL, data: CONNECTED_ANTHROPIC_BOOT }),
      [STORAGE_KEYS.CACHE_MESSAGES]: JSON.stringify([{ conversationId: "c1", messages: [] }]),
    },
    network: {
      "GET *api/bootstrap": delayedJson(CONNECTED_ANTHROPIC_BOOT, 1200),
      "GET *conversations/*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *machines/server/accounts": { status: 200, body: { accounts: {} } },
    },
  });
  await app.waitFor("model-picker-trigger");
  expect(app.texts()).toContain("Claude Sonnet 4.6");
  expect(app.texts()).not.toContain("Auto");
  await app.wait(1400);
});
