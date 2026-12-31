import { expect, type OpenOptions, test } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { resetCollapsedQuestions } from "../../src/lib/pending-question";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const settle = (ms = 320) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const BASE_BOOT = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", locale: "zh" },
  projects: [],
  todos: [
    {
      id: "todo-checkout",
      title: "Build payment checkout",
      projectId: null,
      section: "working",
      phase: "working",
      seqNum: 7,
      oarSessionId: "sess-checkout",
    },
  ],
  machines: [],
  chiefThreads: [{ id: "chief-1", projectId: null, title: "Coordinator" }],
  coordinatorChief: { threadId: "chief-1" },
};

test("Ask User keeps own input, shows coordinator vs worker origin badges, and persists collapse across chat", async () => {
  setLocale("zh-CN");
  resetCollapsedQuestions();

  const answeredPayloads: Array<{ requestId: string; answers: unknown }> = [];
  const sentChat: Array<{ content: string; deferQuestions?: boolean }> = [];

  const messages: Array<{ id: string; role: string; content: string; createdAt: number }> = [
    {
      id: "ask-coord-1",
      role: "assistant",
      content: JSON.stringify({
        kind: "ask_user_question",
        requestId: "ask-coord-1",
        status: "pending",
        answers: null,
        origin: { kind: "coordinator" },
        questions: [
          {
            header: "发布窗口",
            question: "总管确认：是否按今晚发布窗口推进？",
            options: [
              { label: "今晚发布", description: "沿用当前发布窗口并在测试通过后合并。", recommended: true },
              { label: "推迟到明天" },
            ],
          },
        ],
      }),
      createdAt: 1,
    },
    {
      id: "ask-worker-1",
      role: "assistant",
      content: JSON.stringify({
        kind: "ask_user_question",
        requestId: "ask-worker-1",
        status: "pending",
        answers: null,
        todoId: "todo-checkout",
        origin: { kind: "worker", todoId: "todo-checkout", title: "Build payment checkout" },
        questions: [
          {
            header: "支付通道",
            question: "Worker 询问：支付表单是否开启 Apple Pay？",
            options: [
              { label: "开启 Apple Pay", description: "在结账页启用 Apple Pay 快捷支付入口。", recommended: true },
              { label: "仅保留银行卡" },
            ],
          },
        ],
      }),
      createdAt: 2,
    },
  ];

  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": { status: 200, body: BASE_BOOT },
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: { messages: [...messages] },
    }),
    "POST *questions/*/answer*": (req) => {
      const m = req.url.match(/questions\/([^/]+)\/answer/);
      const requestId = m?.[1] ?? "";
      const body = JSON.parse(String(req.body ?? "{}")) as { answers?: unknown };
      answeredPayloads.push({ requestId, answers: body.answers });
      const idx = messages.findIndex((item) => item.id === requestId);
      if (idx >= 0) {
        const parsed = JSON.parse(messages[idx]!.content) as Record<string, unknown>;
        parsed.status = "answered";
        parsed.answers = body.answers ?? [];
        messages[idx] = { ...messages[idx]!, content: JSON.stringify(parsed) };
        return { status: 200, body: parsed };
      }
      return { status: 200, body: { ok: true } };
    },
    "POST *conversations/chief-1/messages*": (req) => {
      const body = JSON.parse(String(req.body ?? "{}")) as { content?: string; deferQuestions?: boolean };
      sentChat.push({ content: String(body.content ?? ""), deferQuestions: body.deferQuestions });
      const msg = {
        id: `user-${messages.length + 1}`,
        role: "user",
        content: String(body.content ?? ""),
        createdAt: messages.length + 10,
      };
      messages.push(msg);
      return { status: 200, body: { thread: { id: "chief-1", projectId: null }, message: msg } };
    },
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });

  await app.waitFor("question-panel");
  expect(app.shows("question-origin-badge")).toBe(false);
  expect(app.texts().join(" ")).toContain("需要你回答");
  await app.waitFor("question-input");
  expect(app.shows("composer-mode-hint")).toBe(false);
  expect(app.shows("composer-send-btn")).toBe(false);
  await app.keyboard.press("tab");
  await app.waitFor("composer-input");
  expect(app.shows("composer-send-btn") || app.shows("composer-talk-btn")).toBe(true);
  const tuckedBox = app.layout("question-panel")!;
  const composerBox = app.layout("composer-bar")!;
  expect(tuckedBox.width).toBeLessThan(composerBox.width * 0.65);
  await app.keyboard.press("tab");
  await app.waitFor("question-input");
  await settle();
  await app.screenshot("dist/nsh-screenshots/01-coordinator-origin-and-own-input.png").catch(() => undefined);

  await app.press("question-collapse");
  await app.waitUntil(() => !app.shows("question-input"));
  await settle();
  await app.screenshot("dist/nsh-screenshots/02-collapsed-before-chat.png").catch(() => undefined);

  await app.type("composer-input", "先继续讨论一下架构细节");
  await app.waitFor("composer-send-btn");
  await app.press("composer-send-btn");
  await app.waitUntil(() => sentChat.length === 1);
  expect(sentChat[0]?.deferQuestions).toBe(true);
  expect(app.shows("question-input")).toBe(false);
  await settle();
  await app.screenshot("dist/nsh-screenshots/03-stays-collapsed-after-chat.png").catch(() => undefined);

  await app.press("question-collapse");
  await app.waitFor("question-input");
  await app.type("question-input", "按今晚窗口执行");
  await app.press("question-answer");
  await app.waitUntil(() => answeredPayloads.length === 1);
  expect(answeredPayloads[0]?.requestId).toBe("ask-coord-1");

  await app.waitFor("question-open-task");
  expect(app.shows("question-origin-badge")).toBe(false);
  expect(app.shows("question-open-task >> sent-mention")).toBe(true);
  expect(app.texts().join(" ")).toContain("来自任务：");
  expect(app.texts().filter((s) => /^任务[：:]/.test(s.trim()))).toHaveLength(0);
  await settle();
  await app.screenshot("dist/nsh-screenshots/04-worker-origin-badge.png").catch(() => undefined);
});


