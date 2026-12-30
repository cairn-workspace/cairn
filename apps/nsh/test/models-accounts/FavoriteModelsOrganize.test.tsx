import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

type TopModel = {
  provider: string;
  modelId: string;
  thinkingLevel: string | null;
  roleNote?: string | null;
  roleNoteSource?: "auto" | "manual";
};

function buildBootstrap(topModels: TopModel[], updatedAt = 100) {
  const resetsAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Ian", email: "ian@example.com", locale: "zh-CN" },
    projects: [{ id: "p1", name: "产品调研与日常办公", color: "#5e6ad2", icon: "code" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    todos: [],
    machines: [
      {
        id: "m-mac",
        name: "Mac Studio",
        kind: "local",
        online: true,
        capabilities: {
          osPlatform: "darwin",
          computerName: "Mac Studio",
          accounts: {
            antigravity: {
              activeAccountId: "ag-1",
              accounts: [
                {
                  id: "ag-1",
                  label: "Personal Pro",
                  identity: "ian@example.com",
                  state: "signed-in",
                  plan: "Pro",
                  usage: {
                    updatedAt: Date.now(),
                    windows: [
                      {
                        id: "gemini-5h",
                        durationMs: 18_000_000,
                        usedPercent: 20,
                        resetsAt,
                        scope: { kind: "models", name: "Gemini models" },
                      },
                      {
                        id: "3p-5h",
                        durationMs: 18_000_000,
                        usedPercent: 92,
                        resetsAt,
                        scope: { kind: "models", name: "Claude and GPT models" },
                      },
                    ],
                  },
                },
              ],
              canSignIn: true,
            },
            doubao: {
              activeAccountId: "db-1",
              accounts: [
                {
                  id: "db-1",
                  label: "豆包订阅",
                  identity: "doubao-pro",
                  state: "signed-in",
                  plan: "Pro",
                  usage: {
                    updatedAt: Date.now(),
                    windows: [
                      {
                        id: "5h",
                        durationMs: 18_000_000,
                        usedPercent: 28,
                        resetsAt,
                        scope: { kind: "account" },
                      },
                    ],
                  },
                },
              ],
              canSignIn: true,
            },
          },
        },
      },
    ],
    topModels: {
      models: topModels,
      updatedAt,
    },
    routingSettings: {
      rules: [
        {
          use: "coordinator",
          provider: "antigravity",
          modelId: "gemini-pro-orchestrator-neon",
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
          runtime: "antigravity",
          provider: "antigravity",
          providerLabel: "Antigravity",
          installed: true,
          runnable: true,
          hostname: "Mac Studio",
          machineId: "m-mac",
          models: [
            { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", thinkingLevels: [], thinkingUnsettable: true },
            { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" },
            { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" },
          ],
        },
        {
          runtime: "acp",
          provider: "acp:doubao",
          providerLabel: "豆包",
          installed: true,
          runnable: true,
          hostname: "Mac Studio",
          machineId: "m-mac",
          models: [
            { id: "person-kimi-k3-2-flash", name: "Kimi K3.2 Flash", thinkingLevels: ["medium", "high"], thinkingDefault: "high" },
            { id: "person-deepseek-v4-1-flash-261017", name: "DeepSeek V4.1", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" },
            { id: "person-glm-5", name: "GLM-5", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" },
            { id: "doubao-seed-code", name: "豆包 Seed Code", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" },
          ],
        },
      ],
    },
    providers: { providers: [] },
  };
}

const INITIAL_FAVORITES: TopModel[] = [
  {
    provider: "antigravity",
    modelId: "gemini-pro-orchestrator-neon",
    thinkingLevel: null,
    roleNote: "重要事情先让它拆解规划",
    roleNoteSource: "manual",
  },
  {
    provider: "acp:doubao",
    modelId: "person-deepseek-v4-1-flash-261017",
    thinkingLevel: "medium",
    roleNote: "日常分析与排查",
    roleNoteSource: "auto",
  },
];

const ORGANIZED_FAVORITES: TopModel[] = [
  {
    provider: "antigravity",
    modelId: "gemini-pro-orchestrator-neon",
    thinkingLevel: null,
    roleNote: "重要事情先让它拆解规划",
    roleNoteSource: "manual",
  },
  {
    provider: "acp:doubao",
    modelId: "person-kimi-k3-2-flash",
    thinkingLevel: null,
    roleNote: "长文档阅读、会议纪要与资料整理",
    roleNoteSource: "auto",
  },
  {
    provider: "acp:doubao",
    modelId: "person-deepseek-v4-1-flash-261017",
    thinkingLevel: "medium",
    roleNote: "逻辑分析、方案推演与技术问题",
    roleNoteSource: "auto",
  },
  {
    provider: "antigravity",
    modelId: "gemini-3.8-flash",
    thinkingLevel: null,
    roleNote: "日常快速问答、润色与轻量任务",
    roleNoteSource: "auto",
  },
];

test("pins Favorites inside Accounts & Models rail, runs AI organize with Toast undo, and keeps picker clean", async () => {
  let currentModels: TopModel[] = INITIAL_FAVORITES;
  let currentUpdatedAt = 100;
  let organizeCalls = 0;
  const putPayloads: TopModel[][] = [];

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1200,
    height: 800,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.APPEARANCE]: "light",
    },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: buildBootstrap(currentModels, currentUpdatedAt),
      }),
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "POST *api/teams/team-demo/top-models/organize": () => {
        organizeCalls += 1;
        const previousModels = currentModels;
        currentModels = ORGANIZED_FAVORITES;
        currentUpdatedAt += 1;
        return {
          status: 200,
          body: {
            models: ORGANIZED_FAVORITES,
            updatedAt: currentUpdatedAt,
            previousModels,
          },
        };
      },
      "PUT *api/teams/team-demo/top-models": (req: { body?: string | null }) => {
        const parsed = JSON.parse(req.body ?? "{}") as { models?: TopModel[] };
        const models = parsed.models ?? [];
        putPayloads.push(models);
        currentModels = models;
        currentUpdatedAt += 1;
        return {
          status: 200,
          body: {
            models: currentModels,
            updatedAt: currentUpdatedAt,
          },
        };
      },
    },
  });

  await app.waitFor("产品调研与日常办公");
  await app.waitFor("model-picker-trigger");
  await app.press("model-picker-trigger");
  await app.waitFor("model-picker-browser");
  await app.waitFor("id:model-provider-acp:doubao");
  await app.press("id:model-provider-acp:doubao");
  await app.waitFor("model-option-person-deepseek-v4-1-flash-261017");
  expect(app.shows("provider-tab-advisor")).toBe(false);
  const pickerTexts = app.texts().join(" ");
  expect(pickerTexts).not.toContain("逻辑代码");
  expect(pickerTexts).not.toContain("长文调研");
  expect(pickerTexts).not.toContain("前端视觉");
  expect(pickerTexts).not.toMatch(/5h\s+\d+%|7d\s+\d+%/);
  await app.wait(250);
  await captureStep(app, "01-picker-clean", {
    label: "主对话选模器回归清爽原生 · 无杂乱短标签、无复杂选模面板",
    holdMs: 1200,
  });
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("model-picker-browser"));

  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  await app.waitFor("source-favorites");
  await app.waitFor("favorite-models-group");
  await app.waitFor("favorite-models-organize");
  expect(app.shows("favorite-models-undo-pair")).toBe(false);
  expect(app.shows("favorite-models-auto-pair")).toBe(false);
  await app.wait(250);
  await captureStep(app.window("settings"), "02-settings-favorites-pinned", {
    label: "设置页「账号与模型」左栏置顶常用 + 低调智能整理（无独立卡片、无常驻撤回）",
    holdMs: 1200,
  });

  await app.press("favorite-models-organize");
  await app.waitUntil(() => organizeCalls === 1);
  await app.waitFor("favorite-model-row-person-kimi-k3-2-flash");
  await app.waitFor("favorite-models-organize-undo");
  await app.wait(250);
  await captureStep(app.window("settings"), "03-settings-favorites-organized-toast", {
    label: "直点智能整理生效 · 顶部 Toast 瞬时「撤回」",
    holdMs: 1200,
  });

  await app.press("favorite-models-organize-undo");
  await app.waitUntil(() => putPayloads.length === 1);
  await app.waitUntil(() => !app.shows("favorite-model-row-person-kimi-k3-2-flash"));
  expect(putPayloads[0]?.length).toBe(2);
  expect(putPayloads[0]?.[0]?.roleNote).toBe("重要事情先让它拆解规划");
  await app.wait(250);
  await captureStep(app.window("settings"), "04-settings-favorites-undone", {
    label: "点击 Toast 撤回 · 精确恢复原有 2 条常用模型与手写备注",
    holdMs: 1200,
  });
});

