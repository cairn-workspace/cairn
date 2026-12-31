import { expect, type OpenOptions, test } from "nsh/test";
import { setLocale } from "../../src/i18n";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

const QUESTIONS = [
  {
    header: "渠道",
    question: "这次发布走哪个渠道？",
    options: [{ label: "稳定版", recommended: true }, { label: "测试版", description: "先观察一天" }],
  },
  {
    header: "平台",
    question: "要打哪些平台的安装包？",
    multiSelect: true,
    options: [{ label: "macOS" }, { label: "Linux" }, { label: "Windows" }],
  },
  {
    header: "通知",
    question: "完成后是否通知群组？",
    options: [{ label: "通知", recommended: true }, { label: "先不通知" }],
  },
];

test("visual acceptance: multi-question card skips only one question and preserves the rest", async () => {
  setLocale("zh-CN");
  let settled: Record<string, unknown> = { status: "pending", answers: null };
  let cancelCalls = 0;
  let answerPayload: unknown = null;
  const card = () => ({ kind: "ask_user_question", requestId: "ask-partial-r3", questions: QUESTIONS, ...settled });

  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen", email: "alex@tail-demo.example.com", locale: "zh" },
        projects: [],
        todos: [],
        machines: [],
        chiefThreads: [{ id: "chief-1", projectId: null, title: "Coordinator" }],
        coordinatorChief: { threadId: "chief-1" },
      },
    },
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: { messages: [{ id: "ask-partial-r3", role: "assistant", content: JSON.stringify(card()), createdAt: 1 }] },
    }),
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    "POST *questions/ask-partial-r3/answer": (req) => {
      answerPayload = JSON.parse(String(req.body ?? "{}"));
      settled = { status: "answered", answers: (answerPayload as { answers: unknown }).answers };
      return { status: 200, body: card() };
    },
    "POST *questions/ask-partial-r3/cancel": () => {
      cancelCalls += 1;
      settled = { status: "cancelled", answers: null };
      return { status: 200, body: { ok: true } };
    },
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.LANGUAGE]: "zh-CN",
    },
    network,
  });

  await app.waitFor("question-panel");
  await app.press("question-option-1");
  await app.waitFor("要打哪些平台的安装包？");

  // Skip ONLY question 2; card must stay open and advance to question 3.
  await app.press("question-dismiss");
  await app.waitFor("完成后是否通知群组？");
  expect(cancelCalls).toBe(0);
  expect(app.shows("question-panel")).toBe(true);

  // Back to Q2 to verify skipped badge is visible, then capture.
  await app.press("question-prev");
  await app.waitFor("question-step-skipped");
  await app.wait(200);
  await captureStep(app.window("main"), "06-question-partial-skip", { label: "多题卡片单题标「本题不回答」，整卡不取消" });

  // Advance to Q3 and answer -> submits Q1 + skipped Q2 + Q3.
  await app.press("question-next");
  await app.waitFor("完成后是否通知群组？");
  await app.press("question-option-1");
  await app.waitFor("question-receipt-ask-partial-r3");
  expect(cancelCalls).toBe(0);
  expect(answerPayload).toEqual({
    answers: [
      { header: "渠道", choices: ["稳定版"] },
      { header: "平台", skipped: true },
      { header: "通知", choices: ["通知"] },
    ],
  });
  await app.wait(250);
  await captureStep(app.window("main"), "06b-question-partial-skip-receipt", { label: "回执展示第1/3题答案与第2题「没有回答」" });
});
