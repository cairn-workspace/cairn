import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const EMPTY_BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
  chiefThreads: [{ id: "coord-1", projectId: null, title: "Main" }],
  coordinatorChief: { threadId: "coord-1", chief: { conversationId: "coord-1" } },
  todos: [],
  machines: [],
  topModels: { models: [], updatedAt: null },
  routingSettings: { rules: [], ruleIssues: [] },
  modelSources: { sources: [] },
  providers: { providers: [] },
};

const CONFIGURED_BOOTSTRAP = {
  ...EMPTY_BOOTSTRAP,
  coordinatorChief: {
    threadId: "coord-1",
    chief: {
      conversationId: "coord-1",
      conversationModel: {
        choice: { provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: null },
      },
    },
  },
  topModels: {
    models: [{ provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: null }],
    updatedAt: 100,
  },
  routingSettings: {
    rules: [
      {
        use: "coordinator",
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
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
        provider: "anthropic",
        providerLabel: "Anthropic",
        runnable: true,
        models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thinkingLevels: ["low", "medium", "high"] }],
      },
      {
        provider: "openai",
        providerLabel: "OpenAI",
        runnable: true,
        models: [{ id: "gpt-5.4", name: "GPT-5.4", thinkingLevels: ["low", "medium", "high"] }],
      },
    ],
  },
};

function startApp(bootstrap: unknown) {
  return open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *conversations/*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "PATCH *": { status: 200, body: { ok: true } },
      "PUT *": { status: 200, body: { ok: true } },
      "POST *": { status: 200, body: { ok: true } },
    },
  });
}

test("renders 待接入模型 instead of Auto on empty catalog and opens Settings models with AddProviderSheet", async () => {
  const app = await startApp(EMPTY_BOOTSTRAP);
  await app.waitFor("model-picker-trigger");

  expect(app.texts()).toContain("待接入模型");
  expect(app.texts()).not.toContain("Auto");
  expect(app.texts()).not.toContain("自动路由");
  expect(app.accessibility("model-picker-trigger")?.label).toBe("待接入模型");

  await app.press("model-picker-trigger");
  expect(app.shows("model-picker-browser")).toBe(false);
  await app.waitFor("models-split-card");
  await app.waitFor("provider-sheet");
  expect(app.shows("provider-choice-api")).toBe(true);
});

test("re-opens AddProviderSheet when clicking 待接入模型 again after closing the sheet", async () => {
  const app = await startApp(EMPTY_BOOTSTRAP);
  await app.waitFor("model-picker-trigger");
  await app.press("model-picker-trigger");
  await app.waitFor("provider-sheet");

  await app.press("provider-sheet-close");
  await app.waitUntil(() => !app.shows("provider-sheet"));

  await app.press("model-picker-trigger");
  await app.waitFor("provider-sheet");
});

test("preserves normal model picker behavior once a usable model provider exists", async () => {
  const app = await startApp(CONFIGURED_BOOTSTRAP);
  await app.waitFor("model-picker-trigger");

  expect(app.texts()).toContain("Claude Sonnet 4.6");
  expect(app.texts()).not.toContain("待接入模型");

  await app.press("model-picker-trigger");
  await app.waitFor("model-picker-browser");
  await app.waitFor("model-picker-search");
  expect(app.shows("provider-sheet")).toBe(false);

  await app.press("model-provider-openai");
  await app.waitFor("model-option-gpt-5.4");
  await app.press("model-option-gpt-5.4");
  await app.waitFor("text:GPT-5.4");
});

test("shows 接入模型 instead of 未选择 in Settings default model row on empty catalog and opens AddProviderSheet", async () => {
  const app = await startApp(EMPTY_BOOTSTRAP);
  await app.waitFor("model-picker-trigger");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  await app.waitFor("route-model");

  expect(app.texts()).toContain("接入模型");
  expect(app.texts()).not.toContain("未选择");
  expect(app.accessibility("route-model")?.label).toBe("接入模型");

  await app.press("route-model");
  await app.waitFor("provider-sheet");
  expect(app.shows("default-model-picker")).toBe(false);
});
