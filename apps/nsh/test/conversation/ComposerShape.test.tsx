import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

const openComposerApp = (width: number, height = 820) =>
  open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width,
    height,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
          machines: [{ id: "m1", name: "Mac mini", online: true, capabilities: { osPlatform: "darwin" } }],
          todos: [
            {
              id: "t1",
              title: "修复登录跳转",
              projectId: "p1",
              section: "working",
              phase: "building",
              seqNum: 12,
              oarSessionId: "oar-t1",
              execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
            },
          ],
          chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
          coordinatorChief: {
            threadId: "coord-1",
            chief: {
              conversationId: "coord-1",
              context: { tokens: 39522, contextWindow: 200000 },
              conversationModel: {
                choice: { provider: "anthropic", modelId: "claude-sonnet-4-6", thinkingLevel: "high" },
              },
            },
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
                  {
                    id: "claude-sonnet-4-6",
                    name: "Claude Sonnet 4.6",
                    thinkingLevels: ["low", "medium", "high"],
                  },
                ],
              },
            ],
          },
        },
      },
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/conversations/*/stream*": sse(),
      "GET *api/conversations/*/messages*": {
        status: 200,
        body: {
          messages: [
            { id: "m1", role: "user", content: "帮我看看今天有哪些任务需要处理", createdAt: 1_790_000_001_000 },
            { id: "m2", role: "assistant", content: "目前没有阻塞任务，主线构建正常。", createdAt: 1_790_000_002_000 },
          ],
        },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-t1": {
        status: 200,
        body: { session: { id: "oar-t1", runtime: "claude", status: "running", queuedInputs: [] } },
      },
    } as never,
  });

test("wide composer starts as a 38px pill, expands on long single-line input without losing text, and collapses back", async () => {
  const app = await openComposerApp(1280);
  await app.waitFor("composer-input");
  await app.waitUntil(() => app.layout("composer-bar") !== null);

  expect(Math.round(app.layout("composer-bar")!.height)).toBe(38);

  const longText = "请帮我详细检查主输入框在宽屏和窄屏之间的自动切换逻辑以及语音按钮兼容性测试";
  await app.type("composer-input", longText);
  await app.waitUntil(() => (app.layout("composer-bar")?.height ?? 0) > 60);
  expect(app.value("composer-input")).toBe(longText);

  await app.clear("composer-input");
  await app.type("composer-input", "收到");
  await app.waitUntil(() => Math.round(app.layout("composer-bar")?.height ?? 0) === 38);
  expect(app.value("composer-input")).toBe("收到");
});

test("center pane transitions between 38px pill and two-row rectangle when window shrinks and grows", async () => {
  const app = await openComposerApp(1280);
  await app.waitFor("composer-input");
  await app.waitUntil(() => Math.round(app.layout("composer-bar")?.height ?? 0) === 38);

  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("right-panel");

  await app.setViewport(920, 820);
  await app.waitUntil(() => (app.layout("composer-bar")?.height ?? 0) > 60);

  await app.setViewport(1280, 820);
  await app.waitUntil(() => Math.round(app.layout("composer-bar")?.height ?? 0) === 38);
});
