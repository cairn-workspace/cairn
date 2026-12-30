import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

function favoriteRoleBootstrap(options: {
  topModels?: Array<{
    provider: string;
    modelId: string;
    thinkingLevel: string | null;
    roleNote?: string | null;
  }>;
  topModelsUpdatedAt?: number | null;
  extraSources?: Array<Record<string, unknown>>;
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
        ...(options.extraSources ?? []),
      ],
    },
  };
}

async function openSettingsModels(
  bootstrap: ReturnType<typeof favoriteRoleBootstrap>,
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
  await app.waitFor("favorite-models-group");
  return app;
}

test("starring another model preserves existing favorite roleNote without tags in PUT /top-models", async () => {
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

test("edits favorite model single-line roleNote inline without tags UI", async () => {
  const app = await openSettingsModels(
    favoriteRoleBootstrap({
      topModels: [
        {
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          thinkingLevel: "high",
          roleNote: "Complex architecture & planning",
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
            },
            {
              provider: "openai",
              modelId: "gpt-5.4",
              thinkingLevel: null,
              roleNote: "Fast lightweight edits",
            },
          ],
          updatedAt: 101,
        },
      },
    },
  );

  await app.waitFor("favorite-model-row-gpt-5.4");
  await app.waitFor("favorite-primary-badge-claude-sonnet-4-6");
  expect(app.shows("favorite-model-edit-gpt-5.4")).toBe(false);

  await app.press("favorite-model-note-gpt-5.4");
  await app.waitFor("favorite-role-editor-gpt-5.4");
  expect(app.shows("favorite-role-tags-input-gpt-5.4")).toBe(false);

  await app.type("favorite-role-note-input-gpt-5.4", "Fast lightweight edits");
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
      },
      {
        provider: "openai",
        modelId: "gpt-5.4",
        thinkingLevel: null,
        roleNote: "Fast lightweight edits",
      },
    ],
    updatedAt: 100,
  });
});

test("unifies unavailable favorites across Settings and ModelPicker and keeps unstarred row in Settings", async () => {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const bootstrap = favoriteRoleBootstrap({
    topModels: [
      {
        provider: "acp:doubao",
        modelId: "person-kimi-k3-2-flash",
        thinkingLevel: null,
        roleNote: "日常快速修改与默认主力",
      },
      {
        provider: "antigravity",
        modelId: "gemini-pro-orchestrator-neon",
        thinkingLevel: "high",
        roleNote: "复杂架构设计与重度排查",
      },
      {
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
        thinkingLevel: "high",
        roleNote: "精细编码与审查",
      },
    ],
    extraSources: [
      {
        provider: "antigravity",
        providerLabel: "Antigravity",
        runnable: true,
        models: [
          {
            id: "gemini-pro-orchestrator-neon",
            name: "Orchestrator (Neon)",
            thinkingLevels: ["low", "medium", "high"],
          },
        ],
      },
      {
        provider: "acp:doubao",
        providerLabel: "豆包",
        runnable: false,
        models: [{ id: "person-kimi-k3-2-flash", name: "Kimi K3.2 Flash" }],
      },
    ],
  });
  bootstrap.machines = [
    {
      id: "m-mac",
      name: "Mac Studio",
      online: true,
      capabilities: {
        accounts: {
          antigravity: {
            activeAccountId: "ag-1",
            accounts: [{ id: "ag-1", label: "demo@example.com", state: "signed-in", plan: "Pro" }],
          },
          doubao: {
            activeAccountId: "db-1",
            accounts: [{ id: "db-1", label: "doubao-user", state: "expired" }],
          },
        },
      },
    },
  ] as never[];

  const app = await openSettingsModels(bootstrap, {
    "PUT *api/teams/team-demo/top-models": {
      status: 200,
      body: {
        models: [
          {
            provider: "acp:doubao",
            modelId: "person-kimi-k3-2-flash",
            thinkingLevel: null,
            roleNote: "日常快速修改与默认主力",
          },
          {
            provider: "antigravity",
            modelId: "gemini-pro-orchestrator-neon",
            thinkingLevel: "high",
            roleNote: "复杂架构设计与重度排查",
          },
        ],
        updatedAt: 101,
      },
    },
  });

  await app.waitFor("favorite-model-row-person-kimi-k3-2-flash");
  await app.waitFor("favorite-model-unavailable-person-kimi-k3-2-flash");
  await app.waitFor("favorite-model-row-claude-sonnet-4-6");
  await pause(700);
  await app.window("settings").screenshot("dist/nsh-screenshots/pr-8019-01-settings-favorites.png").catch(() => undefined);

  await app.press("favorite-model-note-claude-sonnet-4-6");
  await app.waitFor("favorite-role-editor-claude-sonnet-4-6");
  await pause(600);
  await app.window("settings").screenshot("dist/nsh-screenshots/pr-8019-02-inline-edit.png").catch(() => undefined);
  await app.press("favorite-role-cancel-claude-sonnet-4-6");

  await app.press("route-model");
  await app.waitFor("default-model-picker");
  await app.waitFor("provider-tab-favorites");
  await app.press("provider-tab-favorites");
  await app.waitFor("model-option-person-kimi-k3-2-flash");
  await app.waitFor("model-unavailable-badge-person-kimi-k3-2-flash");
  await app.waitFor("model-option-claude-sonnet-4-6");
  await pause(800);
  await app.window("settings").screenshot("dist/nsh-screenshots/pr-8019-03-picker-unified.png").catch(() => undefined);

  await app.press("model-option-person-kimi-k3-2-flash");
  expect(app.shows("default-model-picker")).toBe(true);

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("default-model-picker"));

  await app.press("favorite-group-star-claude-sonnet-4-6");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "PUT" && r.url.includes("/api/teams/team-demo/top-models")),
  );
  await pause(700);
  expect(app.shows("favorite-model-row-claude-sonnet-4-6")).toBe(true);
  await app.window("settings").screenshot("dist/nsh-screenshots/pr-8019-04-unstar-kept.png").catch(() => undefined);
});

test("rolls back optimistic roleNote edit and shows Toast-only error on 409 conflict", async () => {
  const app = await openSettingsModels(favoriteRoleBootstrap(), {
    "PUT *api/teams/team-demo/top-models": {
      status: 409,
      body: { error: "conflict" },
    },
  });

  await app.press("favorite-model-note-claude-sonnet-4-6");
  await app.waitFor("favorite-role-editor-claude-sonnet-4-6");
  await app.type("favorite-role-note-input-claude-sonnet-4-6", " conflicting");
  await app.press("favorite-role-save-claude-sonnet-4-6");

  await app.waitFor("toast-banner");
  expect(app.count("favorite-role-error-claude-sonnet-4-6")).toBe(0);
  await app.press("favorite-role-cancel-claude-sonnet-4-6");
  await app.waitFor("favorite-model-note-claude-sonnet-4-6");
});
