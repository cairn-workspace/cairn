import { expect, test } from "nsh/test";
import type { CairnBootstrap, CairnMessage, CairnTodo } from "../src/api/types";
import { isMarkdownFile } from "../src/lib/message-attachments";
import {
  cardMatchesTodo,
  chiefThreadIdForTodo,
  formatReviseFeedbackAnswer,
  isSupersededByDiscussion,
  linkedTodoOfCard,
  pendingQuestionForTask,
  pendingQuestions,
  pendingQuestionsForTask,
  questionCardOf,
  reviseOptionOf,
  splitTaskHeading,
} from "../src/lib/pending-question";

const TODO: CairnTodo = {
  id: "todo-plan-1",
  title: "评估任务完成判定方案",
  projectId: "proj-1",
  phase: "needs_input",
  mode: "plan",
  oarSessionId: "oar-sess-1",
  latestBuildId: "build-worker-1",
};

const BOOTSTRAP: CairnBootstrap = {
  teamId: "team-demo",
  projects: [{ id: "proj-1", name: "Cairn" }],
  todos: [TODO],
  machines: [],
  chiefThreads: [
    { id: "chief-global", projectId: null },
    { id: "chief-proj-1", projectId: "proj-1" },
  ],
  coordinatorChief: { threadId: "chief-global" },
};

test("questionCardOf parses todoId, sessionId from askedFor/merge, cancelKind, and option action", () => {
  const fromWorker = questionCardOf({
    kind: "ask_user_question",
    requestId: "ask-worker-1",
    status: "pending",
    todoId: "todo-plan-1",
    askedFor: ["step-1", "oar-question-session:oar-sess-1"],
    questions: [
      {
        header: "结项权",
        question: "纯查询任务允许总管结项吗？",
        options: [
          { label: "允许", recommended: true },
          { label: "全停在确认" },
        ],
      },
    ],
    answers: null,
  });
  expect(fromWorker?.todoId).toBe("todo-plan-1");
  expect(fromWorker?.sessionId).toBe("oar-sess-1");

  const fromMerge = questionCardOf({
    kind: "ask_user_question",
    requestId: "ask-merge-1",
    status: "pending",
    merge: {
      sessionId: "oar-sess-1",
      headSha: "abcdef123456",
      option: "合并",
      reviseOption: "调整方案",
    },
    questions: [
      {
        header: "合并",
        question: "可以合并本次改动吗？",
        options: [
          { label: "合并", recommended: true },
          { label: "调整方案", action: "revise" },
        ],
      },
    ],
    answers: null,
  });
  expect(fromMerge?.sessionId).toBe("oar-sess-1");
  expect(fromMerge?.merge?.reviseOption).toBe("调整方案");
  expect(reviseOptionOf(fromMerge!)?.label).toBe("调整方案");

  const cancelled = questionCardOf({
    kind: "ask_user_question",
    requestId: "ask-old-1",
    status: "cancelled",
    cancelKind: "superseded_by_message",
    questions: [{ header: "方向", question: "选哪个？", options: [{ label: "A" }] }],
    answers: null,
  });
  expect(isSupersededByDiscussion(cancelled!)).toBe(true);
});

test("reviseOptionOf falls back to the last non-merge option and rejects multiSelect or non-merge cards", () => {
  const fallbackCard = questionCardOf({
    kind: "ask_user_question",
    requestId: "ask-merge-fallback",
    status: "pending",
    merge: { sessionId: "oar-sess-1", headSha: "1234567", option: "合并" },
    questions: [
      {
        header: "合并",
        question: "确认合并吗？",
        options: [{ label: "合并" }, { label: "开 PR" }, { label: "继续修改" }],
      },
    ],
    answers: null,
  })!;
  expect(reviseOptionOf(fallbackCard)?.label).toBe("继续修改");

  const normalCard = questionCardOf({
    kind: "ask_user_question",
    requestId: "ask-normal",
    status: "pending",
    questions: [{ header: "选择", question: "继续吗？", options: [{ label: "是" }, { label: "否" }] }],
    answers: null,
  })!;
  expect(reviseOptionOf(normalCard)).toBe(null);
});

