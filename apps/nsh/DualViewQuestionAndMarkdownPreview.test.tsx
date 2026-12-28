import { expect, type OpenOptions, test } from "nsh/test";
import { mkdir, writeFile } from "fs/promises";
import process from "process";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const CAPTURE_DIR = process.env.CAIRN_CAPTURE_DIR?.trim() || "";
const audit: { surface: string; control: string; testID: string; action: string; result: string }[] = [];

async function snap(app: Awaited<ReturnType<typeof open>>, name: string) {
  if (!CAPTURE_DIR) return;
  await mkdir(CAPTURE_DIR, { recursive: true });
  await app.screenshot(`${CAPTURE_DIR}/${name}.png`);
}

async function recordAudit(surface: string, control: string, testID: string, action: string, result: string) {
  if (!CAPTURE_DIR) return;
  audit.push({ surface, control, testID, action, result });
  await mkdir(CAPTURE_DIR, { recursive: true });
  await writeFile(`${CAPTURE_DIR}/button-audit.json`, JSON.stringify(audit, null, 2));
}

const RICH_MD = `# 任务完成判定与双端拍板设计

本方案把「执行回合结束」和「业务任务完成」拆开，避免只读审查任务被直接标记为已完成。

| 任务类型 | 无改动结束落点 | 结项条件 |
| --- | --- | --- |
| plan（方案审查） | confirm（计划就绪） | 用户确认或引用原话关闭 |
| execute（代码实现） | 唤醒总管质检（兜底 confirm） | 合并落库后自动 done |
| lookup（纯事实查询） | 唤醒总管核验 | 总管调 complete_task 结项 |

\`\`\`ts
export function formatReviseFeedbackAnswer(header: string, label: string, feedback: string) {
  const trimmed = feedback.trim();
  return trimmed ? { header, text: \`\${label}：\${trimmed}\` } : { header, choices: [label] };
}
\`\`\`

<details>
<summary>展开边界与不变量检查</summary>

- 零新增 Phase 枚举，复用 planning / confirm。
- 卡片回答统一走所属 Chief threadId。
</details>
`;

const TODO_ID = "todo-plan-1";
const SESSION_ID = "oar-sess-1";
const CHIEF_THREAD = "chief-1";

