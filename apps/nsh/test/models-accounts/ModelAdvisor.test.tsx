import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

function buildAdvisorBootstrap() {
  const resetsAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Ian", email: "ian@example.com", locale: "zh-CN" },
    projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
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
                        usedPercent: 22,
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
                  label: "豆包 Coding Plan",
                  identity: "doubao-pro",
                  state: "signed-in",
                  plan: "Pro",
                  usage: {
                    updatedAt: Date.now(),
                    windows: [
                      {
                        id: "5h",
                        durationMs: 18_000_000,
                        usedPercent: 30,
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
      models: [
        {
          provider: "antigravity",
          modelId: "gemini-pro-orchestrator-neon",
          thinkingLevel: null,
          roleNote: "手写备注：重大任务优先让它拆解",
          roleNoteSource: "manual",
        },
        {
          provider: "acp:doubao",
          modelId: "person-deepseek-v4-1-flash-261017",
          thinkingLevel: "medium",
          roleNote: "后端核心实现与 Bug 排查",
          roleNoteSource: "auto",
        },
      ],
      updatedAt: 200,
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
            { id: "claude-opus-5-5", name: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "high" },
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
            { id: "person-deepseek-v4-1-flash-261017", name: "DeepSeek V4.1", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" },
            { id: "person-kimi-k3-2-flash", name: "Kimi K3.2 Flash", thinkingLevels: ["medium", "high"], thinkingDefault: "high" },
            { id: "person-glm-5", name: "GLM-5", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" },
            { id: "person-qwen3-coder", name: "Qwen3 Coder", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "low" },
            { id: "doubao-seed-code", name: "豆包 Seed Code", thinkingLevels: ["low", "medium", "high"], thinkingDefault: "medium" },
            { id: "person-mimo-v2", name: "MiMo V2", thinkingLevels: ["low", "medium"], thinkingDefault: "low" },
          ],
        },
      ],
    },
    providers: { providers: [] },
  };
}

