import { expect, type OpenOptions, test } from "nsh/test";
import {
  composerDocText,
  composerTextDoc,
  hasMarkdownList,
  transformPastedComposerSlice,
} from "../../src/lib/composer-doc";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const PROTO_ATTACHMENT = {
  attachmentId: "att-proto",
  key: "team-demo/att-proto.html",
  label: "favorite-models-ui-prototype.html",
  ext: "html",
  mimeType: "text/html",
  seq: 1,
};

const THREE_QUESTIONS = [
  {
    header: "设计稿",
    question: "看过上方交互 UI 设计稿后，这版界面和交互是否符合你的预期？",
    options: [
      { label: "通过，按这版 UI 设计稿推进", recommended: true },
      { label: "需要微调 UI 设计稿" },
    ],
  },
  {
    header: "拆分粒度",
    question: "这 4 块改动跨前后端，你倾向按什么粒度拆分落地？",
    options: [
      { label: "按前后端拆 2 个 PR", recommended: true },
      { label: "单 PR 一次落地" },
    ],
  },
  {
    header: "补全对齐",
    question: "Worker 与总管输入框复用时，是否把 / 和 @ 补全一并对齐？",
    options: [
      { label: "一并对齐", recommended: true },
      { label: "本次不动" },
    ],
  },
];

const BOOT = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [],
  todos: [],
  machines: [],
  chiefThreads: [{ id: "chief-1", projectId: null }],
  coordinatorChief: { threadId: "chief-1" },
};

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 400));

test("late-bound attachment updates QuestionPanel in place and renders once in multi-question receipt", async () => {
  let card: Record<string, unknown> = {
    kind: "ask_user_question",
    requestId: "ask-proto",
    status: "pending",
    answers: null,
    questions: THREE_QUESTIONS,
    attachments: [],
  };
  const pendingFrames: string[] = [];
  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": { status: 200, body: BOOT },
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: {
        messages: [
          { id: "ask-proto", role: "assistant", content: JSON.stringify(card), createdAt: 1 },
        ],
      },
    }),
    "POST *api/auth/stream-ticket*": {
      status: 200,
      body: { ticket: "ticket-proto", testStreamPath: "/api/test-team-stream" },
    },
    "GET *api/test-team-stream*": () => {
      const next = pendingFrames.shift();
      return next !== undefined
        ? { status: 200, body: { frame: next, nextDelayMs: 30 } }
        : { status: 200, body: { empty: true, nextDelayMs: 50 } };
    },
    "GET *api/attachments/att-proto": {
      status: 200,
      headers: { "content-type": "text/html" },
      body: "<!doctype html><html><body><h1>Favorite Models</h1></body></html>",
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
  expect(app.shows("id:question-panel >> question-attachment-att-proto")).toBe(false);
  expect(app.shows("question-attachments")).toBe(false);
  await app.press("question-next");
  await app.waitUntil(() => app.shows("2 / 3"));

  // Server updates the same requestId with the HTML prototype attachment over the live stream.
  card = { ...card, attachments: [PROTO_ATTACHMENT] };
  pendingFrames.push(
    JSON.stringify({
      type: "conversation",
      conversationId: "chief-1",
      event: {
        type: "message",
        message: { id: "ask-proto", role: "assistant", content: JSON.stringify(card), createdAt: 1 },
      },
    }),
  );

  await app.waitFor("id:question-panel >> question-attachment-att-proto");
  expect(app.shows("2 / 3")).toBe(true);
  expect(app.shows("question-attachments")).toBe(false);
  const panelText = app.layout("id:question-panel >> question-text");
  const panelChip = app.layout("id:question-panel >> question-attachment-att-proto");
  expect(panelChip && panelText).toBeTruthy();
  expect(panelChip!.y >= panelText!.y - 2 && panelChip!.y + panelChip!.height <= panelText!.y + panelText!.height + 2).toBe(true);
  await app.waitFor("id:question-receipt-ask-proto >> question-attachment-att-proto");
  expect(app.count("id:question-receipt-ask-proto >> question-attachment-att-proto")).toBe(1);
  await settle();
  await app.screenshot("dist/nsh-screenshots/01-question-panel-attachment-synced.png").catch(() => undefined);
});

