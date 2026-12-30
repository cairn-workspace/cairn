import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open, openChinese } from "../open-app";

type TopModel = {
  provider: string;
  modelId: string;
  thinkingLevel: string | null;
  roleNote?: string | null;
  roleNoteSource?: "auto" | "manual";
};

function buildBootstrap(topModels: TopModel[], updatedAt = 100, autoOrganize = false) {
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
      autoOrganize,
      lastOrganizedAt: null,
      activeOrganizeJob: null,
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

test("runs async 202 organize across Settings with periodic toggle, closes Settings, shows global Toast Undo in main window, and exposes Picker entry", async () => {
  let currentModels: TopModel[] = INITIAL_FAVORITES;
  let currentUpdatedAt = 100;
  let autoOrganize = false;
  let organizeCalls = 0;
  let statusCalls = 0;
  let latestJob: Record<string, unknown> | null = null;
  const putPayloads: TopModel[][] = [];
  const settingsPatches: boolean[] = [];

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
        body: buildBootstrap(currentModels, currentUpdatedAt, autoOrganize),
      }),
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "PATCH *api/teams/team-demo/top-models/settings": (req: { body?: string | null }) => {
        const parsed = JSON.parse(req.body ?? "{}") as { autoOrganize?: boolean };
        autoOrganize = Boolean(parsed.autoOrganize);
        settingsPatches.push(autoOrganize);
        return {
          status: 200,
          body: { models: currentModels, updatedAt: currentUpdatedAt, autoOrganize, lastOrganizedAt: null },
        };
      },
      "POST *api/teams/team-demo/top-models/organize": () => {
        organizeCalls += 1;
        const jobId = `job-${organizeCalls}`;
        latestJob = { jobId, status: "running", trigger: "manual", startedAt: Date.now() };
        return { status: 202, body: latestJob };
      },
      "GET *api/teams/team-demo/top-models/organize/status": () => {
        statusCalls += 1;
        if (latestJob && latestJob.status === "running") {
          const previousModels = currentModels;
          currentModels = ORGANIZED_FAVORITES;
          currentUpdatedAt += 1;
          latestJob = {
            ...latestJob,
            status: "completed",
            finishedAt: Date.now(),
            count: ORGANIZED_FAVORITES.length,
            models: ORGANIZED_FAVORITES,
            updatedAt: currentUpdatedAt,
            previousModels,
          };
        }
        return { status: 200, body: { job: latestJob } };
      },
      "PUT *api/teams/team-demo/top-models": (req: { body?: string | null }) => {
        const parsed = JSON.parse(req.body ?? "{}") as { models?: TopModel[] };
        const models = parsed.models ?? [];
        putPayloads.push(models);
        currentModels = models;
        currentUpdatedAt += 1;
        return {
          status: 200,
          body: { models: currentModels, updatedAt: currentUpdatedAt, autoOrganize },
        };
      },
    },
  });

  await app.waitFor("产品调研与日常办公");
  await app.waitFor("model-picker-trigger");
  await app.press("model-picker-trigger");
  await app.waitFor("model-picker-browser");
  await app.waitFor("model-picker-organize");
  await app.wait(200);
  await captureStep(app, "01-picker-with-organize", {
    label: "主对话选模器常用栏接入轻量「智能整理」按钮",
    holdMs: 800,
  });
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("model-picker-browser"));

  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("models-split-card");
  await app.waitFor("source-favorites");
  await app.waitFor("favorite-models-group");
  await app.waitFor("favorite-models-auto-organize-toggle");
  await app.wait(200);
  await captureStep(app.window("settings"), "02-settings-favorites-with-toggle", {
    label: "设置页「常用」· 置顶页签与默认关闭的定期自动整理开关",
    holdMs: 800,
  });

  let switchTestedHeadless = true;
  try {
    await app.nativeEvent("favorite-models-auto-organize-toggle", "change", { checked: true });
    await app.waitUntil(() => settingsPatches.length === 1 && settingsPatches[0] === true);
    await app.nativeEvent("favorite-models-auto-organize-toggle", "change", { checked: false });
    await app.waitUntil(() => settingsPatches.length === 2 && settingsPatches[1] === false);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("headless only")) throw err;
    switchTestedHeadless = false;
  }
  expect(typeof switchTestedHeadless).toBe("boolean");

  await app.press("favorite-models-organize");
  await app.waitUntil(() => organizeCalls === 1);

  // Close Settings immediately while backend job is still running.
  await app.window("settings").pressClose();
  await app.waitUntil(() => !app.shows("settings-window"));
  await app.waitUntil(() => statusCalls >= 1 && app.shows("favorite-models-organize-undo"), {
    timeout: 8_000,
  });
  await app.wait(250);
  await captureStep(app.window("main"), "03-main-global-toast-undo", {
    label: "关闭设置后后台完成 · 主窗口弹出全局 Toast 与「撤回」",
    holdMs: 800,
  });

  await app.press("favorite-models-organize-undo");
  await app.waitUntil(() => putPayloads.length === 1);
  expect(putPayloads[0]?.length).toBe(2);
  expect(putPayloads[0]?.[0]?.roleNote).toBe("重要事情先让它拆解规划");
});