function createFixture(card: Record<string, unknown>, extraMessages: Record<string, unknown>[] = []) {
  let currentCard = { ...card };
  const answersSent: { url: string; body: Record<string, unknown> }[] = [];
  const todo = {
    id: TODO_ID,
    title: "任务完成判定与双端拍板方案",
    projectId: "proj-1",
    section: "needs_input",
    phase: currentCard.merge ? "waiting_merge" : "needs_input",
    mode: "plan",
    oarSessionId: SESSION_ID,
    latestBuildId: "build-worker-1",
    seqNum: 42,
    execution: { runtime: "antigravity", modelId: "gemini-pro-orchestrator-neon" },
  };
  const bootstrapBody = () => ({
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", locale: "zh" },
    projects: [{ id: "proj-1", name: "cairn" }],
    todos: [todo],
    tasks: {
      entries: [
        {
          kind: "todo",
          ...todo,
          ...(currentCard.status === "pending"
            ? {
                question: {
                  requestId: currentCard.requestId,
                  threadId: CHIEF_THREAD,
                  projectId: "proj-1",
                  text: (currentCard.questions as { question: string }[])[0]?.question ?? "",
                  content: currentCard,
                },
              }
            : {}),
        },
      ],
    },
    machines: [{ id: "m1", name: "Mac mini", online: true }],
    chiefThreads: [{ id: CHIEF_THREAD, projectId: null }],
    coordinatorChief: { threadId: CHIEF_THREAD },
  });
  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": () => ({ status: 200, body: bootstrapBody() }),
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: {
        messages: [
          ...extraMessages,
          {
            id: "msg-reply-1",
            role: "assistant",
            content:
              "已整理完整设计文档与边界矩阵，点击右侧即可阅读：\n\n![plan-review.md](attachment:team-demo/att-plan-md.md)\n![notes.txt](attachment:team-demo/att-notes-txt.txt)",
            createdAt: 1000,
          },
          {
            id: String(currentCard.requestId),
            role: "assistant",
            content: JSON.stringify(currentCard),
            createdAt: 2000,
          },
        ],
      },
    }),
    "GET *api/attachments/att-plan-md": {
      status: 200,
      body: RICH_MD,
    },
    "GET *api/attachments/att-notes-txt": {
      status: 200,
      body: "plain text line 1\nplain text line 2",
    },
    "GET *api/oar/sessions?kind=*": {
      status: 200,
      body: { sessions: [] },
    },
    "GET *api/oar/sessions/oar-sess-1/records*": {
      status: 200,
      body: {
        records: [
          {
            sessionId: SESSION_ID,
            seq: 1,
            globalSeq: 1,
            at: 1000,
            kind: "user",
            payload: { text: "请给出任务完成判定与双端拍板方案。" },
          },
          {
            sessionId: SESSION_ID,
            seq: 2,
            globalSeq: 2,
            at: 2000,
            kind: "assistant",
            payload: { text: "方案已就绪，请在上方卡片确认结项规则。" },
          },
        ],
        hasMore: false,
      },
    },
    "GET *api/oar/sessions/oar-sess-1": {
      status: 200,
      body: { id: SESSION_ID, status: "warm_idle", runtime: "antigravity" },
    },
    "GET *api/todos/todo-plan-1": {
      status: 200,
      body: { ...todo, session: { id: SESSION_ID, status: "warm_idle" } },
    },
    "POST *questions/*/answer": (req) => {
      const body = JSON.parse(String(req.body)) as Record<string, unknown>;
      answersSent.push({ url: req.url, body });
      currentCard = { ...currentCard, status: "answered", answers: body.answers };
      return { status: 200, body: currentCard };
    },
    "POST *questions/*/cancel": (req) => {
      answersSent.push({ url: req.url, body: {} });
      currentCard = { ...currentCard, status: "cancelled", cancelKind: "skipped" };
      return { status: 200, body: { ok: true } };
    },
  };
  return { network, answersSent };
}