test("collapsing QuestionPanel switches composer back to normal dispatch with deferQuestions: true", async () => {
  let card: Record<string, unknown> = {
    kind: "ask_user_question",
    requestId: "ask-collapse",
    status: "pending",
    answers: null,
    questions: THREE_QUESTIONS,
    attachments: [PROTO_ATTACHMENT],
  };
  const sentMessages: Array<Record<string, unknown>> = [];
  const answerCalls: Array<Record<string, unknown>> = [];
  const cancelCalls: number[] = [];
  const pendingFrames: string[] = [];
  let bootstrapHits = 0;

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": () => {
        bootstrapHits += 1;
        return {
          status: 200,
          body: {
            ...BOOT,
            projects: [{ id: "proj-alt", name: "Other Project", icon: "folder" }],
            chiefThreads: [
              { id: "chief-1", projectId: null },
              { id: "chief-proj-alt", projectId: "proj-alt" },
            ],
            revision: bootstrapHits,
          },
        };
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *conversations/chief-1/messages*": () => ({
        status: 200,
        body: {
          messages: [
            { id: "ask-collapse", role: "assistant", content: JSON.stringify(card), createdAt: 1 },
            ...sentMessages.map((m, i) => ({
              id: `u-${i + 1}`,
              role: "user",
              content: String(m.content ?? ""),
              createdAt: 2 + i,
            })),
          ],
        },
      }),
      "GET *conversations/chief-proj-alt/messages*": {
        status: 200,
        body: { messages: [] },
      },
      "POST *api/auth/stream-ticket*": {
        status: 200,
        body: { ticket: "ticket-collapse", testStreamPath: "/api/test-collapse-stream" },
      },
      "GET *api/test-collapse-stream*": () => {
        const next = pendingFrames.shift();
        return next !== undefined
          ? { status: 200, body: { frame: next, nextDelayMs: 30 } }
          : { status: 200, body: { empty: true, nextDelayMs: 50 } };
      },
      "POST *conversations/chief-1/messages": (request) => {
        const body = JSON.parse(String(request.body ?? "{}")) as Record<string, unknown>;
        sentMessages.push(body);
        return {
          status: 200,
          body: {
            thread: { id: "chief-1", projectId: null },
            message: { id: `u-${sentMessages.length}`, role: "user", content: String(body.content ?? ""), createdAt: Date.now() },
          },
        };
      },
      "POST *questions/ask-collapse/answer": (request) => {
        const body = JSON.parse(String(request.body ?? "{}")) as Record<string, unknown>;
        answerCalls.push(body);
        card = { ...card, status: "answered", answers: body.answers };
        return { status: 200, body: card };
      },
      "POST *questions/ask-collapse/cancel": () => {
        cancelCalls.push(Date.now());
        card = { ...card, status: "cancelled" };
        return { status: 200, body: { ok: true } };
      },
    },
  });

  await app.waitFor("question-panel");
  await app.waitFor("question-answer");
  expect(app.shows("composer-send-btn")).toBe(false);

  // Collapse the question panel: composer switches back to normal send/talk + model picker.
  await app.press("question-collapse");
  await app.waitUntil(() => !app.shows("question-answer"));
  expect(app.shows("question-dismiss")).toBe(false);
  expect(app.shows("composer-send-btn") || app.shows("composer-talk-btn")).toBe(true);
  expect(app.shows("model-picker-trigger")).toBe(true);
  await settle();
  await app.screenshot("dist/nsh-screenshots/02-collapsed-normal-composer.png").catch(() => undefined);

  // Escape and digit keys must NOT dismiss or pick options while collapsed.
  await app.keyboard.press("Escape");
  await app.wait(120);
  expect(cancelCalls).toHaveLength(0);
  expect(answerCalls).toHaveLength(0);

  // Typing shows composer-send-btn and pressing Enter dispatches a normal message with deferQuestions: true.
  await app.type("composer-input", "先派发另一个任务");
  await app.waitFor("composer-send-btn");
  await app.keyboard.press("enter");
  await app.waitUntil(() => sentMessages.length === 1);
  expect(sentMessages[0]?.content).toBe("先派发另一个任务");
  expect(sentMessages[0]?.deferQuestions).toBe(true);
  expect(answerCalls).toHaveLength(0);
  expect(app.shows("question-panel")).toBe(true);
  expect(app.shows("question-answer")).toBe(false);

  // Simulated SSE/bootstrap refresh must NOT re-expand the collapsed question card.
  pendingFrames.push(
    JSON.stringify({ type: "bootstrap" }),
    JSON.stringify({
      type: "conversation",
      conversationId: "chief-1",
      event: {
        type: "message",
        message: { id: "ask-collapse", role: "assistant", content: JSON.stringify(card), createdAt: 1 },
      },
    }),
  );
  await app.wait(220);
  expect(app.shows("question-panel")).toBe(true);
  expect(app.shows("question-answer")).toBe(false);

  // Switching to another view and back to Coordinator must preserve collapsed state.
  await app.press("text:Other Project");
  await app.waitUntil(() => !app.shows("question-panel"));
  await app.press("nav-coordinator");
  await app.waitFor("question-panel");
  await app.wait(120);
  expect(app.shows("question-answer")).toBe(false);

  // Re-expanding restores answer controls and submits all three steps cleanly.
  await app.press("question-collapse");
  await app.waitFor("question-answer");
  expect(app.shows("composer-send-btn")).toBe(false);
  await app.press("question-option-1");
  await app.press("question-option-1");
  await app.press("question-option-1");
  await app.waitUntil(() => answerCalls.length === 1);
  expect((answerCalls[0]?.answers as unknown[]).length).toBe(3);
});