test("formatReviseFeedbackAnswer strictly enforces choices XOR text", () => {
  const withFeedback = formatReviseFeedbackAnswer("合并", "继续修改", "  把按钮间距改小 4px  ");
  expect(withFeedback).toEqual({ header: "合并", text: "继续修改：把按钮间距改小 4px" });
  expect(withFeedback.choices).toBe(undefined);

  const plain = formatReviseFeedbackAnswer("合并", "继续修改", "   ");
  expect(plain).toEqual({ header: "合并", choices: ["继续修改"] });
  expect(plain.text).toBe(undefined);
});

test("cardMatchesTodo and linkedTodoOfCard match by todoId, oarSessionId, or latestBuildId", () => {
  const byTodo = questionCardOf({
    kind: "ask_user_question",
    requestId: "q1",
    status: "pending",
    forwardedFrom: { todoId: "todo-plan-1", buildId: "b1", requestId: "r1" },
    questions: [{ header: "H", question: "Q", options: [{ label: "A" }] }],
    answers: null,
  })!;
  expect(cardMatchesTodo(byTodo, TODO)).toBe(true);
  expect(linkedTodoOfCard(byTodo, [TODO])?.id).toBe("todo-plan-1");

  const byBuild = questionCardOf({
    kind: "ask_user_question",
    requestId: "q2",
    status: "pending",
    askedFor: ["oar-question-session:build-worker-1"],
    questions: [{ header: "H", question: "Q", options: [{ label: "A" }] }],
    answers: null,
  })!;
  expect(cardMatchesTodo(byBuild, TODO)).toBe(true);
  expect(chiefThreadIdForTodo(TODO, BOOTSTRAP)).toBe("chief-proj-1");
});

test("pendingQuestionForTask prioritizes bootstrap todo question.content, then bootstrap question entries, then messages", () => {
  const todoPayload = {
    kind: "ask_user_question",
    requestId: "ask-from-todo",
    status: "pending",
    todoId: "todo-plan-1",
    questions: [{ header: "H1", question: "来自 todo.question.content", options: [{ label: "A" }] }],
    answers: null,
  };
  const standAlonePayload = {
    kind: "ask_user_question",
    requestId: "ask-from-entry",
    status: "pending",
    todoId: "todo-plan-1",
    questions: [{ header: "H2", question: "来自 tasks.entries question", options: [{ label: "B" }] }],
    answers: null,
  };
  const msg: CairnMessage = {
    id: "ask-from-msg",
    role: "assistant",
    content: JSON.stringify({
      kind: "ask_user_question",
      requestId: "ask-from-msg",
      status: "pending",
      todoId: "todo-plan-1",
      questions: [{ header: "H3", question: "来自 messages", options: [{ label: "C" }] }],
      answers: null,
    }),
  };

  const fromTodo = pendingQuestionForTask({
    todo: TODO,
    messages: [msg],
    bootstrap: {
      ...BOOTSTRAP,
      tasks: {
        entries: [
          {
            kind: "todo",
            id: "todo-plan-1",
            question: {
              requestId: "ask-from-todo",
              threadId: "chief-proj-1",
              projectId: "proj-1",
              text: "来自 todo.question.content",
              content: todoPayload,
            },
          },
          {
            kind: "question",
            requestId: "ask-from-entry",
            threadId: "chief-global",
            projectId: null,
            title: "H2",
            section: "needs_input",
            createdAt: 1,
            content: standAlonePayload,
          },
        ],
      },
    },
    settled: new Map(),
  });
  expect(fromTodo?.card.requestId).toBe("ask-from-todo");
  expect(fromTodo?.threadId).toBe("chief-proj-1");

  const fromEntry = pendingQuestionForTask({
    todo: TODO,
    messages: [msg],
    bootstrap: {
      ...BOOTSTRAP,
      tasks: {
        entries: [
          {
            kind: "question",
            requestId: "ask-from-entry",
            threadId: "chief-global",
            projectId: null,
            title: "H2",
            section: "needs_input",
            createdAt: 1,
            content: standAlonePayload,
          },
        ],
      },
    },
    settled: new Map(),
  });
  expect(fromEntry?.card.requestId).toBe("ask-from-entry");
  expect(fromEntry?.threadId).toBe("chief-global");

  const fromMessages = pendingQuestionForTask({
    todo: TODO,
    messages: [msg],
    bootstrap: BOOTSTRAP,
    settled: new Map(),
  });
  expect(fromMessages?.card.requestId).toBe("ask-from-msg");
  expect(fromMessages?.threadId).toBe("chief-proj-1");

  const settled = pendingQuestionForTask({
    todo: TODO,
    messages: [msg],
    bootstrap: BOOTSTRAP,
    settled: new Map([["ask-from-msg", { answers: [{ header: "H3", choices: ["C"] }] }]]),
  });
  expect(settled).toBe(null);
});

