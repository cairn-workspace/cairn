import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

function modelSettingsBootstrap(options: {
  topModels?: { provider: string; modelId: string; thinkingLevel: string | null }[];
  topModelsUpdatedAt?: number | null;
  projectOverride?: { provider: string; modelId: string; thinkingLevel?: string | null } | null;
  defaultModel?: { provider: string; modelId: string; thinkingLevel: string | null };
  ruleIssues?: { use: string; reason: string }[];
} = {}) {
  const defaultModel = options.defaultModel ?? {
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
    thinkingLevel: null,
  };
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen" },
    projects: [
      {
        id: "p1",
        name: "Cairn",
        color: "#5e6ad2",
        icon: "code",
        ...(options.projectOverride !== undefined
          ? { modelOverrides: { coordinator: options.projectOverride } }
          : {}),
      },
      {
        id: "p-archived",
        name: "Old Repo",
        archivedAt: "2026-01-01T00:00:00Z",
        modelOverrides: { coordinator: { provider: "openai", modelId: "gpt-5.4" } },
      },
    ],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [],
    machines: [],
    topModels: {
      models: options.topModels ?? [],
      updatedAt: options.topModelsUpdatedAt ?? 100,
    },
    routingSettings: {
      rules: [
        {
          use: "coordinator",
          provider: defaultModel.provider,
          modelId: defaultModel.modelId,
          thinkingLevel: defaultModel.thinkingLevel,
          machineId: null,
          updatedAt: 50,
        },
      ],
      ruleIssues: options.ruleIssues ?? [],
    },
    modelSources: {
      sources: [
        {
          provider: "anthropic",
          providerLabel: "Anthropic",
          runnable: true,
          models: [
            { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thinkingLevels: ["low", "medium", "high"] },
            { id: "claude-legacy", name: "Claude Legacy", liveness: "dead" },
          ],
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
}

async function openModelSettings(
  bootstrap: ReturnType<typeof modelSettingsBootstrap>,
  extraNetwork: Record<string, { status: number; body: unknown }> = {},
) {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 800,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: bootstrap },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      ...extraNetwork,
    },
  });
  await app.waitFor("Cairn");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  return app;
}

test("toggles favorite model on and off and persists via PUT /top-models", async () => {
  const app = await openModelSettings(modelSettingsBootstrap(), {
    "PUT *api/teams/team-demo/top-models": {
      status: 200,
      body: {
        models: [{ provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: null }],
        updatedAt: 101,
      },
    },
  });

  await app.waitFor("model-favorite-claude-sonnet-4-6");
  await app.press("model-favorite-claude-sonnet-4-6");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "PUT" && r.url.includes("/api/teams/team-demo/top-models")),
  );
  const putReq = app
    .requests()
    .find((r) => r.method === "PUT" && r.url.includes("/api/teams/team-demo/top-models"));
  expect(JSON.parse(putReq?.body ?? "{}")).toEqual({
    models: [{ provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: null }],
    updatedAt: 100,
  });

  await app.press("route-model");
  await app.waitFor("provider-tab-favorites");
  await app.press("route-model");

  await app.press("model-favorite-claude-sonnet-4-6");
  await app.waitUntil(
    () =>
      app.requests().filter((r) => r.method === "PUT" && r.url.includes("/api/teams/team-demo/top-models")).length === 2,
  );
  const secondPut = app
    .requests()
    .filter((r) => r.method === "PUT" && r.url.includes("/api/teams/team-demo/top-models"))[1];
  expect(JSON.parse(secondPut?.body ?? "{}")).toEqual({
    models: [],
    updatedAt: 101,
  });
});

test("displays active project model overrides and resets override via PATCH /api/projects/:id", async () => {
  const app = await openModelSettings(
    modelSettingsBootstrap({
      projectOverride: { provider: "openai", modelId: "gpt-5.4", thinkingLevel: "high" },
    }),
    {
      "PATCH *api/projects/p1": {
        status: 200,
        body: { id: "p1", name: "Cairn", modelOverrides: { coordinator: null } },
      },
    },
  );

  await app.waitFor("project-model-overrides");
  expect(app.texts().join(" ")).toContain("Cairn");
  expect(app.texts().join(" ")).toContain("GPT-5.4");
  expect(app.texts().join(" ")).not.toContain("Old Repo");

  await app.press("project-model-reset-p1");
  await app.waitUntil(() => app.requests().some((r) => r.method === "PATCH" && r.url.includes("/api/projects/p1")));
  const patchReq = app.requests().find((r) => r.method === "PATCH" && r.url.includes("/api/projects/p1"));
  expect(JSON.parse(patchReq?.body ?? "{}")).toEqual({ modelOverrides: { coordinator: null } });
  await app.waitUntil(() => !app.shows("project-model-overrides"));
});

