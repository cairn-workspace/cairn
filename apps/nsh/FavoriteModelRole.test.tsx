import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

function favoriteRoleBootstrap(options: {
  topModels?: Array<{
    provider: string;
    modelId: string;
    thinkingLevel: string | null;
    roleNote?: string | null;
    tags?: string[];
  }>;
  topModelsUpdatedAt?: number | null;
} = {}) {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen" },
    projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [],
    machines: [],
    topModels: {
      models: options.topModels ?? [
        {
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          thinkingLevel: "high",
          roleNote: "Complex architecture & planning",
          tags: ["planning", "coding"],
        },
      ],
      updatedAt: options.topModelsUpdatedAt ?? 100,
    },
    routingSettings: {
      rules: [
        {
          use: "coordinator",
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          thinkingLevel: "high",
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
          models: [
            { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thinkingLevels: ["low", "medium", "high"] },
          ],
        },
        {
          provider: "openai",
          providerLabel: "OpenAI",
          runnable: true,
          models: [
            { id: "gpt-5.4", name: "GPT-5.4", thinkingLevels: ["low", "medium", "high"] },
          ],
        },
      ],
    },
  };
}

async function openSettingsModels(
  bootstrap: ReturnType<typeof favoriteRoleBootstrap>,
  extraNetwork: Record<string, { status: number; body: unknown }> = {},
  locale?: "zh-CN" | "en-US",
) {
  const storage: Record<string, string> = { [STORAGE_KEYS.ONBOARDING_DONE]: "1" };
  if (locale) storage[STORAGE_KEYS.LOCALE] = locale;
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1200,
    height: 800,
    storage,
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
  await app.waitFor("favorite-models-group");
  return app;
}

test("starring another model preserves existing favorite roleNote and tags in PUT /top-models", async () => {
  const app = await openSettingsModels(favoriteRoleBootstrap(), {
    "PUT *api/teams/team-demo/top-models": {
      status: 200,
      body: {
        models: [
          {
            provider: "anthropic",
            modelId: "claude-sonnet-4-6",
            thinkingLevel: "high",
            roleNote: "Complex architecture & planning",
            tags: ["planning", "coding"],
          },
          {
            provider: "openai",
            modelId: "gpt-5.4",
            thinkingLevel: null,
          },
        ],
        updatedAt: 101,
      },
    },
  });

  await app.press("route-model");
  await app.type("model-picker-search", "gpt");
  await app.waitFor("model-star-gpt-5.4");
  await app.press("model-star-gpt-5.4");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "PUT" && r.url.includes("/api/teams/team-demo/top-models")),
  );
  const putReq = app
    .requests()
    .find((r) => r.method === "PUT" && r.url.includes("/api/teams/team-demo/top-models"));
  expect(JSON.parse(putReq?.body ?? "{}")).toEqual({
    models: [
      {
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
        thinkingLevel: "high",
        roleNote: "Complex architecture & planning",
        tags: ["planning", "coding"],
      },
      {
        provider: "openai",
        modelId: "gpt-5.4",
        thinkingLevel: null,
      },
    ],
    updatedAt: 100,
  });
});

test("edits favorite model roleNote and tags inline and captures screenshots", async () => {
  const app = await openSettingsModels(
    favoriteRoleBootstrap(),
    {
      "PUT *api/teams/team-demo/top-models": {
        status: 200,
        body: {
          models: [
            {
              provider: "anthropic",
              modelId: "claude-sonnet-4-6",
              thinkingLevel: "high",
              roleNote: "Fast lightweight edits",
              tags: ["fast", "edits"],
            },
          ],
          updatedAt: 101,
        },
      },
    },
    "zh-CN",
  );

  await app.waitFor("favorite-model-row-claude-sonnet-4-6");
  await app.window("settings").screenshot("dist/nsh-screenshots/pr-7863-01-preview-zh.png").catch(() => undefined);

  await app.press("favorite-model-edit-claude-sonnet-4-6");
  await app.waitFor("favorite-role-editor-claude-sonnet-4-6");
  await app.window("settings").screenshot("dist/nsh-screenshots/pr-7863-02-editing.png").catch(() => undefined);

  await app.type("favorite-role-note-input-claude-sonnet-4-6", "Fast lightweight edits", { replace: true });
  await app.type("favorite-role-tags-input-claude-sonnet-4-6", "fast, edits", { replace: true });
  await app.press("favorite-role-save-claude-sonnet-4-6");

  await app.waitFor("favorite-role-saved-claude-sonnet-4-6");
  const putReq = app
    .requests()
    .find((r) => r.method === "PUT" && r.url.includes("/api/teams/team-demo/top-models"));
  expect(JSON.parse(putReq?.body ?? "{}")).toEqual({
    models: [
      {
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
        thinkingLevel: "high",
        roleNote: "Fast lightweight edits",
        tags: ["fast", "edits"],
      },
    ],
    updatedAt: 100,
  });
  await app.waitFor("Fast lightweight edits");
  await app.waitFor("favorite-model-tag-claude-sonnet-4-6-fast");
  await app.window("settings").screenshot("dist/nsh-screenshots/pr-7863-03-saved.png").catch(() => undefined);
});

test("rolls back optimistic roleNote edit and shows inline error on 409 conflict", async () => {
  const app = await openSettingsModels(
    favoriteRoleBootstrap(),
    {
      "PUT *api/teams/team-demo/top-models": {
        status: 409,
        body: { error: "conflict" },
      },
    },
    "en-US",
  );

  await app.waitFor("Favorite models");
  await app.press("favorite-model-edit-claude-sonnet-4-6");
  await app.waitFor("favorite-role-editor-claude-sonnet-4-6");
  await app.type("favorite-role-note-input-claude-sonnet-4-6", "Conflicting update", { replace: true });
  await app.press("favorite-role-save-claude-sonnet-4-6");

  await app.waitFor("favorite-role-error-claude-sonnet-4-6");
  await app.press("favorite-role-cancel-claude-sonnet-4-6");
  await app.waitFor("Complex architecture & planning");
});
