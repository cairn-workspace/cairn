import { unlink, writeFile } from "fs/promises";
import { homedir } from "os";
import { expect, test, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep, getCapturePhase, resolveActiveHandshake } from "../capture-steps";
import { open } from "../open-app";

const NOW = Date.now() - 120_000;

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

async function createTempImage(name: string): Promise<{ path: string; uri: string }> {
  const path = `${homedir()}/${name}`;
  await writeFile(path, TINY_PNG);
  return { path, uri: `file://${path}` };
}

const makeSvg = (title: string, c1: string, c2: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 320" width="480" height="320">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs>
    <rect width="480" height="320" rx="18" fill="url(#g)"/>
    <circle cx="380" cy="96" r="64" fill="#ffffff" fill-opacity="0.18"/>
    <text x="36" y="168" font-family="-apple-system, PingFang SC, sans-serif" font-size="32" font-weight="600" fill="#ffffff">${title}</text>
  </svg>`;

const SVGS: Record<string, string> = {
  "main-shot": makeSvg("主输入框图片", "#0f766e", "#14b8a6"),
  "shot-1": makeSvg("回执图 1", "#1d4ed8", "#3b82f6"),
  "shot-2": makeSvg("回执图 2", "#7c3aed", "#a78bfa"),
  "shot-3": makeSvg("回执图 3", "#be123c", "#fb7185"),
  "task-main-shot": makeSvg("任务草稿图", "#b45309", "#f59e0b"),
};

const UPLOAD_MAP: Record<string, { key: string; attachmentId: string }> = {
  "main-only.png": { key: "team-demo/main-shot.png", attachmentId: "main-shot" },
  "ask-only.png": { key: "team-demo/shot-1.png", attachmentId: "shot-1" },
  "task-only.png": { key: "team-demo/task-main-shot.png", attachmentId: "task-main-shot" },
  "task-ask.png": { key: "team-demo/shot-2.png", attachmentId: "shot-2" },
};

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

function buildNetwork(input: {
  messages: unknown[];
  onAnswer?: (body: unknown) => void;
  onMainSend?: (content: string) => void;
  onTaskSend?: (text: string) => void;
  includeTaskTodo?: boolean;
}) {
  return {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen", locale: "zh" },
        projects: [{ id: "p1", name: "cairn" }],
        todos: input.includeTaskTodo
          ? [
              {
                id: "t1",
                projectId: "p1",
                title: "任务附件隔离核验",
                section: "working",
                phase: "waiting",
                oarSessionId: "oar-t1",
                execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
              },
            ]
          : [],
        machines: [{ id: "m1", name: "Mac", kind: "local", online: true }],
        chiefThreads: [{ id: "chief-1", projectId: null, title: "Coordinator" }],
        coordinatorChief: { threadId: "chief-1" },
      },
    },
    "GET *conversations/chief-1/messages*": { status: 200, body: { messages: input.messages, records: [] } },
    "POST *api/conversations/chief-1/messages": (req: { body?: unknown }) => {
      const parsed = JSON.parse(String(req.body ?? "{}")) as { content?: string };
      const content = parsed.content ?? "";
      input.onMainSend?.(content);
      return {
        status: 200,
        body: { id: "m-sent-1", role: "user", content, createdAt: Date.now() },
      };
    },
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    "GET *api/oar/sessions/*/events*": sse(),
    "GET *api/oar/sessions/oar-t1/records*": {
      status: 200,
      body: { records: [], summary: {}, latestGlobalSeq: 0, nextBeforeSeq: null },
    },
    "POST *api/oar/sessions/oar-t1/input": (req: { body?: unknown }) => {
      const parsed = JSON.parse(String(req.body ?? "{}")) as { text?: string };
      input.onTaskSend?.(parsed.text ?? "");
      return { status: 200, body: { ok: true } };
    },
    "GET *api/todos/t1": {
      status: 200,
      body: { id: "t1", title: "任务附件隔离核验", spec: "核验任务线程问答隔离", oarSessionId: "oar-t1" },
    },
    "POST *api/uploads/grant": (req: { body?: unknown }) => {
      const parsed = JSON.parse(String(req.body ?? "{}")) as { fileName?: string };
      const target = UPLOAD_MAP[parsed.fileName ?? ""] ?? { key: "team-demo/shot-3.png", attachmentId: "shot-3" };
      return { status: 200, body: { uploadUrl: "/up", grant: "g", ...target } };
    },
    "POST *up/upload": { status: 200, body: {} },
    "POST *questions/*/answer": (req: { body?: unknown }) => {
      const parsed = JSON.parse(String(req.body ?? "{}")) as Record<string, unknown>;
      input.onAnswer?.(parsed);
      return { status: 200, body: { ok: true } };
    },
    "GET *api/attachments/*": (req: { url: string }) => {
      const m = /\/api\/attachments\/([^/?#]+)/.exec(req.url);
      const id = m?.[1] ?? "shot-1";
      return { status: 200, headers: { "content-type": "image/svg+xml" }, body: SVGS[id] ?? SVGS["shot-1"]! };
    },
  };
}

const RECEIPT_MESSAGES = [
  {
    id: "m-receipt-choice-img",
    role: "assistant",
    content: JSON.stringify({
      kind: "ask_user_question",
      requestId: "ask-choice-img",
      status: "answered",
      questions: [
        {
          header: "合并确认",
          question: "三处已修好并附验收报告，合并到 main 吗？",
          options: [{ label: "合并到主干并验收上线", recommended: true }],
          multiSelect: false,
        },
      ],
      answers: [
        {
          header: "合并确认",
          choices: ["合并到主干并验收上线"],
          attachments: ["![screenshot-20261231-204101.png](attachment:team-demo/shot-1.png)"],
        },
      ],
    }),
    createdAt: NOW,
  },
  {
    id: "m-receipt-pure-img",
    role: "assistant",
    content: JSON.stringify({
      kind: "ask_user_question",
      requestId: "ask-pure-img",
      status: "answered",
      questions: [
        {
          header: "补充截图",
          question: "请补充复现截图",
          options: [],
          multiSelect: false,
        },
      ],
      answers: [
        {
          header: "补充截图",
          text: "",
          attachments: [
            "![shot-2.png](attachment:team-demo/shot-2.png)",
            "![shot-3.png](attachment:team-demo/shot-3.png)",
          ],
        },
      ],
    }),
    createdAt: NOW + 5_000,
  },
];

const PENDING_MAIN_ASK = [
  {
    id: "m-ask-open",
    role: "assistant",
    content: JSON.stringify({
      kind: "ask_user_question",
      requestId: "ask-open-main",
      status: "pending",
      questions: [
        {
          header: "方案确认",
          question: "确认继续推进吗？",
          options: [
            { label: "确认继续", recommended: true },
            { label: "先等等" },
          ],
          multiSelect: false,
        },
        {
          header: "补充说明",
          question: "还有什么补充意见？",
          options: [],
          multiSelect: false,
        },
      ],
      answers: [],
    }),
    createdAt: NOW + 10_000,
  },
];

const PENDING_TASK_ASK = [
  {
    id: "m-ask-task",
    role: "assistant",
    content: JSON.stringify({
      kind: "ask_user_question",
      requestId: "ask-open-task",
      status: "pending",
      todoId: "t1",
      questions: [
        {
          header: "任务确认",
          question: "确认只在任务问答里回复吗？",
          options: [{ label: "确认", recommended: true }],
          multiSelect: false,
        },
      ],
      answers: [],
    }),
    createdAt: NOW + 12_000,
  },
];

test("collapsed receipts and ConversationPane isolate AskUser and main composer attachments", async () => {
  const phase = (await resolveActiveHandshake())?.phase ?? getCapturePhase();
  const captured: unknown[] = [];
  const sentMain: string[] = [];
  const mainImg = await createTempImage("main-only.png");
  const askImg = await createTempImage("ask-only.png");

  try {
    const app = await open("../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      colorScheme: "light",
      storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
      network: buildNetwork({
        messages: [...RECEIPT_MESSAGES, ...PENDING_MAIN_ASK],
        onAnswer: (body) => captured.push(body),
        onMainSend: (content) => sentMain.push(content),
      }),
    });

    await app.waitFor("question-receipt-ask-choice-img");
    await app.waitFor("question-receipt-ask-pure-img");
    await app.waitFor("question-panel");
    await app.waitFor("question-input");
    await app.wait(450);
    await captureStep(app, "01-collapsed-receipts", { label: "折叠态回执缩略图与纯附件摘要" });

    if (phase !== "before") {
      expect(app.shows("id:question-receipt-ask-choice-img >> question-receipt-summary-attachments")).toBe(true);
      expect(app.shows("compact-attachment-image-shot-1")).toBe(true);
      expect(app.shows("id:question-receipt-ask-pure-img >> question-receipt-summary-attachments")).toBe(true);
      expect(app.shows("compact-attachment-image-shot-2")).toBe(true);
      expect(app.shows("compact-attachment-image-shot-3")).toBe(true);
      expect(app.shows("id:question-receipt-ask-pure-img >> question-receipt-summary")).toBe(true);
      const joined = app.texts().join("\n");
      expect(joined).toContain("2 个附件");
      expect(joined).not.toContain("screenshot-20261231-204101.png");
    }

    await app.press("question-collapse");
    await app.waitFor("composer-input");
    await app.dropFiles("conversation-pane", [mainImg.uri]);
    await app.waitFor("pending-attachments");
    await app.wait(300);

    await app.press("question-collapse");
    await app.waitFor("question-input");
    expect(app.shows("question-pending-attachments")).toBe(false);

    await app.dropFiles("conversation-pane", [askImg.uri]);
    if (phase !== "before") {
      await app.waitFor("question-pending-attachments");
      await app.wait(300);
    } else {
      await app.wait(500);
    }
    await captureStep(app, "02-askuser-open-main-isolated", { label: "AskUser 与主输入框附件按实例隔离" });

    await app.type("question-input", "仅回复问答不带主图");
    await app.press("question-answer");
    await app.waitFor("question-input");
    await app.type("question-input", "第二题补充说明");
    await app.press("question-answer");
    await app.waitUntil(() => captured.length === 1);

    const payload = captured[0] as { answers?: Array<{ choices?: string[]; text?: string; attachments?: string[] }> };
    expect(payload.answers?.[0]?.choices).toEqual(["仅回复问答不带主图"]);
    expect(payload.answers?.[1]?.text).toBe("第二题补充说明");
    const serializedAnswers = JSON.stringify(payload.answers ?? []);
    expect(serializedAnswers).not.toContain("main-only.png");
    expect(serializedAnswers).not.toContain("main-shot.png");
    if (phase !== "before") {
      expect(payload.answers?.[0]?.attachments).toEqual(["![ask-only.png](attachment:team-demo/shot-1.png)"]);
      expect(payload.answers?.[1]?.attachments ?? []).toEqual([]);
    }

    await app.waitFor("pending-attachments");
    await app.wait(350);
    await captureStep(app, "03-main-image-preserved", { label: "提交 AskUser 后主输入框图片完好保留" });

    if (phase !== "before") {
      await app.press("compact-attachment-image-shot-2");
    } else {
      await app.press("question-receipt-toggle-ask-pure-img");
      await app.waitFor("message-image-shot-2");
      await app.press("message-image-shot-2");
    }
    await app.waitFor("media-viewer");
    await app.waitFor("1 / 2");
    await app.press("media-viewer-right");
    await app.waitFor("2 / 2");
    await captureStep(app, "04-receipt-viewer", { label: "回执附件打开大图翻页预览" });
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("media-viewer"));

    if (phase !== "before") {
      await app.press("question-receipt-toggle-ask-pure-img");
      await app.waitFor("message-image-shot-2");

      await app.press("composer-send-btn");
      await app.waitUntil(() => sentMain.length === 1);
      expect(sentMain[0]).toContain("![main-only.png](attachment:team-demo/main-shot.png)");
      expect(sentMain[0]).not.toContain("ask-only.png");
      expect(sentMain[0]).not.toContain("shot-1.png");
    }
  } finally {
    await unlink(mainImg.path).catch(() => undefined);
    await unlink(askImg.path).catch(() => undefined);
  }
});

test("TaskThreadTab isolates AskUser input and pending task attachments", async () => {
  const phase = (await resolveActiveHandshake())?.phase ?? getCapturePhase();
  const captured: unknown[] = [];
  const sentTask: string[] = [];
  const taskImg = await createTempImage("task-only.png");
  const taskAskImg = await createTempImage("task-ask.png");

  try {
    const app = await open("../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      colorScheme: "light",
      storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
      network: buildNetwork({
        messages: PENDING_TASK_ASK,
        includeTaskTodo: true,
        onAnswer: (body) => captured.push(body),
        onTaskSend: (text) => sentTask.push(text),
      }),
    });

    await app.waitFor("worker-row-t1");
    await app.press("worker-row-t1");
    await app.waitFor("task-thread-tab-t1");
    await app.waitFor("question-panel");
    await app.waitFor("question-input");

    await app.press("question-collapse");
    await app.waitFor("task-thread-composer-input");
    await app.dropFiles("task-thread-tab-t1", [taskImg.uri]);
    await app.waitFor("task-pending-attachments-t1");

    await app.press("question-collapse");
    await app.waitFor("question-input");
    expect(app.shows("question-pending-attachments")).toBe(false);

    await app.dropFiles("task-thread-tab-t1", [taskAskImg.uri]);
    if (phase !== "before") {
      await app.waitFor("question-pending-attachments");
    } else {
      await app.wait(400);
    }

    await app.type("question-input", "任务问答独立回复");
    await app.press("question-answer");
    await app.waitUntil(() => captured.length === 1);

    const payload = captured[0] as { answers?: Array<{ choices?: string[]; text?: string; attachments?: string[] }> };
    expect(payload.answers?.[0]?.choices).toEqual(["任务问答独立回复"]);
    const serializedAnswers = JSON.stringify(payload.answers ?? []);
    expect(serializedAnswers).not.toContain("task-only.png");
    expect(serializedAnswers).not.toContain("task-main-shot.png");
    if (phase !== "before") {
      expect(payload.answers?.[0]?.attachments).toEqual(["![task-ask.png](attachment:team-demo/shot-2.png)"]);
    }

    await app.waitFor("task-pending-attachments-t1");
    if (phase !== "before") {
      await app.press("task-thread-send-btn");
      await app.waitUntil(() => sentTask.length === 1);
      expect(sentTask[0]).toContain("![task-only.png](attachment:team-demo/task-main-shot.png)");
      expect(sentTask[0]).not.toContain("task-ask.png");
    }
  } finally {
    await unlink(taskImg.path).catch(() => undefined);
    await unlink(taskAskImg.path).catch(() => undefined);
  }
});