test("shows one-click switch action when default model is unavailable and switches to available model", async () => {
  const app = await openModelSettings(
    modelSettingsBootstrap({
      defaultModel: { provider: "anthropic", modelId: "claude-legacy", thinkingLevel: null },
      ruleIssues: [{ use: "coordinator", reason: "model_unavailable" }],
      topModels: [{ provider: "openai", modelId: "gpt-5.4", thinkingLevel: null }],
    }),
    {
      "PATCH *api/teams/team-demo/routing-rules/coordinator": {
        status: 200,
        body: {
          use: "coordinator",
          provider: "openai",
          modelId: "gpt-5.4",
          thinkingLevel: null,
          machineId: null,
          updatedAt: 51,
        },
      },
    },
  );

  await app.waitFor("route-model-switch-fallback");
  expect(app.texts().join(" ")).toContain("GPT-5.4");

  await app.press("route-model-switch-fallback");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "PATCH" && r.url.includes("/routing-rules/coordinator")),
  );
  const patchReq = app
    .requests()
    .find((r) => r.method === "PATCH" && r.url.includes("/routing-rules/coordinator"));
  expect(JSON.parse(patchReq?.body ?? "{}")).toMatchObject({
    provider: "openai",
    modelId: "gpt-5.4",
  });
  await app.waitUntil(() => !app.shows("route-model-switch-fallback"));
});

test("shows one-click switch banner inside ModelPickerControl when selected model is unavailable", async () => {
  const app = await openModelSettings(
    modelSettingsBootstrap({
      defaultModel: { provider: "anthropic", modelId: "claude-legacy", thinkingLevel: null },
    }),
    {
      "PATCH *api/teams/team-demo/routing-rules/coordinator": {
        status: 200,
        body: {
          use: "coordinator",
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          thinkingLevel: null,
          machineId: null,
          updatedAt: 51,
        },
      },
    },
  );

  await app.press("route-model");
  await app.waitFor("model-picker-switch-fallback");
  await app.press("model-picker-switch-fallback");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "PATCH" && r.url.includes("/routing-rules/coordinator")),
  );
  const patchReq = app
    .requests()
    .find((r) => r.method === "PATCH" && r.url.includes("/routing-rules/coordinator"));
  expect(JSON.parse(patchReq?.body ?? "{}")).toMatchObject({
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
  });
});

test("reverts favorite toggle and shows toast when PUT /top-models fails", async () => {
  const app = await openModelSettings(modelSettingsBootstrap(), {
    "PUT *api/teams/team-demo/top-models": {
      status: 500,
      body: { error: "save failed" },
    },
  });

  await app.press("model-favorite-claude-sonnet-4-6");
  await app.waitFor("常用模型没有保存，请检查连接后再试");
  await app.press("route-model");
  await app.waitFor("default-model-picker");
  expect(app.shows("provider-tab-favorites")).toBe(false);
});

test("keeps project model override and shows toast when PATCH /api/projects/:id fails", async () => {
  const app = await openModelSettings(
    modelSettingsBootstrap({
      projectOverride: { provider: "openai", modelId: "gpt-5.4" },
    }),
    {
      "PATCH *api/projects/p1": {
        status: 500,
        body: { error: "reset failed" },
      },
    },
  );

  await app.waitFor("project-model-reset-p1");
  await app.press("project-model-reset-p1");
  await app.waitFor("重置项目模型失败，请检查连接后再试");
  expect(app.shows("project-model-overrides")).toBe(true);
});

test("the picker's star adds a model to 常用 without choosing it, one after another", async () => {
  const app = await openModelSettings(modelSettingsBootstrap(), {
    "PUT *api/teams/team-demo/top-models": {
      status: 200,
      body: {
        models: [{ provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: null }],
        updatedAt: 101,
      },
    },
  });
  const saves = () => app.requests().filter((r) => r.method === "PUT" && r.url.includes("/top-models"));

  await app.press("route-model");
  await app.type("model-picker-search", "4");
  await app.waitFor("model-star-gpt-5.4");
  await app.press("model-star-claude-sonnet-4-6");
  await app.press("model-star-gpt-5.4");
  await app.waitUntil(() => saves().length === 2);
  expect(JSON.parse(saves()[1]?.body ?? "{}")).toEqual({
    models: [
      { provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: null },
      { provider: "openai", modelId: "gpt-5.4", thinkingLevel: null },
    ],
    updatedAt: 101,
  });
  expect(app.shows("default-model-picker")).toBe(true);
});

test("a model unstarred in 常用 keeps its row until the list is left", async () => {
  const app = await openModelSettings(
    modelSettingsBootstrap({ topModels: [{ provider: "openai", modelId: "gpt-5.4", thinkingLevel: null }] }),
    { "PUT *api/teams/team-demo/top-models": { status: 200, body: { models: [], updatedAt: 101 } } },
  );
  await app.press("route-model");
  await app.press("provider-tab-favorites");
  await app.press("model-star-gpt-5.4");
  await app.waitUntil(() => app.requests().some((r) => r.method === "PUT"));
  await app.wait(300);
  expect(app.shows("model-option-gpt-5.4")).toBe(true);
  await app.press("model-provider-anthropic");
  await app.waitUntil(() => !app.shows("provider-tab-favorites"));
});
