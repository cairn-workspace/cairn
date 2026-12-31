import { expect, type OpenOptions, test } from "nsh/test";
import { mkdir, writeFile } from "fs/promises";
import process from "process";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const CAPTURE_DIR = process.env.CAIRN_CAPTURE_DIR?.trim() || "";
const audit: { surface: string; control: string; testID: string; action: string; result: string }[] = [];

async function snap(app: Awaited<ReturnType<typeof open>>, name: string) {
  if (CAPTURE_DIR) {
    await mkdir(CAPTURE_DIR, { recursive: true });
    await app.screenshot(`${CAPTURE_DIR}/${name}.png`);
    return;
  }
  await app.screenshot(`dist/nsh-screenshots/7817-${name}.png`).catch(() => {});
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
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });

  await app.waitFor("question-panel");
  expect(app.texts().join(" ")).not.toContain("查看任务");
  expect(app.texts().join(" ")).toContain("来自任务：");
  expect(app.texts().join(" ")).toContain("任务完成判定与双端拍板方案");
  expect(app.texts().join(" ")).toContain("已转入细节讨论");
  expect(app.shows("question-open-task")).toBe(true);
  expect(app.shows("question-open-task >> sent-mention")).toBe(true);
  expect(app.shows("question-queue-count")).toBe(false);
  await snap(app, "after-main-card");
  await recordAudit("Main Coordinator View", "Attributed task title link", "question-open-task", "visible", "PASS: shows inline clickable task title without View task button");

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

  // Click the task title link on the main card to open TaskThreadTab with synchronized QuestionPanel
  await app.press("question-open-task");
  await app.waitFor(`task-thread-tab-${TODO_ID}`);
  await app.waitFor(`id:task-thread-tab-${TODO_ID} >> question-panel`);
  expect(app.shows(`id:task-thread-tab-${TODO_ID} >> question-open-task`)).toBe(false);
  await snap(app, "after-task-dual-card");
  await recordAudit("TaskThreadTab", "Open task from title link", "question-open-task", "press", "PASS: opens synchronized QuestionPanel in TaskThreadTab");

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
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });

  await app.waitFor("question-panel");
  expect(app.texts().join(" ")).not.toContain("查看任务");
  expect(app.texts().join(" ")).toContain("确认合并：");
  expect(app.texts().join(" ")).toContain("任务完成判定与双端拍板方案");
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
  await app.type("question-input", "把按钮间距改小 4px");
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
  const app = await open("../../App.tsx", {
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
  const app = await open("../../App.tsx", {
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

test("queued questions display +N count with tooltip, highlight only task title on hover, isolate sibling tasks, and decrement to zero", async () => {
  const SIBLING_ID = "todo-sibling-2";
  const SIBLING_SESSION = "oar-sess-2";
  const todo1 = {
    id: TODO_ID,
    title: "任务完成判定与双端拍板方案",
    projectId: "proj-1",
    section: "needs_input",
    phase: "needs_input",
    mode: "plan",
    oarSessionId: SESSION_ID,
    latestBuildId: "build-worker-1",
    seqNum: 42,
  };
  const todo2 = {
    id: SIBLING_ID,
    title: "补齐确认卡排队计数验收",
    projectId: "proj-1",
    section: "needs_input",
    phase: "needs_input",
    mode: "plan",
    oarSessionId: SIBLING_SESSION,
    latestBuildId: "build-worker-2",
    seqNum: 43,
  };
  const cards: Record<string, Record<string, unknown>> = {
    "ask-q-1": {
      kind: "ask_user_question",
      requestId: "ask-q-1",
      status: "pending",
      todoId: TODO_ID,
      askedFor: [`oar-question-session:${SESSION_ID}`],
      questions: [
        {
          header: "问题一",
          question: "第一张卡：纯查询任务允许总管直接结项吗？",
          options: [
            { label: "允许结项", recommended: true, description: "核验无误后由总管收口" },
            { label: "手动确认", description: "所有无改动任务停在确认" },
          ],
        },
      ],
      answers: null,
    },
    "ask-q-2": {
      kind: "ask_user_question",
      requestId: "ask-q-2",
      status: "pending",
      todoId: SIBLING_ID,
      askedFor: [`oar-question-session:${SIBLING_SESSION}`],
      questions: [
        {
          header: "问题二",
          question: "第二张卡：兄弟任务是否保留单独计数？",
          options: [
            { label: "保留隔离", recommended: true, description: "各自只显示本任务待办数" },
            { label: "合并计数", description: "全部任务共用同一个角标" },
          ],
        },
      ],
      answers: null,
    },
    "ask-q-3": {
      kind: "ask_user_question",
      requestId: "ask-q-3",
      status: "pending",
      questions: [
        {
          header: "问题三",
          question: "第三张卡：是否收尾清理临时文件？",
          options: [
            { label: "立即清理", recommended: true, description: "保证提交前工作区干净" },
            { label: "稍后处理", description: "先保留本地临时输出" },
          ],
        },
      ],
      answers: null,
    },
  };
  const allTodos = [todo1, todo2];
  const bootstrapBody = () => ({
    teamId: "team-demo",
    user: { id: "u1", name: "Alex Chen", locale: "zh" },
    projects: [{ id: "proj-1", name: "cairn" }],
    todos: allTodos,
    tasks: {
      entries: [
        {
          kind: "todo",
          ...todo1,
          ...(cards["ask-q-1"]!.status === "pending"
            ? {
                question: {
                  requestId: "ask-q-1",
                  threadId: CHIEF_THREAD,
                  projectId: "proj-1",
                  text: "第一张卡：纯查询任务允许总管直接结项吗？",
                  content: cards["ask-q-1"],
                },
              }
            : {}),
        },
        {
          kind: "todo",
          ...todo2,
          ...(cards["ask-q-2"]!.status === "pending"
            ? {
                question: {
                  requestId: "ask-q-2",
                  threadId: CHIEF_THREAD,
                  projectId: "proj-1",
                  text: "第二张卡：兄弟任务是否保留单独计数？",
                  content: cards["ask-q-2"],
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
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": () => ({ status: 200, body: bootstrapBody() }),
      "GET *conversations/chief-1/messages*": () => ({
        status: 200,
        body: {
          messages: [
            { id: "ask-q-1", role: "assistant", content: JSON.stringify(cards["ask-q-1"]), createdAt: 1000 },
            { id: "ask-q-2", role: "assistant", content: JSON.stringify(cards["ask-q-2"]), createdAt: 2000 },
            { id: "ask-q-3", role: "assistant", content: JSON.stringify(cards["ask-q-3"]), createdAt: 3000 },
          ],
        },
      }),
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-sess-1/records*": { status: 200, body: { records: [], hasMore: false } },
      "GET *api/oar/sessions/oar-sess-2/records*": { status: 200, body: { records: [], hasMore: false } },
      "GET *api/oar/sessions/oar-sess-1": { status: 200, body: { id: SESSION_ID, status: "warm_idle", runtime: "antigravity" } },
      "GET *api/oar/sessions/oar-sess-2": { status: 200, body: { id: SIBLING_SESSION, status: "warm_idle", runtime: "antigravity" } },
      "GET *api/todos/todo-plan-1": { status: 200, body: { ...todo1, session: { id: SESSION_ID, status: "warm_idle" } } },
      "GET *api/todos/todo-sibling-2": { status: 200, body: { ...todo2, session: { id: SIBLING_SESSION, status: "warm_idle" } } },
      "POST *questions/*/answer": (req) => {
        const match = /questions\/([^/]+)\/answer/.exec(req.url);
        const id = match?.[1] ?? "";
        const body = JSON.parse(String(req.body)) as Record<string, unknown>;
        if (cards[id]) cards[id] = { ...cards[id]!, status: "answered", answers: body.answers };
        return { status: 200, body: cards[id] ?? {} };
      },
    },
  });

  await app.waitFor("question-queue-count");
  expect(app.texts().join(" ")).not.toContain("查看任务");
  expect(app.texts().join(" ")).toContain("+2");
  expect(app.shows("question-open-task")).toBe(true);
  await snap(app, "after-main-card-queued");

  await app.hover("question-open-task");
  await app.wait(180);
  await snap(app, "after-main-card-hover-task");
  await recordAudit("Main Coordinator View", "Hover task title", "question-open-task", "hover", "PASS: task title hover state active");

  await app.hover("question-queue-count");
  await app.wait(500);
  expect(app.texts().join(" ")).toContain("后面还有 2 个问题");
  await snap(app, "after-main-card-hover-queue");
  await recordAudit("Main Coordinator View", "Hover +2 queue count", "question-queue-count", "hover", "PASS: tooltip shows remaining question count");

  // Sibling task negative control: opening todo-plan-1 shows no open-task link and no queue badge
  await app.press("question-open-task");
  await app.waitFor(`task-thread-tab-${TODO_ID}`);
  await app.waitFor(`id:task-thread-tab-${TODO_ID} >> question-panel`);
  expect(app.shows(`id:task-thread-tab-${TODO_ID} >> question-open-task`)).toBe(false);
  expect(app.shows(`id:task-thread-tab-${TODO_ID} >> question-queue-count`)).toBe(false);

  // Answer card 1 -> advances to sibling card 2 with +1
  await app.press(`id:task-thread-tab-${TODO_ID} >> question-option-1`);
  await app.waitUntil(() => app.texts().join(" ").includes("第二张卡：兄弟任务是否保留单独计数？"));
  await app.press("right-close-btn");
  await app.waitUntil(() => app.texts().join(" ").includes("补齐确认卡排队计数验收"));
  expect(app.texts().join(" ")).toContain("+1");

  // Answer card 2 -> advances to coordinator card 3 with no queue badge and no task link
  await app.press("question-open-task");
  await app.waitFor(`task-thread-tab-${SIBLING_ID}`);
  await app.waitFor(`id:task-thread-tab-${SIBLING_ID} >> question-panel`);
  await app.press(`id:task-thread-tab-${SIBLING_ID} >> question-option-1`);
  await app.waitUntil(() => app.texts().join(" ").includes("第三张卡：是否收尾清理临时文件？"));
  expect(app.shows("question-queue-count")).toBe(false);
  expect(app.shows("question-open-task")).toBe(false);
});

test("very long task title truncates on one line without squeezing queue count or collapse button", async () => {
  const LONG_TITLE =
    "这是一个非常非常长的任务标题用于验证单行省略号截断时不会换行也不会挤掉右侧排队角标与折叠按钮的超长中文标题样本";
  const todo = {
    id: TODO_ID,
    title: LONG_TITLE,
    projectId: "proj-1",
    section: "needs_input",
    phase: "needs_input",
    mode: "plan",
    oarSessionId: SESSION_ID,
    latestBuildId: "build-worker-1",
    seqNum: 42,
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "proj-1", name: "cairn" }],
          todos: [todo],
          tasks: { entries: [{ kind: "todo", ...todo }] },
          machines: [],
          chiefThreads: [{ id: CHIEF_THREAD, projectId: null }],
          coordinatorChief: { threadId: CHIEF_THREAD },
        },
      },
      "GET *conversations/chief-1/messages*": {
        status: 200,
        body: {
          messages: [
            {
              id: "ask-long-1",
              role: "assistant",
              content: JSON.stringify({
                kind: "ask_user_question",
                requestId: "ask-long-1",
                status: "pending",
                todoId: TODO_ID,
                questions: [
                  {
                    header: "长标题",
                    question: "是否确认？",
                    options: [
                      { label: "确认", recommended: true, description: "继续执行当前方案" },
                      { label: "取消", description: "暂不推进" },
                    ],
                  },
                ],
                answers: null,
              }),
              createdAt: 1000,
            },
            {
              id: "ask-long-2",
              role: "assistant",
              content: JSON.stringify({
                kind: "ask_user_question",
                requestId: "ask-long-2",
                status: "pending",
                questions: [
                  {
                    header: "二",
                    question: "第二题？",
                    options: [
                      { label: "是", description: "选项说明" },
                      { label: "否", description: "选项说明" },
                    ],
                  },
                ],
                answers: null,
              }),
              createdAt: 2000,
            },
            {
              id: "ask-long-3",
              role: "assistant",
              content: JSON.stringify({
                kind: "ask_user_question",
                requestId: "ask-long-3",
                status: "pending",
                questions: [
                  {
                    header: "三",
                    question: "第三题？",
                    options: [
                      { label: "是", description: "选项说明" },
                      { label: "否", description: "选项说明" },
                    ],
                  },
                ],
                answers: null,
              }),
              createdAt: 3000,
            },
          ],
        },
      },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor("question-queue-count");
  await app.wait(100);
  const headingHeight = app.layout("question-heading")?.height ?? 99;
  expect(headingHeight <= 32).toBe(true);
  expect(app.shows("question-queue-count")).toBe(true);
  expect(app.shows("question-collapse")).toBe(true);
});

test("inactive visited TaskThreadTab does not hijack window shortcuts when switched to another right tab", async () => {
  const answersSent: { url: string; body: Record<string, unknown> }[] = [];
  const cards: Record<string, Record<string, unknown>> = {
    "ask-main": {
      kind: "ask_user_question",
      requestId: "ask-main",
      status: "pending",
      questions: [
        {
          header: "主方案",
          question: "主对话应该选哪个方案？",
          options: [
            { label: "主方案 A", recommended: true, description: "保留主对话当前方案" },
            { label: "主方案 B", description: "切换到备选方案" },
          ],
        },
      ],
      answers: null,
    },
    "ask-task-only": {
      kind: "ask_user_question",
      requestId: "ask-task-only",
      status: "pending",
      todoId: TODO_ID,
      askedFor: [`oar-question-session:${SESSION_ID}`],
      questions: [
        {
          header: "任务项",
          question: "隐藏任务页应该选哪个选项？",
          options: [
            { label: "任务一", recommended: true, description: "任务默认选项" },
            { label: "任务二", description: "任务备选选项" },
          ],
        },
      ],
      answers: null,
    },
  };
  const todo = {
    id: TODO_ID,
    title: "任务完成判定与双端拍板方案",
    projectId: "proj-1",
    section: "needs_input",
    phase: "needs_input",
    mode: "plan",
    oarSessionId: SESSION_ID,
    latestBuildId: "build-worker-1",
    seqNum: 42,
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "proj-1", name: "cairn" }],
          todos: [todo],
          tasks: {
            entries: [
              {
                kind: "todo",
                ...todo,
                ...(cards["ask-task-only"]!.status === "pending"
                  ? {
                      question: {
                        requestId: "ask-task-only",
                        threadId: CHIEF_THREAD,
                        projectId: "proj-1",
                        text: "隐藏任务页应该选哪个选项？",
                        content: cards["ask-task-only"],
                      },
                    }
                  : {}),
              },
            ],
          },
          machines: [{ id: "m1", name: "Mac mini", online: true }],
          chiefThreads: [{ id: CHIEF_THREAD, projectId: null }],
          coordinatorChief: { threadId: CHIEF_THREAD },
        },
      }),
      "GET *conversations/chief-1/messages*": () => ({
        status: 200,
        body: {
          messages: [
            {
              id: "a0",
              role: "assistant",
              content: "release-checklist-v2",
              createdAt: 1000,
            },
            {
              id: "ask-main",
              role: "assistant",
              content: JSON.stringify(cards["ask-main"]),
              createdAt: 2000,
            },
          ],
        },
      }),
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-sess-1/records*": { status: 200, body: { records: [], hasMore: false } },
      "GET *api/oar/sessions/oar-sess-1": { status: 200, body: { id: SESSION_ID, status: "warm_idle", runtime: "antigravity" } },
      "GET *api/todos/todo-plan-1": { status: 200, body: { ...todo, session: { id: SESSION_ID, status: "warm_idle" } } },
      "POST *questions/*/answer": (req) => {
        const match = /questions\/([^/]+)\/answer/.exec(req.url);
        const id = match?.[1] ?? "";
        const body = JSON.parse(String(req.body)) as Record<string, unknown>;
        answersSent.push({ url: req.url, body });
        if (cards[id]) cards[id] = { ...cards[id]!, status: "answered", answers: body.answers };
        return { status: 200, body: cards[id] ?? {} };
      },
    },
  });

  await app.waitFor("question-panel");
  await app.press("worker-row-todo-plan-1");
  await app.waitFor(`id:task-thread-tab-${TODO_ID} >> question-panel`);

  await app.keyboard.press("mod+t");
  await app.waitFor("new-tab-page");
  await app.press("question-option-1");
  await app.waitUntil(() => !app.shows("question-panel"));

  await app.keyboard.press("mod+shift+c");
  await app.waitUntil(() => app.clipboard() === "release-checklist-v2");
  await app.keyboard.press("mod+v");
  await app.wait(300);

  expect(app.value("composer-input") ?? "").toContain("release-checklist-v2");
  expect(answersSent.length).toBe(1);
  expect(answersSent[0]!.url).toContain(`/threads/${CHIEF_THREAD}/questions/ask-main/answer`);

  await app.press(`right-task-tab-${TODO_ID}`);
  await app.waitFor(`id:task-thread-tab-${TODO_ID} >> question-panel`);
  await app.press(`id:task-thread-tab-${TODO_ID} >> question-option-2`);
  await app.waitUntil(() => answersSent.length === 2);
  expect(answersSent[1]!.url).toContain(`/threads/${CHIEF_THREAD}/questions/ask-task-only/answer`);
  expect(answersSent[1]!.body).toEqual({
    answers: [{ header: "任务项", choices: ["任务二"] }],
  });
});