test("isMarkdownFile recognizes md, markdown, and mdx case-insensitively", () => {
  expect(isMarkdownFile("md")).toBe(true);
  expect(isMarkdownFile("MD")).toBe(true);
  expect(isMarkdownFile("markdown")).toBe(true);
  expect(isMarkdownFile("mdx")).toBe(true);
  expect(isMarkdownFile("txt")).toBe(false);
  expect(isMarkdownFile("html")).toBe(false);
});

test("pendingQuestions preserves order, deduplicates requestId, and filters answered/cancelled/settled cards", () => {
  const makeMsg = (requestId: string, status: "pending" | "answered" | "cancelled", header = "H"): CairnMessage => ({
    id: requestId,
    role: "assistant",
    content: JSON.stringify({
      kind: "ask_user_question",
      requestId,
      status,
      questions: [{ header, question: `Q-${requestId}`, options: [{ label: "A" }] }],
      answers: status === "answered" ? [{ header, choices: ["A"] }] : null,
    }),
  });
  const list = pendingQuestions(
    [
      makeMsg("q-done", "answered"),
      makeMsg("q-1", "pending"),
      makeMsg("q-cancel", "cancelled"),
      makeMsg("q-1", "pending"),
      makeMsg("q-settled", "pending"),
      makeMsg("q-2", "pending"),
    ],
    new Map([["q-settled", "dismissed"]]),
  );
  expect(list.map((c) => c.requestId)).toEqual(["q-1", "q-2"]);
});