test("pasting Markdown lists into composer auto-renders list markers and Shift+Enter continues numbering", async () => {
  const sent: string[] = [];
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    clipboard: "1. alpha\n2. beta",
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOT },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *conversations/chief-1/messages*": { status: 200, body: { messages: [] } },
      "POST *conversations/chief-1/messages": (request) => {
        const body = JSON.parse(String(request.body ?? "{}")) as { content?: string };
        sent.push(String(body.content ?? ""));
        return {
          status: 200,
          body: {
            thread: { id: "chief-1", projectId: null },
            message: { id: `m-${sent.length}`, role: "user", content: String(body.content ?? ""), createdAt: Date.now() },
          },
        };
      },
    },
  });

  await app.waitFor("composer-input");
  await app.paste("composer-input", { text: "1. favorite prototype\n2. 我点击收起" });
  await app.waitUntil(() => app.texts().includes("1.") && app.texts().includes("2."));
  await app.keyboard.press("shift+enter");
  await app.waitUntil(() => app.texts().includes("3."));
  await app.type("composer-input", "粘贴自动渲染");
  await settle();
  await app.screenshot("dist/nsh-screenshots/03-pasted-markdown-list.png").catch(() => undefined);
  await app.keyboard.press("enter");
  await app.waitUntil(() => sent.length === 1);
  expect(sent[0]).toBe("1. favorite prototype\n2. 我点击收起\n3. 粘贴自动渲染");

  // Bullet list paste.
  await app.paste("composer-input", { text: "- one\n- two" });
  await app.waitUntil(() => app.texts().includes("•"));
  await app.keyboard.press("enter");
  await app.waitUntil(() => sent.length === 2);
  expect(sent[1]).toBe("- one\n- two");

  // Non-list Markdown stays literal plain text.
  await app.paste("composer-input", { text: "a_b *c*\n# 不是标题" });
  await app.wait(150);
  await app.keyboard.press("enter");
  await app.waitUntil(() => sent.length === 3);
  expect(sent[2]).toBe("a_b *c*\n# 不是标题");
});

test("unfocused Cmd+V pastes Markdown lists as rendered list markers", async () => {
  let qCard: Record<string, unknown> = {
    kind: "ask_user_question",
    requestId: "ask-paste",
    status: "pending",
    answers: null,
    questions: [
      {
        header: "确认",
        question: "先回答这个问题？",
        options: [{ label: "好的", recommended: true, description: "先处理此项" }],
      },
    ],
  };
  const sent2: string[] = [];
  const app2 = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    clipboard: "1. alpha\n2. beta",
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOT },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *conversations/chief-1/messages*": () => ({
        status: 200,
        body: {
          messages: [{ id: "ask-paste", role: "assistant", content: JSON.stringify(qCard), createdAt: 1 }],
        },
      }),
      "POST *questions/ask-paste/answer": (request) => {
        qCard = { ...qCard, status: "answered", answers: JSON.parse(String(request.body ?? "{}")).answers };
        return { status: 200, body: qCard };
      },
      "POST *conversations/chief-1/messages": (request) => {
        const body = JSON.parse(String(request.body ?? "{}")) as { content?: string };
        sent2.push(String(body.content ?? ""));
        return {
          status: 200,
          body: {
            thread: { id: "chief-1", projectId: null },
            message: { id: `m2-${sent2.length}`, role: "user", content: String(body.content ?? ""), createdAt: Date.now() },
          },
        };
      },
    },
  });
  await app2.waitFor("question-panel");
  await app2.keyboard.press("enter");
  await app2.waitUntil(() => !app2.shows("question-panel"));
  await app2.keyboard.press("mod+v");
  await app2.waitUntil(() => app2.texts().includes("1.") && app2.texts().includes("2."));
  await app2.keyboard.press("enter");
  await app2.waitUntil(() => sent2.length === 1);
  expect(sent2[0]).toBe("1. alpha\n2. beta");
});

