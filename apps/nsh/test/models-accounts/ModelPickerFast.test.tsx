import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const start = (supportsFastMode?: true, thinking: object = { thinkingLevels: ["low", "high"] }) =>
  open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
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
                    ...thinking,
                    ...(supportsFastMode ? { supportsFastMode, serviceTierDetails: [{ id: "fast", label: "Fast" }] } : {}),
                  },
                ],
              },
            ],
          },
        },
      },
      "PATCH *routing-rules/coordinator": (request) => ({
        status: 200,
        body: { use: "coordinator", machineId: null, updatedAt: 2, ...JSON.parse(String(request.body)) },
      }),
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
    },
  });

async function openDefaultPicker(app: Awaited<ReturnType<typeof start>>) {
  await app.waitFor("cairn");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  await app.press("route-model");
  await app.waitFor("effort-rail");
}

test("a server that does not report fast mode gets no Fast control, whatever the model is called", async () => {
  const app = await start();
  await openDefaultPicker(app);
  expect(app.shows("model-picker-fast-toggle")).toBe(false);
});

test("a model the server reports as fast-capable offers Fast, and turning it on marks the trigger", async () => {
  const app = await start(true);
  await openDefaultPicker(app);
  await app.waitFor("model-picker-fast-toggle");
  expect(app.shows("model-fast-indicator")).toBe(false);
  await app.press("model-picker-fast-toggle");
  await app.waitFor("model-fast-indicator");
  const sent = app.requests().filter((r) => r.method === "PATCH").map((r) => JSON.parse(String(r.body)));
  expect(sent.map((body) => body.serviceTier)).toEqual(["fast"]);
  expect(app.texts().join(" ")).not.toMatch(/⚡|#\d{4}/);
});

const effortsOf = async (thinking: object) => {
  const app = await start(undefined, thinking);
  await openDefaultPicker(app);
  return app;
};

test("the level the runtime reports as its default is the one shown, with no extra choice beside it", async () => {
  const app = await effortsOf({ thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" });
  expect(app.shows("effort-option-default")).toBe(false);
  expect(app.accessibility("effort-option-medium")?.selected).toBe(true);
});

test("a runtime that names no default omits the fake default stop and selects a real effort stop", async () => {
  const app = await effortsOf({ thinkingLevels: ["low", "high"] });
  expect(app.shows("effort-option-default")).toBe(false);
  expect(app.shows("effort-option-low")).toBe(true);
  expect(app.shows("effort-option-high")).toBe(true);
  expect(app.accessibility("effort-option-high")?.selected).toBe(true);
  const label = app.accessibility("route-model")?.label ?? "";
  expect(label).not.toMatch(/默认|Default/);
  expect(label).toContain("High");
});

test("a runtime without high or medium falls back to the first real stop", async () => {
  const app = await effortsOf({ thinkingLevels: ["minimal", "xhigh"] });
  expect(app.shows("effort-option-default")).toBe(false);
  expect(app.accessibility("effort-option-minimal")?.selected).toBe(true);
  expect(app.accessibility("route-model")?.label ?? "").toContain("Minimal");
});

test("selecting a model from Favorites preserves effort metadata and default", async () => {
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
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          topModels: {
            models: [
              { provider: "openai", modelId: "gpt-6-sol", thinkingLevel: null },
              { provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: null },
            ],
            updatedAt: 1,
          },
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
                models: [{ id: "gpt-6-sol", name: "GPT-6 Sol", thinkingLevels: ["low", "high"] }],
              },
              {
                provider: "anthropic",
                providerLabel: "Anthropic",
                runnable: true,
                models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" }],
              },
            ],
          },
        },
      },
      "PATCH *routing-rules/coordinator": (request) => ({
        status: 200,
        body: { use: "coordinator", machineId: null, updatedAt: 2, ...JSON.parse(String(request.body)) },
      }),
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
    },
  });
  await openDefaultPicker(app);
  await app.press("provider-tab-favorites");
  await app.waitFor("model-option-claude-sonnet-4-6");
  await app.press("model-option-claude-sonnet-4-6");
  await app.waitUntil(() => app.requests().some((r) => r.method === "PATCH"));
  const body = JSON.parse(String(app.requests().find((r) => r.method === "PATCH")?.body));
  expect(body.thinkingLevel).toBe("medium");
  await app.waitUntil(() => !app.shows("effort-rail"));
  await app.press("route-model");
  await app.waitFor("effort-rail");
  expect(app.accessibility("effort-option-medium")?.selected).toBe(true);
  expect(app.accessibility("route-model")?.label ?? "").toContain("Medium");
});

test("modelMetaOf resolves provider aliases and case-insensitive provider keys", async () => {
  const { bootstrapData, modelMetaOf } = await import("../../src/store/app-store");
  bootstrapData.set({
    teamId: "team-demo",
    projects: [],
    todos: [],
    machines: [],
    modelSources: {
      sources: [
        {
          provider: "claude",
          providerLabel: "Claude",
          runnable: true,
          models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "high" }],
        },
        {
          provider: "openai",
          providerLabel: "OpenAI",
          runnable: true,
          models: [{ id: "gpt-5-codex", name: "GPT-5 Codex", thinkingLevels: ["low", "high"] }],
        },
        {
          provider: "google",
          providerLabel: "Google",
          runnable: true,
          models: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", thinkingLevels: ["low", "medium", "high"] }],
        },
      ],
    },
  } as never);
  expect(modelMetaOf({ provider: "claude-code", modelId: "claude-sonnet-4-6" })?.thinkingLevels).toEqual(["low", "medium", "high"]);
  expect(modelMetaOf({ provider: "anthropic", modelId: "claude-sonnet-4-6" })?.thinkingDefault).toBe("high");
  expect(modelMetaOf({ provider: "CLAUDE", modelId: "claude-sonnet-4-6" })?.modelId).toBe("claude-sonnet-4-6");
  expect(modelMetaOf({ provider: "codex", modelId: "gpt-5-codex" })?.thinkingLevels).toEqual(["low", "high"]);
  expect(modelMetaOf({ provider: "antigravity", modelId: "gemini-2.5-pro" })?.thinkingLevels).toEqual(["low", "medium", "high"]);
  expect(modelMetaOf({ provider: "unknown", modelId: "claude-sonnet-4-6" })).toBeNull();
});

test("chooseConversationModel auto-selects default effort when caller passes null", async () => {
  const { chooseConversationModel, bootstrapData, selectedModelChoice, selectedThinkingLevel } = await import("../../src/store/app-store");
  bootstrapData.set({
    teamId: "team-demo",
    user: { id: "u1", name: "Alex" },
    projects: [],
    todos: [],
    machines: [],
    chiefThreads: [],
    modelSources: {
      sources: [
        {
          provider: "openai",
          providerLabel: "OpenAI",
          runnable: true,
          models: [{ id: "gpt-5-codex", name: "GPT-5 Codex", thinkingLevels: ["low", "medium", "high"] }],
        },
      ],
    },
  } as never);
  await chooseConversationModel("openai", "gpt-5-codex", "GPT-5 Codex", null);
  expect(selectedModelChoice()?.thinkingLevel).toBe("high");
  expect(selectedThinkingLevel()).toBe("high");
});

test("a model without reported levels offers none", async () => {
  const app = await effortsOf({});
  expect(app.shows("effort-fixed")).toBe(true);
  expect(app.shows("effort-option-low")).toBe(false);
});