test("Ask User collapsed state persists across app restart, keeps deferQuestions, and prunes on settle or remote answer", async () => {
  setLocale("zh-CN");
  resetCollapsedQuestions();

  const answeredPayloads: Array<{ requestId: string; answers: unknown }> = [];
  const sentChat: Array<{ content: string; deferQuestions?: boolean }> = [];
  const messages: Array<{ id: string; role: string; content: string; createdAt: number }> = [
    {
      id: "ask-persist-1",
      role: "assistant",
      content: JSON.stringify({
        kind: "ask_user_question",
        requestId: "ask-persist-1",
        status: "pending",
        answers: null,
        origin: { kind: "coordinator" },
        questions: [
          {
            header: "发布窗口",
            question: "总管确认：是否按今晚发布窗口推进？",
            options: [
              { label: "今晚发布", description: "沿用当前发布窗口并在测试通过后合并。", recommended: true },
              { label: "推迟到明天" },
            ],
          },
        ],
      }),
      createdAt: 1,
    },
  ];

  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": { status: 200, body: BASE_BOOT },
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: { messages: [...messages] },
    }),
    "POST *questions/*/answer*": (req) => {
      const m = req.url.match(/questions\/([^/]+)\/answer/);
      const requestId = m?.[1] ?? "";
      const body = JSON.parse(String(req.body ?? "{}")) as { answers?: unknown };
      answeredPayloads.push({ requestId, answers: body.answers });
      const idx = messages.findIndex((item) => item.id === requestId);
      if (idx >= 0) {
        const parsed = JSON.parse(messages[idx]!.content) as Record<string, unknown>;
        parsed.status = "answered";
        parsed.answers = body.answers ?? [];
        messages[idx] = { ...messages[idx]!, content: JSON.stringify(parsed) };
        return { status: 200, body: parsed };
      }
      return { status: 200, body: { ok: true } };
    },
    "POST *conversations/chief-1/messages*": (req) => {
      const body = JSON.parse(String(req.body ?? "{}")) as { content?: string; deferQuestions?: boolean };
      sentChat.push({ content: String(body.content ?? ""), deferQuestions: body.deferQuestions });
      const msg = {
        id: `user-${messages.length + 1}`,
        role: "user",
        content: String(body.content ?? ""),
        createdAt: messages.length + 10,
      };
      messages.push(msg);
      return { status: 200, body: { thread: { id: "chief-1", projectId: null }, message: msg } };
    },
  };

  const firstApp = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });

  await firstApp.waitFor("question-input");
  await firstApp.press("question-collapse");
  await firstApp.waitUntil(() => !firstApp.shows("question-input"));
  await firstApp.waitUntil(() => {
    const raw = firstApp.storage()[STORAGE_KEYS.COLLAPSED_QUESTIONS];
    return typeof raw === "string" && raw.includes("ask-persist-1");
  });
  const persistedRaw = firstApp.storage()[STORAGE_KEYS.COLLAPSED_QUESTIONS]!;

  resetCollapsedQuestions({ keepStorage: true });

  const relaunchedApp = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.COLLAPSED_QUESTIONS]: persistedRaw,
    },
    network,
  });

  await relaunchedApp.waitFor("question-panel");
  expect(relaunchedApp.shows("question-input")).toBe(false);
  await settle();
  await relaunchedApp.screenshot("dist/nsh-screenshots/05-persisted-collapsed-after-restart.png").catch(() => undefined);

  await relaunchedApp.type("composer-input", "重启后继续正常聊天");
  await relaunchedApp.waitFor("composer-send-btn");
  await relaunchedApp.press("composer-send-btn");
  await relaunchedApp.waitUntil(() => sentChat.length === 1);
  expect(sentChat[0]?.deferQuestions).toBe(true);
  expect(relaunchedApp.shows("question-input")).toBe(false);

  await relaunchedApp.press("question-collapse");
  await relaunchedApp.waitFor("question-input");
  await relaunchedApp.type("question-input", "确认发布");
  await relaunchedApp.press("question-answer");
  await relaunchedApp.waitUntil(() => answeredPayloads.length === 1);
  await relaunchedApp.waitUntil(() => !relaunchedApp.storage()[STORAGE_KEYS.COLLAPSED_QUESTIONS]);

  resetCollapsedQuestions({ keepStorage: true });
  const remoteSettledApp = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.COLLAPSED_QUESTIONS]: JSON.stringify(["ask-persist-1", "ask-removed-remotely"]),
    },
    network,
  });
  await remoteSettledApp.waitFor("composer-input");
  await remoteSettledApp.waitUntil(() => !remoteSettledApp.storage()[STORAGE_KEYS.COLLAPSED_QUESTIONS]);

  resetCollapsedQuestions({ keepStorage: true });
  const corruptStorageApp = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.COLLAPSED_QUESTIONS]: "{invalid-json",
    },
    network,
  });
  await corruptStorageApp.waitFor("composer-input");
});