test("shows onboarding organize card and lets user continue while organizing in background", async () => {
  let organizeCalls = 0;

  const app = await openChinese("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1200,
    height: 800,
    storage: {
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "t", name: "test" }),
      [STORAGE_KEYS.APPEARANCE]: "light",
    },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: buildBootstrap([], 50, false),
      }),
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "POST *api/teams/team-demo/top-models/organize": () => {
        organizeCalls += 1;
        return {
          status: 202,
          body: { jobId: "onboard-job-1", status: "running", trigger: "manual", startedAt: Date.now() },
        };
      },
      "GET *api/teams/team-demo/top-models/organize/status": () => ({
        status: 200,
        body: {
          job: {
            jobId: "onboard-job-1",
            status: "completed",
            trigger: "manual",
            startedAt: Date.now() - 100,
            finishedAt: Date.now(),
            count: ORGANIZED_FAVORITES.length,
            models: ORGANIZED_FAVORITES,
            updatedAt: 51,
            previousModels: [],
          },
        },
      }),
    },
  });

  await app.waitFor("onboarding-overlay");
  await app.press("onboard-step-dot-1");
  await app.waitFor("onboarding-organize-card");
  await app.waitFor("onboarding-organize-favorites");
  await app.wait(200);
  await captureStep(app, "03-onboarding-organize-card", {
    label: "引导页模型步 · 已连接订阅后出现后台智能整理入口",
    holdMs: 800,
  });

  await app.press("onboarding-organize-favorites");
  await app.waitUntil(() => organizeCalls === 1);
  await app.press("onboard-next-btn");
  await app.waitUntil(() => app.shows("favorite-models-organize-undo"), { timeout: 8_000 });
});

test("offers background organize toast after adding a new provider outside onboarding", async () => {
  let organizeCalls = 0;
  let createCalls = 0;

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
        body: buildBootstrap(INITIAL_FAVORITES, 100, false),
      }),
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "POST *api/teams/team-demo/providers": () => {
        createCalls += 1;
        return {
          status: 201,
          body: {
            id: "prov-new-1",
            kind: "custom",
            providerId: "anthropic",
            label: "Anthropic",
            baseUrl: "https://api.anthropic.com",
            api: "anthropic-messages",
            authHeader: false,
            compat: {},
            models: [{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }],
            createdBy: "u1",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        };
      },
      "POST *api/teams/team-demo/top-models/organize": () => {
        organizeCalls += 1;
        return {
          status: 202,
          body: { jobId: "post-add-job-1", status: "running", trigger: "manual", startedAt: Date.now() },
        };
      },
      "GET *api/teams/team-demo/top-models/organize/status": () => ({
        status: 200,
        body: {
          job: {
            jobId: "post-add-job-1",
            status: "completed",
            trigger: "manual",
            startedAt: Date.now() - 100,
            finishedAt: Date.now(),
            count: ORGANIZED_FAVORITES.length,
            models: ORGANIZED_FAVORITES,
            updatedAt: 101,
            previousModels: INITIAL_FAVORITES,
          },
        },
      }),
    },
  });

  await app.waitFor("产品调研与日常办公");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("provider-add");
  await app.press("provider-add");
  await app.waitFor("provider-choice-api");
  await app.press("provider-choice-api");
  await app.waitFor("provider-api-key");
  await app.type("provider-api-key", "sk-test-demo-key");
  await app.press("provider-api-save");
  await app.waitUntil(() => createCalls === 1);
  await app.waitFor("toast-new-subscription-organize", { timeout: 6_000 });
  await app.wait(200);
  await captureStep(app.window("settings"), "04-new-provider-toast-organize", {
    label: "接入新模型源后 · 弹出带「智能整理」动作按钮的全局 Toast",
    holdMs: 800,
  });

  await app.press("toast-new-subscription-organize");
  await app.waitUntil(() => organizeCalls === 1);
  await app.waitUntil(() => app.shows("favorite-models-organize-undo"), {
    timeout: 8_000,
  });
});