test("pendingQuestionsForTask deduplicates across bootstrap and messages and excludes sibling tasks", () => {
  const siblingTodo: CairnTodo = {
    id: "todo-sibling-2",
    title: "兄弟任务",
    projectId: "proj-1",
    phase: "needs_input",
    mode: "plan",
    oarSessionId: "oar-sess-2",
    latestBuildId: "build-worker-2",
  };
  const sharedCard = {
    kind: "ask_user_question",
    requestId: "ask-dup-1",
    status: "pending",
    todoId: "todo-plan-1",
    questions: [{ header: "H1", question: "重复卡片", options: [{ label: "A" }] }],
    answers: null,
  };
  const secondCard = {
    kind: "ask_user_question",
    requestId: "ask-plan-2",
    status: "pending",
    askedFor: ["oar-question-session:oar-sess-1"],
    questions: [{ header: "H2", question: "同任务第二张卡", options: [{ label: "B" }] }],
    answers: null,
  };
  const siblingCard = {
    kind: "ask_user_question",
    requestId: "ask-sibling-1",
    status: "pending",
    todoId: "todo-sibling-2",
    questions: [{ header: "HS", question: "兄弟任务卡片", options: [{ label: "C" }] }],
    answers: null,
  };
  const queue = pendingQuestionsForTask({
    todo: TODO,
    messages: [
      { id: "m1", role: "assistant", content: JSON.stringify(sharedCard) },
      { id: "m2", role: "assistant", content: JSON.stringify(secondCard) },
      { id: "m3", role: "assistant", content: JSON.stringify(siblingCard) },
    ],
    bootstrap: {
      ...BOOTSTRAP,
      todos: [TODO, siblingTodo],
      tasks: {
        entries: [
          {
            kind: "todo",
            id: "todo-plan-1",
            question: {
              requestId: "ask-dup-1",
              threadId: "chief-proj-1",
              projectId: "proj-1",
              text: "重复卡片",
              content: sharedCard,
            },
          },
          {
            kind: "question",
            requestId: "ask-dup-1",
            threadId: "chief-global",
            projectId: null,
            title: "H1",
            section: "needs_input",
            createdAt: 1,
            content: sharedCard,
          },
          {
            kind: "todo",
            id: "todo-sibling-2",
            question: {
              requestId: "ask-sibling-1",
              threadId: "chief-global",
              projectId: "proj-1",
              text: "兄弟任务卡片",
              content: siblingCard,
            },
          },
        ],
      },
    },
    settled: new Map(),
  });
  expect(queue.map((item) => [item.card.requestId, item.threadId])).toEqual([
    ["ask-dup-1", "chief-proj-1"],
    ["ask-plan-2", "chief-proj-1"],
  ]);

  const siblingQueue = pendingQuestionsForTask({
    todo: siblingTodo,
    messages: [
      { id: "m1", role: "assistant", content: JSON.stringify(sharedCard) },
      { id: "m2", role: "assistant", content: JSON.stringify(secondCard) },
      { id: "m3", role: "assistant", content: JSON.stringify(siblingCard) },
    ],
    bootstrap: {
      ...BOOTSTRAP,
      todos: [TODO, siblingTodo],
      tasks: {
        entries: [
          {
            kind: "todo",
            id: "todo-sibling-2",
            question: {
              requestId: "ask-sibling-1",
              threadId: "chief-global",
              projectId: "proj-1",
              text: "兄弟任务卡片",
              content: siblingCard,
            },
          },
        ],
      },
    },
    settled: new Map(),
  });
  expect(siblingQueue.map((item) => item.card.requestId)).toEqual(["ask-sibling-1"]);
});

test("splitTaskHeading splits all zh-CN and en-US task heading templates accurately", () => {
  expect(splitTaskHeading("来自任务：{task}")).toEqual({
    prefix: "来自任务：",
    prefixSpace: false,
    suffix: "",
    suffixSpace: false,
  });
  expect(splitTaskHeading("确认合并：{task}")).toEqual({
    prefix: "确认合并：",
    prefixSpace: false,
    suffix: "",
    suffixSpace: false,
  });
  expect(splitTaskHeading("「{task}」需要你同意")).toEqual({
    prefix: "「",
    prefixSpace: false,
    suffix: "」需要你同意",
    suffixSpace: false,
  });
  expect(splitTaskHeading("From task: {task}")).toEqual({
    prefix: "From task:",
    prefixSpace: true,
    suffix: "",
    suffixSpace: false,
  });
  expect(splitTaskHeading("Confirm merge: {task}")).toEqual({
    prefix: "Confirm merge:",
    prefixSpace: true,
    suffix: "",
    suffixSpace: false,
  });
  expect(splitTaskHeading("“{task}” needs your approval")).toEqual({
    prefix: "“",
    prefixSpace: false,
    suffix: "” needs your approval",
    suffixSpace: false,
  });
  expect(splitTaskHeading("无占位符标题")).toEqual({
    prefix: "无占位符标题",
    prefixSpace: false,
    suffix: "",
    suffixSpace: false,
  });
});