test("composer-doc accepts NBSP/tab/multi-space lists, embedded newlines, and mixed pasted slices", () => {
  expect(hasMarkdownList("1.\u00a0alpha\n2.\tbeta")).toBe(true);
  expect(hasMarkdownList("-\u00a0\u00a0bullet one\n*\tbullet two")).toBe(true);
  expect(hasMarkdownList("plain text only")).toBe(false);

  const nbspDoc = composerTextDoc("1.\u00a0alpha\n2.   beta\n\t3.\tgamma");
  expect(nbspDoc.content?.[0]?.type).toBe("orderedList");
  expect(composerDocText(nbspDoc)).toContain("1. alpha");
  expect(composerDocText(nbspDoc)).toContain("2. beta");

  // Single paragraph with embedded \n splits cleanly into paragraph + ordered list.
  const embedded = transformPastedComposerSlice({
    content: [{ type: "paragraph", content: [{ type: "text", text: "前情\n6. 第六条\n7. 第七条" }] }],
    openStart: 1,
    openEnd: 1,
  });
  expect((embedded.content ?? []).map((n) => n.type)).toEqual(["paragraph", "orderedList"]);
  expect(embedded.content?.[1]?.attrs?.start).toBe(6);

  // Mixed slice containing an existing bulletList followed by plain Markdown list paragraphs converts the paragraph run.
  const mixed = transformPastedComposerSlice({
    content: [
      {
        type: "bulletList",
        content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "existing" }] }] }],
      },
      { type: "paragraph", content: [{ type: "text", text: "6.\u00a0item six" }] },
      { type: "paragraph", content: [{ type: "text", text: "7.\titem seven" }] },
    ],
    openStart: 0,
    openEnd: 1,
  });
  expect((mixed.content ?? []).map((n) => n.type)).toEqual(["bulletList", "orderedList"]);
  expect(mixed.content?.[1]?.attrs?.start).toBe(6);
  expect(composerDocText({ type: "doc", content: mixed.content ?? [] })).toBe("- existing\n\n6. item six\n7. item seven");
});

test("unfocused Cmd+V of Markdown list into non-empty composer inserts newline before list", async () => {
  const sent: string[] = [];
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    clipboard: "6. alpha\n7. beta",
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOT },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *conversations/chief-1/messages*": { status: 200, body: { messages: [] } },
      "POST *conversations/chief-1/messages": (request) => {
        const body = JSON.parse(String(request.body ?? "{}")) as { content?: string };
        sent.push(String(body.content ?? ""));
        return {
          status: 200,
          body: {
            thread: { id: "chief-1", projectId: null },
            message: { id: `m3-${sent.length}`, role: "user", content: String(body.content ?? ""), createdAt: Date.now() },
          },
        };
      },
    },
  });

  await app.waitFor("composer-input");
  await app.type("composer-input", "请按以下清单处理：");
  // Open and close SearchPalette so composer-input is blurred before pressing unfocused Cmd+V.
  await app.keyboard.press("mod+k");
  await app.wait(80);
  await app.keyboard.press("Escape");
  await app.wait(80);
  await app.keyboard.press("mod+v");
  await app.waitUntil(() => app.texts().includes("6.") && app.texts().includes("7."));
  await app.keyboard.press("enter");
  await app.waitUntil(() => sent.length === 1);
  expect(sent[0]).toBe("请按以下清单处理：\n6. alpha\n7. beta");
});
