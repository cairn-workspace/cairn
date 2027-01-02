import { expect, type OpenOptions, test } from "nsh/test";
import { questionCardOf } from "../../src/lib/pending-question";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const CHANNEL = {
  header: "渠道",
  question: "这次发布走哪个渠道？",
  options: [{ label: "稳定版", recommended: true }, { label: "测试版", description: "先观察一天" }],
};
const PLATFORMS = {
  header: "平台",
  question: "要打哪些平台的安装包？",
  multiSelect: true,
  options: [{ label: "macOS" }, { label: "Windows" }, { label: "Linux" }],
};

const start = (questions: unknown[], server: "answers" | "lags" | "refuses" = "answers") => {
  let settled: Record<string, unknown> = { status: "pending", answers: null };
  const card = () => ({ kind: "ask_user_question", requestId: "ask-1", questions, ...settled });
  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen" },
        projects: [],
        todos: [],
        machines: [],
        chiefThreads: [{ id: "chief-1", projectId: null }],
        coordinatorChief: { threadId: "chief-1" },
      },
    },
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: { messages: [{ id: "ask-1", role: "assistant", content: JSON.stringify(card()), createdAt: 1 }] },
    }),
    "POST *questions/ask-1/answer": (request) => {
      if (server === "refuses") return { status: 500, body: { error: "disk full" } };
      if (server === "lags") return { status: 200, body: card() };
      settled = { status: "answered", answers: JSON.parse(String(request.body)).answers };
      return { status: 200, body: card() };
    },
    "POST *questions/ask-1/cancel": () => {
      settled = { status: "cancelled", answers: null };
      return { status: 200, body: { ok: true } };
    },
  };
  return open("../../App.tsx", { platform: "macos", width: 1280, height: 820, storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" }, network });
};

const answers = (app: Awaited<ReturnType<typeof start>>) =>
  app
    .requests()
    .filter((r) => r.method === "POST" && r.url.endsWith("/questions/ask-1/answer"))
    .map((r) => JSON.parse(String(r.body)));

test("a question from the Coordinator is shown above the composer and answered with one click", async () => {
  const app = await start([CHANNEL]);
  await app.waitFor("question-panel");
  expect(app.texts().join(" ")).toContain("这次发布走哪个渠道？");
  expect(app.texts().join(" ")).toContain("推荐");
  await app.press("question-option-2");
  await app.waitUntil(() => answers(app).length === 1);
  expect(answers(app)[0]).toEqual({ answers: [{ header: "渠道", choices: ["测试版"] }] });
  await app.waitUntil(() => !app.shows("question-panel"));
  expect(app.shows("question-receipt-ask-1")).toBe(true);
  expect(app.texts()).toContain("已回答");
  await app.press("question-receipt-toggle-ask-1");
  await app.waitFor("测试版");
});

test("arrow keys and Return answer without the mouse", async () => {
  const app = await start([CHANNEL]);
  await app.waitFor("question-panel");
  await app.keyboard.press("down");
  await app.press("question-answer");
  await app.waitUntil(() => answers(app).length === 1);
  expect(answers(app)[0].answers[0].choices).toEqual(["测试版"]);
});

test("the composer takes an answer of one's own, and a number picks that option", async () => {
  const app = await start([CHANNEL]);
  await app.waitFor("question-panel");
  await app.type("question-input", "先只发给我");
  await app.press("question-answer");
  await app.waitUntil(() => answers(app).length === 1);
  expect(answers(app)[0].answers[0].choices).toEqual(["先只发给我"]);
  const other = await start([CHANNEL]);
  await other.waitFor("question-panel");
  await other.type("question-input", "1");
  await other.press("question-answer");
  await other.waitUntil(() => answers(other).length === 1);
  expect(answers(other)[0].answers[0].choices).toEqual(["稳定版"]);
});

test("several questions are sent together, with every box that was ticked", async () => {
  const app = await start([CHANNEL, PLATFORMS]);
  await app.waitFor("question-panel");
  await app.press("question-option-1");
  await app.waitFor("要打哪些平台的安装包？");
  expect(answers(app).length).toBe(0);
  await app.press("question-option-1");
  await app.press("question-option-3");
  await app.press("question-answer");
  await app.waitUntil(() => answers(app).length === 1);
  expect(answers(app)[0].answers).toEqual([
    { header: "渠道", choices: ["稳定版"] },
    { header: "平台", choices: ["macOS", "Linux"] },
  ]);
});

test("Escape leaves the question unanswered and gives the composer back", async () => {
  const app = await start([CHANNEL]);
  await app.waitFor("question-panel");
  expect(app.shows("question-dismiss")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.requests().some((r) => r.url.endsWith("/questions/ask-1/cancel")));
  await app.waitUntil(() => !app.shows("question-panel"));
  expect(app.texts()).toContain("已跳过");
  expect(app.shows("composer-send-btn") || app.shows("composer-talk-btn")).toBe(true);
});

test("an approval only accepts one of its own choices", async () => {
  const app = await start([
    { header: "批准", question: "允许合并到 main 吗？", options: [{ label: "允许", decision: "allow" }, { label: "拒绝", decision: "refuse" }] },
  ]);
  await app.waitFor("question-panel");
  expect(app.shows("question-dismiss")).toBe(false);
  await app.keyboard.press("escape");
  expect(app.requests().some((r) => r.url.endsWith("/questions/ask-1/cancel"))).toBe(false);
  expect(app.shows("question-panel")).toBe(true);
  await app.type("question-input", "随便");
  await app.press("question-answer");
  expect(answers(app).length).toBe(0);
  await app.clear("question-input");
  await app.press("question-option-1");
  await app.waitUntil(() => answers(app).length === 1);
  expect(answers(app)[0].answers[0].choices).toEqual(["允许"]);
});

test("an OAR sensitive approval card hides Skip and ignores Escape while allowing Decline", async () => {
  const app = await start([
    {
      header: "Sensitive approval",
      question: "Allow running production database migration?",
      options: [
        { label: "Approve", decision: "allow-once" },
        { label: "Decline", decision: "refuse" },
      ],
    },
  ]);
  await app.waitFor("question-panel");
  expect(app.shows("question-dismiss")).toBe(false);
  await app.keyboard.press("escape");
  expect(app.requests().some((r) => r.url.endsWith("/questions/ask-1/cancel"))).toBe(false);
  expect(app.shows("question-panel")).toBe(true);
  await app.press("question-option-2");
  await app.waitUntil(() => answers(app).length === 1);
  expect(answers(app)[0]).toEqual({
    answers: [{ header: "Sensitive approval", choices: ["Decline"] }],
  });
});

test("folding the card leaves one line that still says what is asked", async () => {
  const app = await start([CHANNEL]);
  await app.waitFor("question-panel");
  expect(app.texts()).toContain("需要你回答");
  await app.press("question-collapse");
  await app.waitUntil(() => !app.texts().includes("需要你回答"));
  expect(app.texts()).toContain("这次发布走哪个渠道？");
  await app.press("question-collapse");
  await app.waitUntil(() => app.texts().includes("需要你回答"));
});

test("a merge card that a newer version replaced says so", () => {
  const row = { kind: "ask_user_question", requestId: "ask-1", questions: [CHANNEL], status: "cancelled", answers: null };
  expect(questionCardOf({ ...row, cancelKind: "replaced" })?.replaced).toBe(true);
  expect(questionCardOf({ ...row, cancelKind: "task_ended" })?.replaced).toBe(false);
});

const DUPLICATE = { header: "重复", question: "要停掉重复的任务吗？", options: [{ label: "先留着" }, { label: "停掉", recommended: true }] };

test("a short question sits in the conversation with its answers as buttons, the recommended one first", async () => {
  const app = await start([DUPLICATE]);
  await app.waitFor("suggested-answers");
  expect(app.shows("question-panel")).toBe(false);
  expect(app.shows("composer-send-btn") || app.shows("composer-talk-btn")).toBe(true);
  const shown = app.texts();
  expect(shown.indexOf("停掉") < shown.indexOf("先留着")).toBe(true);
  await app.keyboard.press("mod+enter");
  await app.waitUntil(() => answers(app).length === 1);
  expect(answers(app)[0]).toEqual({ answers: [{ header: "重复", choices: ["停掉"] }] });
  await app.waitFor("question-receipt-ask-1");
  expect(app.shows("suggested-answers")).toBe(false);
});

test("pressing the second answer or typing one's own both answer a short question", async () => {
  const pressed = await start([DUPLICATE]);
  await pressed.waitFor("suggested-answer-2");
  await pressed.press("suggested-answer-2");
  await pressed.waitUntil(() => answers(pressed).length === 1);
  expect(answers(pressed)[0].answers[0].choices).toEqual(["先留着"]);
  const typed = await start([DUPLICATE]);
  await typed.waitFor("suggested-answers");
  await typed.type("composer-input", "只停新的那个");
  await typed.press("composer-send-btn");
  await typed.waitUntil(() => answers(typed).length === 1);
  expect(answers(typed)[0].answers[0].choices).toEqual(["只停新的那个"]);
});

test("pressing an answer settles the question at once, before the server's record catches up", async () => {
  const app = await start([DUPLICATE], "lags");
  await app.waitFor("suggested-answers");
  await app.press("suggested-answer-1");
  await app.waitFor("question-receipt-ask-1");
  await app.waitUntil(() => !app.shows("suggested-answers"));
  expect(answers(app).length).toBe(1);
});

test("an answer the server refuses brings the question back", async () => {
  const app = await start([DUPLICATE], "refuses");
  await app.waitFor("suggested-answers");
  await app.press("suggested-answer-1");
  await app.waitUntil(() => answers(app).length === 1 && !app.shows("question-receipt-ask-1"));
  await app.press("suggested-answer-1");
  await app.waitUntil(() => answers(app).length === 2);
});

test("skipping one question in a multi-question card keeps the rest and submits skipped entry", async () => {
  const third = {
    header: "通知",
    question: "完成后是否通知群组？",
    options: [{ label: "通知" }, { label: "不通知" }],
  };
  const app = await start([CHANNEL, PLATFORMS, third]);
  await app.waitFor("question-panel");
  await app.press("question-option-1");
  await app.waitFor("要打哪些平台的安装包？");

  await app.press("question-dismiss");
  await app.waitFor("完成后是否通知群组？");
  expect(app.shows("question-panel")).toBe(true);
  expect(app.requests().some((r) => r.url.endsWith("/questions/ask-1/cancel"))).toBe(false);

  await app.press("question-prev");
  await app.waitFor("question-step-skipped");
  await app.press("question-next");
  await app.waitFor("完成后是否通知群组？");

  await app.press("question-option-1");
  await app.waitUntil(() => answers(app).length === 1);
  expect(app.requests().some((r) => r.url.endsWith("/questions/ask-1/cancel"))).toBe(false);
  expect(answers(app)[0].answers).toEqual([
    { header: "渠道", choices: ["稳定版"] },
    { header: "平台", skipped: true },
    { header: "通知", choices: ["通知"] },
  ]);
  await app.waitFor("question-receipt-ask-1");
  await app.press("question-receipt-toggle-ask-1");
  await app.waitFor("通知");
  const receiptText = app.texts().join(" ");
  expect(receiptText).toContain("稳定版");
  expect(receiptText).toContain("已跳过");
  expect(receiptText).toContain("通知");
});