test("walks through native model advisor, hover profile card, and favorite team auto-pair", async () => {
  const bootstrap = buildAdvisorBootstrap();
  let currentTopModels = bootstrap.topModels;
  const savedHistory: Array<Array<{ modelId?: string; roleNote?: string; roleNoteSource?: string }>> = [];
  let nextUpdatedAt = 201;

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
        body: {
          ...bootstrap,
          topModels: currentTopModels,
        },
      }),
      "GET *conversations/c1/messages*": {
        status: 200,
        body: {
          messages: [
            {
              id: "m1",
              role: "assistant",
              text: "准备好开始了吗？不确定选哪个模型时，可以打开右下角选模器点「智能选模」。",
              createdAt: Date.now() - 60_000,
            },
          ],
        },
      },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "PUT *api/teams/team-demo/top-models": (req: { body?: string | null }) => {
        const body = JSON.parse(req.body ?? "{}") as {
          models?: Array<{
            provider: string;
            modelId: string;
            thinkingLevel: string | null;
            roleNote?: string;
            roleNoteSource?: "auto" | "manual";
          }>;
        };
        const models = body.models ?? [];
        savedHistory.push(models);
        currentTopModels = {
          models: models as typeof bootstrap.topModels.models,
          updatedAt: nextUpdatedAt,
        };
        nextUpdatedAt += 1;
        return {
          status: 200,
          body: currentTopModels,
        };
      },
      "PUT *api/teams/team-demo/chief/threads/c1/model": {
        status: 200,
        body: { ok: true },
      },
      "PUT *api/oar/sessions/*/model": {
        status: 200,
        body: { applied: "now" },
      },
      "PATCH *conversations/c1/model*": {
        status: 200,
        body: { ok: true },
      },
      "PUT *conversations/c1/model*": {
        status: 200,
        body: { ok: true },
      },
    },
  });

  await app.waitFor("Cairn");
  await app.waitFor("model-picker-trigger");
  await app.press("model-picker-trigger");
  await app.waitFor("model-picker-browser");
  await app.waitFor("id:model-provider-acp:doubao");
  await app.press("id:model-provider-acp:doubao");
  await app.waitFor("model-option-person-deepseek-v4-1-flash-261017");

  const pickerTexts = app.texts().join(" ");
  expect(pickerTexts).toContain("逻辑代码");
  expect(pickerTexts).not.toMatch(/5h\s+\d+%|7d\s+\d+%/);
  await captureStep(app, "01-picker-doubao-browse", {
    label: "主对话选模器 · 豆包分组简短白话标签（无 5h/7d 百分比）",
    holdMs: 1200,
  });

  await app.hover("model-option-person-deepseek-v4-1-flash-261017");
  await app.waitFor("hover-model");
  await app.waitUntil(() => app.texts().some((line) => line.includes("内置画像")));
  const hoverTexts = app.texts().join(" ");
  expect(hoverTexts).toContain("擅长：");
  expect(hoverTexts).toContain("注意：");
  expect(hoverTexts).toContain("适合：");
  await captureStep(app, "02-picker-hover-profile", {
    label: "悬停豆包模型 · 原生 EntityHover 白话优缺点浮卡",
    holdMs: 1200,
  });

  await app.press("provider-tab-advisor");
  await app.waitFor("model-advisor-pane");
  await app.press("advisor-chip-ui");
  await app.waitFor("advisor-primary-card");
  await app.wait(250);
  await captureStep(app, "03-picker-advisor-single", {
    label: "选模器「智能选模」· 写前端 UI 单 Agent 推荐与透明依据",
    holdMs: 1200,
  });

  await app.press("advisor-strategy-budget");
  await app.wait(200);
  await app.press("advisor-strategy-balanced");
  await app.wait(200);
  await app.press("advisor-explain-toggle");
  await app.waitUntil(() => !app.shows("advisor-explain-body"));
  await app.press("advisor-explain-toggle");
  await app.waitFor("advisor-explain-body");

  await app.press("advisor-chip-multi");
  await app.waitFor("advisor-multi-roles");
  await app.waitFor("advisor-avoided-notice");
  await captureStep(app, "04-picker-advisor-multi", {
    label: "选模器「智能选模」· 多 Agent 4 角色协作与额度自动避让",
    holdMs: 1200,
  });

  await app.press("advisor-apply-planner");
  await app.waitUntil(() => !app.shows("model-picker-browser"));

  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.waitFor("favorite-models-group");
  await app.waitFor("favorite-models-auto-pair");
  await app.press("favorite-models-auto-pair");
  await app.waitFor("favorite-team-preset-sheet");
  await app.waitFor("team-preset-manual-notice");
  await app.waitFor("team-preset-avoided-notice");
  await app.press("team-goal-saver");
  await app.wait(200);
  await app.press("team-goal-balanced");
  await app.wait(200);
  await captureStep(app.window("settings"), "05-settings-auto-pair-sheet", {
    label: "设置页常用模型 · 一键配队预览（保留手写备注 + 避让低额度）",
    holdMs: 1200,
  });

  await app.press("favorite-team-preset-sheet-confirm");
  await app.waitUntil(() => savedHistory.length === 1);
  await app.waitFor("favorite-models-undo-pair");
  const savedArr = savedHistory[0]!;
  expect(savedArr.length).toBe(4);
  const keptManual = savedArr.find((m) => m.modelId === "gemini-pro-orchestrator-neon");
  expect(keptManual?.roleNote).toBe("手写备注：重大任务优先让它拆解");
  expect(keptManual?.roleNoteSource).toBe("manual");
  await captureStep(app.window("settings"), "06-settings-auto-pair-applied", {
    label: "设置页常用模型 · 一键采纳后结果与撤回入口",
    holdMs: 1200,
  });

  await app.press("favorite-models-undo-pair");
  await app.waitUntil(() => savedHistory.length === 2);
  const restoredArr = savedHistory[1]!;
  expect(restoredArr.length).toBe(2);
  const restoredManual = restoredArr.find((m) => m.modelId === "gemini-pro-orchestrator-neon");
  expect(restoredManual?.roleNote).toBe("手写备注：重大任务优先让它拆解");
  expect(restoredManual?.roleNoteSource).toBe("manual");
});