test("dual-view task card attributes the task in main view, opens TaskThreadTab, and answers via Chief threadId across both views", async () => {
  const supersededMsg = {
    id: "ask-old-1",
    role: "assistant",
    content: JSON.stringify({
      kind: "ask_user_question",
      requestId: "ask-old-1",
      status: "cancelled",
      cancelKind: "superseded_by_message",
      questions: [{ header: "旧确认", question: "上一版方向是否继续？", options: [{ label: "继续" }] }],
      answers: null,
    }),
    createdAt: 500,
  };
  const { network, answersSent } = createFixture(
    {
      kind: "ask_user_question",
      requestId: "ask-sync-1",
      status: "pending",
      todoId: TODO_ID,
      askedFor: [`oar-question-session:${SESSION_ID}`],
      questions: [
        {
          header: "结项权",
          question: "纯查询任务允许总管核验后直接结项吗？",
          options: [
            { label: "允许总管结项", recommended: true, description: "方案与代码仍需你确认" },
            { label: "全部停在确认", description: "所有无改动任务都手动关单" },
          ],
        },
      ],
      answers: null,
    },
    [supersededMsg],
  );
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });

  await app.waitFor("question-panel");
  expect(app.texts().join(" ")).toContain("来自任务：任务完成判定与双端拍板方案");
  expect(app.texts().join(" ")).toContain("已转入细节讨论");
  expect(app.shows("question-open-task")).toBe(true);
  await snap(app, "after-main-card");
  await recordAudit("Main Coordinator View", "Attributed task QuestionPanel", "question-open-task", "visible", "PASS: shows task title and Open task button");

  // Open the Markdown attachment in RightPanel and verify native MarkdownBody preview & comfortable width
  await app.press("reply-file-att-plan-md");
  await app.waitFor("markdown-preview-pane");
  await app.wait(300);
  const mdWidth = app.layout("markdown-preview-pane")?.width ?? 0;
  expect(mdWidth >= 475).toBe(true);
  expect(app.shows("markdown-preview-body")).toBe(true);
  expect(app.shows("markdown-preview-copy")).toBe(true);
  expect(app.shows("outputs-webview-container")).toBe(false);
  expect(app.texts().join(" ")).toContain("任务完成判定与双端拍板设计");
  await snap(app, "after-md-preview");
  await recordAudit("RightPanel Markdown Preview", "Open .md attachment", "reply-file-att-plan-md", "press", "PASS: opens native MarkdownPreviewPane");

  await app.press("markdown-preview-copy");
  await recordAudit("RightPanel Markdown Preview", "Copy raw Markdown", "markdown-preview-copy", "press", "PASS: triggers clipboard copy");

  // Plain .txt still uses WebView <pre> preview
  await app.press("reply-file-att-notes-txt");
  await app.waitFor("outputs-webview-container");
  await recordAudit("RightPanel Text Preview", "Open .txt attachment", "reply-file-att-notes-txt", "press", "PASS: stays in WebView text preview");

  // Click "查看任务" on the main card to open TaskThreadTab with synchronized QuestionPanel
  await app.press("question-open-task");
  await app.waitFor(`task-thread-tab-${TODO_ID}`);
  await app.waitFor(`id:task-thread-tab-${TODO_ID} >> question-panel`);
  expect(app.shows(`id:task-thread-tab-${TODO_ID} >> question-open-task`)).toBe(false);
  await snap(app, "after-task-dual-card");
  await recordAudit("TaskThreadTab", "Open task from card", "question-open-task", "press", "PASS: opens synchronized QuestionPanel in TaskThreadTab");

  // Answer inside TaskThreadTab and verify routing to chief-1 (NOT worker buildId) and dual dismissal
  await app.press(`id:task-thread-tab-${TODO_ID} >> question-option-1`);
  await app.waitUntil(() => answersSent.length === 1);
  expect(answersSent[0]!.url).toContain(`/threads/${CHIEF_THREAD}/questions/ask-sync-1/answer`);
  expect(answersSent[0]!.body).toEqual({
    answers: [{ header: "结项权", choices: ["允许总管结项"] }],
  });
  await app.waitUntil(() => !app.shows("question-panel"));
  await recordAudit("TaskThreadTab", "Answer option 1", "question-option-1", "press", "PASS: routes to chief-1 and dismisses both views");
});