test("shows calm empty state CTA in pinned Favorites and organizes directly on click", async () => {
  let currentModels: TopModel[] = [];
  let currentUpdatedAt = 50;

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1200,
    height: 800,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.APPEARANCE]: "light",
    },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: buildBootstrap(currentModels, currentUpdatedAt),
      }),
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "POST *api/teams/team-demo/top-models/organize": () => {
        currentModels = ORGANIZED_FAVORITES;
        currentUpdatedAt += 1;
        return {
          status: 200,
          body: {
            models: ORGANIZED_FAVORITES,
            updatedAt: currentUpdatedAt,
            previousModels: [],
          },
        };
      },
    },
  });

  await app.waitFor("产品调研与日常办公");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  await app.waitFor("source-favorites");
  await app.press("source-favorites");
  await app.waitFor("favorite-models-empty");
  await app.waitFor("favorite-models-organize");
  await app.wait(250);
  await captureStep(app.window("settings"), "05-settings-favorites-empty-cta", {
    label: "常用为空 · 置顶页签内展示克制空态与「帮我挑选常用模型」",
    holdMs: 1200,
  });

  await app.press("favorite-models-organize");
  await app.waitFor("favorite-model-row-person-kimi-k3-2-flash");
  await app.waitFor("favorite-models-organize-undo");
});
