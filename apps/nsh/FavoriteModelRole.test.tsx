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
          tags: ["planning", "coding", "review"],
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
) {
  const app = await open("./App.tsx", {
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
            tags: ["planning", "coding", "review"],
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
        tags: ["planning", "coding", "review"],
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
    favoriteRoleBootstrap({
      topModels: [
        {
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          thinkingLevel: "high",
          roleNote: "Complex architecture & planning",
          tags: ["planning", "coding", "review"],
        },
        {
          provider: "openai",
          modelId: "gpt-5.4",
          thinkingLevel: null,
        },
      ],
    }),
    {
      "PUT *api/teams/team-demo/top-models": {
        status: 200,
        body: {
          models: [
            {
              provider: "anthropic",
              modelId: "claude-sonnet-4-6",
              thinkingLevel: "high",
              roleNote: "Complex architecture & planning",
              tags: ["planning", "coding", "review"],
            },
            {
              provider: "openai",
              modelId: "gpt-5.4",
              thinkingLevel: null,
              roleNote: "Fast lightweight edits",
              tags: ["fast", "edits"],
            },
          ],
          updatedAt: 101,
        },
      },
    },
  );

  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await app.waitFor("favorite-model-row-gpt-5.4");
  await app.waitFor("favorite-model-tag-claude-sonnet-4-6-planning");
  await app.waitFor("favorite-model-tag-claude-sonnet-4-6-coding");
  await app.waitFor("favorite-model-tags-more-claude-sonnet-4-6");
  await app.window("settings").screenshot("dist/nsh-screenshots/pr-7903-01-strip.png").catch(() => undefined);
  await pause(900);

  await app.press("favorite-model-edit-gpt-5.4");
  await app.waitFor("favorite-role-editor-gpt-5.4");
  await app.window("settings").screenshot("dist/nsh-screenshots/pr-7903-02-popover.png").catch(() => undefined);
  await pause(900);

  await app.type("favorite-role-tags-input-gpt-5.4", "fast, edits");
  await app.type("favorite-role-note-input-gpt-5.4", "Fast lightweight edits");
  await pause(500);
  await app.keyboard.press("enter");

  await app.waitFor("favorite-role-saved-gpt-5.4");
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
        tags: ["planning", "coding", "review"],
      },
      {
        provider: "openai",
        modelId: "gpt-5.4",
        thinkingLevel: null,
        roleNote: "Fast lightweight edits",
        tags: ["fast", "edits"],
      },
    ],
    updatedAt: 100,
  });
  await app.waitFor("favorite-model-tag-gpt-5.4-fast");
  await app.waitFor("favorite-model-tag-gpt-5.4-edits");
  await app.window("settings").screenshot("dist/nsh-screenshots/pr-7903-03-saved.png").catch(() => undefined);
  await pause(900);

  await app.press("favorite-model-tag-gpt-5.4-fast");
  await app.waitFor("favorite-role-editor-gpt-5.4");
  await pause(500);
  await app.press("favorite-role-cancel-gpt-5.4");
});

test("rolls back optimistic roleNote edit and shows inline error on 409 conflict", async () => {
  const app = await openSettingsModels(favoriteRoleBootstrap(), {
    "PUT *api/teams/team-demo/top-models": {
      status: 409,
      body: { error: "conflict" },
    },
  });

  await app.press("favorite-model-tag-claude-sonnet-4-6-planning");
  await app.waitFor("favorite-role-editor-claude-sonnet-4-6");
  await app.type("favorite-role-note-input-claude-sonnet-4-6", " conflicting");
  await app.press("favorite-role-save-claude-sonnet-4-6");

  await app.waitFor("favorite-role-error-claude-sonnet-4-6");
  await app.press("favorite-role-cancel-claude-sonnet-4-6");
  await app.waitFor("favorite-model-tag-claude-sonnet-4-6-planning");
});
