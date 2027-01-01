import { expect, type OpenOptions, test, type StubResponse } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

type Network = Exclude<OpenOptions["network"], undefined | string>;

const NOW = Date.now();
const HOUR = 3_600_000;
const UPDATE_URL =
  "https://github.com/organizations/acme-org/settings/installations/777/permissions/update";

const PREVIEW_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" width="640" height="360">
  <rect width="640" height="360" fill="#ffffff"/>
  <rect x="40" y="36" width="560" height="56" rx="12" fill="#f4f4f5"/>
  <text x="68" y="72" font-size="22" font-family="sans-serif" fill="#d97706">CodeBuddy quota test banner</text>
  <rect x="40" y="128" width="560" height="190" rx="16" fill="#fafafa" stroke="#e4e4e7" stroke-width="2"/>
  <text x="68" y="176" font-size="18" font-family="sans-serif" fill="#18181b">White high-contrast image behind translucent glass overlay</text>
  <rect x="68" y="210" width="220" height="44" rx="10" fill="#18181b"/>
  <text x="108" y="238" font-size="16" font-family="sans-serif" fill="#ffffff">Sample Action</text>
</svg>`;

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

function buildCodeBuddyModels() {
  const models: Array<{ id: string; name: string; free?: boolean; runnable: boolean }> = [
    { id: "hy4.1-flash", name: "Hy4.1 flash", free: true, runnable: false },
    { id: "hy4", name: "Hy4", runnable: false },
  ];
  const extras = [
    "deepseek-v4.1-flash",
    "glm-5.3-flash",
    "minimax-m4",
    "qwen4-max",
    "minimax-m4-highspeed",
    "kimi-k3-turbo",
    "hunyuan-turbos",
    "hunyuan-t1",
    "step-3",
    "doubao-seed",
    "glm-5.2",
    "deepseek-r2",
    "qwen3.5-coder",
    "codestral-25",
    "llama-4-scout",
    "llama-4-maverick",
    "mistral-large",
    "command-a",
    "phi-5-mini",
    "nemotron-ultra",
    "granite-4",
  ];
  for (const id of extras) {
    models.push({ id, name: id, runnable: true });
  }
  return models;
}

function makeBootstrap() {
  return {
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
    githubLogin: "octocat",
    projects: [{ id: "p1", name: "cairn", icon: "cloud", color: "rose", baseBranch: "main" }],
    chiefThreads: [{ id: "coord-1", projectId: null, title: "cairn" }],
    coordinatorChief: {
      threadId: "coord-1",
      chief: {
        conversationId: "coord-1",
        context: { tokens: 42800, contextWindow: 200000 },
        conversationModel: {
          choice: {
            provider: "antigravity",
            modelId: "gemini-pro-orchestrator-neon",
            thinkingLevel: "high",
          },
        },
      },
    },
    routingSettings: {
      rules: [
        {
          use: "coordinator",
          provider: "antigravity",
          modelId: "gemini-pro-orchestrator-neon",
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
          runtime: "antigravity",
          provider: "antigravity",
          providerLabel: "Antigravity",
          installed: true,
          runnable: true,
          hostname: "Mac mini",
          machineId: "m1",
          models: [
            {
              id: "gemini-pro-orchestrator-neon",
              name: "Orchestrator (Neon)",
              thinkingLevels: ["low", "medium", "high"],
              runnable: true,
            },
            {
              id: "claude-sonnet-5-5",
              name: "Claude Sonnet 5.5",
              thinkingLevels: ["low", "medium", "high"],
              runnable: true,
            },
          ],
        },
        {
          runtime: "codebuddy",
          provider: "codebuddy",
          providerLabel: "CodeBuddy",
          installed: true,
          runnable: true,
          hostname: "Mac mini",
          machineId: "m1",
          models: buildCodeBuddyModels(),
        },
      ],
    },
    machines: [
      {
        id: "m1",
        name: "Mac mini",
        online: true,
        capabilities: {
          osPlatform: "darwin",
          arch: "arm64",
          accounts: {
            antigravity: {
              activeAccountId: "acct-ag",
              canSignIn: true,
              accounts: [
                { id: "acct-ag", label: "xmon", identity: "xmon@example.com", state: "signed-in", paused: false },
              ],
            },
            codebuddy: {
              activeAccountId: "acct-cb",
              canSignIn: true,
              accounts: [
                {
                  id: "acct-cb",
                  label: "xmon",
                  identity: "xmon",
                  plan: "标准版",
                  state: "signed-in",
                  paused: false,
                  hostLogin: true,
                  usage: {
                    updatedAt: NOW,
                    windows: [
                      {
                        name: "每月",
                        usedPercent: 11.9,
                        resetsAt: new Date(NOW + 6 * 24 * HOUR + 10 * HOUR).toISOString(),
                      },
                    ],
                  },
                  modelHolds: {
                    "hy4.1-flash": { limitedUntil: NOW + 12 * HOUR, heldAt: NOW },
                    hy4: { limitedUntil: NOW + 12 * HOUR, heldAt: NOW },
                  },
                },
              ],
            },
          },
        },
      },
    ],
    todos: [
      {
        id: "t-cb",
        title: "排查配额与图标问题",
        projectId: "p1",
        phase: "waiting",
        seqNum: 108,
        oarSessionId: "sess-cb",
        execution: { runtime: "codebuddy", modelId: "hy4.1-flash", machineId: "m1" },
      },
    ],
  };
}

function makeNetwork(state: { refreshCalls: number; connectionCalls: number }): Network {
  return {
    "GET *api/bootstrap": { status: 200, body: makeBootstrap() },
    "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
    "GET *api/conversations/*/stream*": sse(),
    "GET *api/conversations/*/messages*": {
      status: 200,
      body: {
        messages: [
          {
            id: "m1",
            role: "user",
            content: "帮我查看这张截图并核对深色背景适配",
            createdAt: NOW - 60_000,
            attachments: [
              { id: "att-1", fileName: "screenshot-preview.png", mimeType: "image/png", sizeBytes: 4200 },
            ],
          },
          {
            id: "m2",
            role: "assistant",
            content:
              "收到，已加载截图。点击图片即可在深色预览层验证弹层与输入框对比度。\n\n![screenshot-preview.png](attachment:team-demo/att-1.png)",
            createdAt: NOW - 30_000,
          },
        ],
      },
    },
    "GET *api/attachments/*att-1*": {
      status: 200,
      headers: { "content-type": "image/svg+xml" },
      body: PREVIEW_SVG,
    },
    "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
    "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    "GET *api/oar/sessions/sess-cb": {
      status: 200,
      body: {
        session: {
          id: "sess-cb",
          runtime: "codebuddy",
          status: "rate_limited",
          machineId: "m1",
          account: { vendor: "codebuddy", accountId: "acct-cb" },
        },
      },
    },
    "GET *api/oar/sessions/sess-cb/model": {
      status: 200,
      body: { effective: { provider: "codebuddy", modelId: "hy4.1-flash" } },
    },
    "GET *api/oar/sessions/sess-cb/records*": {
      status: 200,
      body: {
        records: [
          {
            sessionId: "sess-cb",
            globalSeq: 1,
            oarSeq: 1,
            runEpoch: 1,
            at: NOW - 50_000,
            kind: "tool",
            payload: {
              stage: "started",
              callId: "c1",
              tool: "read_file",
              input: { path: "packages/shared/src/models/runner-accounts.ts" },
            },
          },
          {
            sessionId: "sess-cb",
            globalSeq: 2,
            oarSeq: 2,
            runEpoch: 1,
            at: NOW - 49_000,
            kind: "tool",
            payload: {
              stage: "ended",
              callId: "c1",
              tool: "read_file",
              result: "ok",
              output: "ok",
            },
          },
          {
            sessionId: "sess-cb",
            globalSeq: 3,
            oarSeq: 3,
            runEpoch: 1,
            at: NOW - 40_000,
            kind: "error",
            payload: {
              event: "turn_ended",
              failure: "quota",
              status: 429,
              provider: "codebuddy",
              model: "hy4.1-flash",
              reason: "Quota exceeded: 429 您的使用量已超出频率限制，将在 2027-01-02 00:03:00 UTC+8 重置",
            },
          },
        ],
        summary: { subagentPaths: [] },
        latestGlobalSeq: 3,
      },
    },
    "GET *data/composio/toolkits.json": { status: 200, body: { toolkits: [] } },
    "GET *api/teams/*/mcp-connectors": {
      status: 200,
      body: {
        connectors: [
          { id: "conn-gh", slug: "github", label: "GitHub", transport: "http", status: "connected" },
        ],
      },
    },
    "GET *api/teams/*/github/connection*": (req) => {
      state.connectionCalls += 1;
      if (req.url.includes("refresh=1")) {
        state.refreshCalls += 1;
        if (state.refreshCalls >= 2) {
          return { status: 200, body: { connected: true, login: "octocat" } };
        }
      }
      return {
        status: 200,
        body: {
          connected: true,
          login: "octocat",
          missingPermissions: ["actions:read", "checks:read", "statuses:read"],
          updatePermissionsUrl: UPDATE_URL,
        },
      };
    },
    "GET *api/events*": sse(),
    "GET *api/oar/sessions/*/events*": sse(),
    "GET *api/conversations/*/context-breakdown*": {
      status: 200,
      body: { totalTokens: 42800, contextWindow: 200000, categories: [] },
    },
  };
}

test("Light mode Settings verifies CodeBuddy per-model availability and GitHub permissions polling", async () => {
  setLocale("zh-CN");
  const state = { refreshCalls: 0, connectionCalls: 0 };
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    localeSettings: { languages: ["zh-CN"] },
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
    },
    network: makeNetwork(state),
  });

  await app.waitFor("composer-input");
  await app.wait(300);

  // 2. Settings -> Models -> CodeBuddy (only 2 unavailable)
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-models");
  await app.press("settings-nav-models");
  await app.waitFor("source-codebuddy");
  await app.press("source-codebuddy");
  await app.wait(350);
  await captureStep(app, "02-light-settings-codebuddy-models", { label: "设置页仅2个模型不可用" });

  // 3. Settings -> Apps -> GitHub permissions pending -> polling -> granted
  await app.press("settings-nav-apps");
  await app.waitFor("github-update-permissions-btn");
  await app.wait(250);
  await captureStep(app, "03-light-github-perms-before", { label: "GitHub缺少权限初始态" });
  await app.press("github-update-permissions-btn");
  await app.waitFor("github-permissions-pending");
  await app.wait(300);
  await captureStep(app, "04-light-github-perms-pending", { label: "点击后显示等待授权中与取消按钮" });
  await app.waitUntil(() => state.refreshCalls >= 2 && !app.shows("github-permissions-pending"), {
    timeout: 12_000,
  });
  expect(app.shows("github-update-permissions-btn")).toBe(false);
  await app.wait(350);
  await captureStep(app, "05-light-github-perms-done", { label: "轮询检测授权完成并自动更新" });
});

test("Light mode workspace verifies ModelPicker CodeBuddy, icon SSOT, small chevrons, and MediaViewer glass contrast", async () => {
  setLocale("zh-CN");
  const state = { refreshCalls: 0, connectionCalls: 0 };
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    localeSettings: { languages: ["zh-CN"] },
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
    },
    network: makeNetwork(state),
  });

  await app.waitFor("composer-input");
  await app.wait(300);

  // 1. Model Picker shows CodeBuddy with 21 available + 2 unavailable & colored trigger icon
  await app.press("model-picker-trigger");
  await app.waitFor("model-provider-codebuddy");
  await app.press("model-provider-codebuddy");
  await app.waitFor("model-option-deepseek-v4.1-flash");
  await app.wait(350);
  await captureStep(app, "01-light-model-picker-codebuddy", { label: "模型面板显示CodeBuddy与模型级不可用" });
  await app.keyboard.press("escape");
  await app.wait(250);

  // 4. CodeBuddy worker task: CodeBuddy icon on divider & limit bar, no Sign in button, small chevron
  await app.waitFor("排查配额与图标问题");
  await app.press("排查配额与图标问题");
  await app.waitFor("task-account-limit-notice");
  expect(app.shows("task-account-limit-login")).toBe(false);
  await app.wait(350);
  await captureStep(app, "06-light-codebuddy-limit-and-chevron", { label: "CodeBuddy图标单一真源与小号箭头" });

  // 5. Return to Coordinator & open MediaViewer with StageCoordinatorPortal tail + ContextRing + ModelPicker
  await app.press("nav-coordinator");
  await app.waitFor("message-image-att-1");
  await app.press("message-image-att-1");
  await app.waitFor("media-viewer");
  await app.waitFor("stage-portal-compact-btn");
  await app.press("stage-portal-compact-btn");
  await app.waitFor("stage-portal-composer");
  await app.waitFor("stage-portal-history-btn");
  await app.press("stage-portal-history-btn");
  await app.waitFor("stage-portal-tail-popover");
  await app.wait(350);
  await captureStep(app, "07-light-media-viewer-portal", { label: "浅色模式下深色看图层的浮层与输入框对比度" });

  await app.waitFor("stage-model-picker-trigger");
  await app.press("stage-model-picker-trigger");
  await app.waitFor("stage-model-picker-browser");
  await app.wait(350);
  await captureStep(app, "08-light-media-viewer-model-picker", { label: "深色看图层上模型面板可读性" });
  await app.keyboard.press("escape");
});

test("Dark mode verifies MediaViewer StageCoordinatorPortal and ModelPicker contrast", async () => {
  setLocale("zh-CN");
  const state = { refreshCalls: 0, connectionCalls: 0 };
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 1280,
    height: 820,
    localeSettings: { languages: ["zh-CN"] },
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "dark",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
    },
    network: makeNetwork(state),
  });

  await app.waitFor("message-image-att-1");
  await app.press("message-image-att-1");
  await app.waitFor("media-viewer");
  await app.waitFor("stage-portal-compact-btn");
  await app.press("stage-portal-compact-btn");
  await app.waitFor("stage-portal-composer");
  await app.waitFor("stage-portal-history-btn");
  await app.press("stage-portal-history-btn");
  await app.waitFor("stage-portal-tail-popover");
  await app.wait(350);
  await captureStep(app, "09-dark-media-viewer-portal", { label: "深色模式下看图层浮层与输入框对比度" });
});
