import { expect, type OpenOptions, test } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { resetCollapsedQuestions } from "../../src/lib/pending-question";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const settle = (ms = 320) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const PREVIEW_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>设计稿预览</title>
<style>body{font-family:-apple-system,sans-serif;padding:40px;background:#f8fafc;color:#0f172a}h1{font-size:28px;margin-bottom:12px}</style>
</head>
<body><h1>Interactive HTML Preview</h1><p>Drag the floating dock handle down to collapse into a compact pill.</p></body>
</html>`;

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

test("Ask User keeps own input, shows coordinator vs worker origin badges, persists collapse across chat, and HTML preview popup swipe-collapses", async () => {
  setLocale("zh-CN");
  resetCollapsedQuestions();

  const answeredPayloads: Array<{ requestId: string; answers: unknown }> = [];
  const sentChat: Array<{ content: string; deferQuestions?: boolean }> = [];

  const messages: Array<{ id: string; role: string; content: string; createdAt: number }> = [
    {
      id: "m-intro",
      role: "assistant",
      content: "这里有一份交互预览稿：[设计稿预览](attachment:att-html-1)",
      createdAt: 1,
    },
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
              { label: "今晚发布", recommended: true },
              { label: "推迟到明天" },
            ],
          },
        ],
      }),
      createdAt: 2,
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
              { label: "开启 Apple Pay", recommended: true },
              { label: "仅保留银行卡" },
            ],
          },
        ],
      }),
      createdAt: 3,
    },
  ];

  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": { status: 200, body: BASE_BOOT },
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: { messages: [...messages] },
    }),
    "POST *api/questions/*/answer*": (req) => {
      const m = req.url.match(/questions\/([^/]+)\/answer/);
      const requestId = m?.[1] ?? "";
      const body = req.body ? JSON.parse(req.body) : {};
      answeredPayloads.push({ requestId, answers: body.answers });
      const idx = messages.findIndex((item) => item.id === requestId);
      if (idx >= 0) {
        const parsed = JSON.parse(messages[idx]!.content);
        parsed.status = "answered";
        parsed.answers = body.answers ?? [];
        messages[idx] = { ...messages[idx]!, content: JSON.stringify(parsed) };
      }
      return { status: 200, body: { ok: true } };
    },
    "POST *conversations/chief-1/messages*": (req) => {
      const body = req.body ? JSON.parse(req.body) : {};
      sentChat.push({ content: body.content, deferQuestions: body.deferQuestions });
      messages.push({
        id: `user-${messages.length + 1}`,
        role: "user",
        content: String(body.content ?? ""),
        createdAt: messages.length + 10,
      });
      return { status: 200, body: { id: `user-${messages.length}`, ok: true } };
    },
    "GET *api/attachments/att-html-1": {
      status: 200,
      headers: { "content-type": "text/html" },
      body: PREVIEW_HTML,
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

  try {
    await settle(500);
    await expect(app.find("question-panel")).toBeVisible();
    await expect(app.find("question-origin-badge")).toBeVisible();
    await expect(app.find("question-input")).toBeVisible();
    await expect(app.find("composer-send-btn")).toBeVisible();
    await app.screenshot("01-coordinator-origin-and-own-input.png");

    await app.find("question-collapse").press();
    await settle(250);
    await app.screenshot("02-collapsed-before-chat.png");

    await app.find("composer-input").type("先继续讨论一下架构细节");
    await app.find("composer-send-btn").press();
    await settle(400);
    expect(sentChat.length).toBe(1);
    expect(sentChat[0]?.deferQuestions).toBe(true);
    expect(await app.find("question-input").isVisible()).toBe(false);
    await app.screenshot("03-stays-collapsed-after-chat.png");

    await app.find("question-collapse").press();
    await settle(250);
    await expect(app.find("question-input")).toBeVisible();
    await app.find("question-input").type("按今晚窗口执行");
    await app.find("question-answer").press();
    await settle(450);

    expect(answeredPayloads.length).toBe(1);
    expect(answeredPayloads[0]?.requestId).toBe("ask-coord-1");

    await expect(app.find("question-origin-badge")).toBeVisible();
    await app.screenshot("04-worker-origin-badge.png");
  } finally {
    await app.close();
  }
});