test("merge confirmation card enters inline revise mode and sends choices XOR text", async () => {
  const { network, answersSent } = createFixture({
    kind: "ask_user_question",
    requestId: "ask-merge-1",
    status: "pending",
    todoId: TODO_ID,
    merge: {
      sessionId: SESSION_ID,
      headSha: "53b6a1998a61247de5017a7a7c03c07b8153d03d",
      option: "合并到主分支",
      reviseOption: "继续修改",
    },
    questions: [
      {
        header: "合并",
        question: "前端验收已完成，是否合并本次改动？",
        options: [
          { label: "合并到主分支", recommended: true, description: "main · 53b6a19 · 8 文件" },
          { label: "继续修改", action: "revise", description: "补充调整意见后继续迭代" },
        ],
      },
    ],
    answers: null,
  });
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });

  await app.waitFor("question-panel");
  expect(app.texts().join(" ")).toContain("确认合并：任务完成判定与双端拍板方案");
  await app.press("question-option-2");
  await app.waitFor("question-revise-banner");
  await snap(app, "after-merge-revise");
  await recordAudit("Merge Confirmation Card", "Click revise option", "question-option-2", "press", "PASS: enters inline revise mode");

  // Back exits revise mode without cancelling the card
  await app.press("question-revise-back");
  await app.waitUntil(() => !app.shows("question-revise-banner"));
  expect(app.shows("question-panel")).toBe(true);
  await recordAudit("Merge Confirmation Card", "Click Back", "question-revise-back", "press", "PASS: exits revise mode cleanly");

  // Re-enter revise mode, type feedback, submit -> text ONLY (no choices)
  await app.press("question-option-2");
  await app.waitFor("question-revise-banner");
  await app.type("composer-input", "把按钮间距改小 4px");
  await app.press("question-answer");
  await app.waitUntil(() => answersSent.length === 1);
  expect(answersSent[0]!.url).toContain(`/threads/${CHIEF_THREAD}/questions/ask-merge-1/answer`);
  expect(answersSent[0]!.body).toEqual({
    answers: [{ header: "合并", text: "继续修改：把按钮间距改小 4px" }],
  });
  expect((answersSent[0]!.body.answers as { choices?: unknown }[])[0]!.choices).toBe(undefined);
  await recordAudit("Merge Confirmation Card", "Send revise feedback", "question-answer", "press", "PASS: emits text-only payload");
});

test("merge confirmation card plain send-back emits choices only without text", async () => {
  const { network, answersSent } = createFixture({
    kind: "ask_user_question",
    requestId: "ask-merge-plain",
    status: "pending",
    todoId: TODO_ID,
    merge: {
      sessionId: SESSION_ID,
      headSha: "53b6a1998a61247de5017a7a7c03c07b8153d03d",
      option: "合并到主分支",
      reviseOption: "继续修改",
    },
    questions: [
      {
        header: "合并",
        question: "是否直接合并？",
        options: [
          { label: "合并到主分支", recommended: true },
          { label: "继续修改", action: "revise" },
        ],
      },
    ],
    answers: null,
  });
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });

  await app.waitFor("question-panel");
  await app.press("question-option-2");
  await app.waitFor("question-revise-send-plain");
  await app.press("question-revise-send-plain");
  await app.waitUntil(() => answersSent.length === 1);
  expect(answersSent[0]!.body).toEqual({
    answers: [{ header: "合并", choices: ["继续修改"] }],
  });
  expect((answersSent[0]!.body.answers as { text?: unknown }[])[0]!.text).toBe(undefined);
  await recordAudit("Merge Confirmation Card", "Plain send back", "question-revise-send-plain", "press", "PASS: emits choices-only payload");
});

test("task view opened from sidebar resolves pending card from bootstrap tasks.entries and routes answer to owning Chief threadId", async () => {
  const { network, answersSent } = createFixture({
    kind: "ask_user_question",
    requestId: "ask-center-1",
    status: "pending",
    todoId: TODO_ID,
    questions: [
      {
        header: "节奏",
        question: "方案首轮怎么展示卡片？",
        options: [
          { label: "有分叉才出卡", recommended: true },
          { label: "首轮绝不出卡" },
        ],
      },
    ],
    answers: null,
  });
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
    },
    network,
  });

  await app.waitFor("worker-row-todo-plan-1");
  await app.press("worker-row-todo-plan-1");
  await app.waitFor(`task-thread-tab-${TODO_ID}`);
  await app.waitFor(`id:task-thread-tab-${TODO_ID} >> question-panel`);
  expect(app.shows(`id:task-thread-tab-${TODO_ID} >> question-open-task`)).toBe(false);
  await app.press(`id:task-thread-tab-${TODO_ID} >> question-option-1`);
  await app.waitUntil(() => answersSent.length === 1);
  expect(answersSent[0]!.url).toContain(`/threads/${CHIEF_THREAD}/questions/ask-center-1/answer`);
  expect(answersSent[0]!.body).toEqual({
    answers: [{ header: "节奏", choices: ["有分叉才出卡"] }],
  });
});
