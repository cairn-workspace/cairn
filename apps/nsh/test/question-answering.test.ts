import { expect, test } from "nsh/test";
import type { QuestionPrompt } from "../src/lib/pending-question";
import {
  type Answering, answered, answerNow, chosen, currentStep, finalAnswers, fitted, moved, nextOpenStep, NOTHING_ANSWERED, skipped, toggled, typed, wentTo,
} from "../src/lib/question-answering";

const single: QuestionPrompt = { header: "单选", question: "?", options: [{ label: "A" }, { label: "B" }], multiSelect: false };
const multi: QuestionPrompt = { ...single, header: "多选", multiSelect: true };
const free: QuestionPrompt = { ...single, header: "填写", options: [] };
const approval: QuestionPrompt = { ...single, header: "批准", options: [{ label: "A", decision: "approve" }, { label: "B", decision: "refuse" }] };
const start = (count = 1): Answering => fitted(NOTHING_ANSWERED, count);

test("what each kind of question makes of the same input", () => {
  const rows: [QuestionPrompt, string, unknown][] = [
    [single, "", { header: "单选", choices: ["A"] }],
    [single, "2", { header: "单选", choices: ["B"] }],
    [single, "别的", { header: "单选", choices: ["别的"] }],
    [multi, "", { header: "多选", choices: ["A"] }],
    [multi, "别的", { header: "多选", choices: ["别的"] }],
    [free, "", null],
    [free, "别的", { header: "填写", text: "别的" }],
    [approval, "", { header: "批准", choices: ["A"] }],
    [approval, "别的", "needs-choice"],
  ];
  for (const [prompt, text, answer] of rows) expect(answerNow(start(), prompt, text)).toEqual(answer);
});

test("typing and choosing replace each other, ticks add up", () => {
  const picked = chosen(typed(start(), single, "写了一半"), 1);
  expect(currentStep(picked)).toEqual({ draft: "", checked: [], highlighted: 1, picked: 1, answer: undefined });
  expect(currentStep(typed(picked, single, "改主意")).picked).toBe(null);
  expect(currentStep(typed(picked, single, "  ")).picked).toBe(1);
  const both = toggled(toggled(start(), multi, 1), multi, 0);
  expect(currentStep(both).checked).toEqual(["B", "A"]);
  expect(currentStep(toggled(both, multi, 1)).checked).toEqual(["A"]);
  expect(currentStep(moved(start(), single, -1)).highlighted).toBe(1);
  expect(moved(start(), free, 1)).toEqual(start());
});

test("the next open step comes round, and a step shows its answer again", () => {
  const prompts = [multi, single, free];
  const last = wentTo(start(3), prompts, 2);
  const one = answered(last, free, { header: "填写", text: "好" }, "好");
  expect(nextOpenStep(one)).toBe(0);
  const two = answered(wentTo(one, prompts, 0), multi, { header: "多选", choices: ["B"] }, "");
  const back = wentTo(wentTo(two, prompts, 1), prompts, 0);
  expect([currentStep(back).checked, currentStep(back).highlighted]).toEqual([["B"], 1]);
  const done = skipped(wentTo(back, prompts, 1), single);
  expect(nextOpenStep(done)).toBe(null);
  expect(finalAnswers(done, prompts, [])).toEqual([
    { header: "多选", choices: ["B"] },
    { header: "单选", skipped: true },
    { header: "填写", text: "好" },
  ]);
});

test("a card that gains or loses a question keeps the other answers", () => {
  const state = typed(wentTo(start(2), [free, free], 1), free, "第二题");
  expect(currentStep(fitted(state, 3)).draft).toBe("第二题");
  expect(fitted(state, 1).step).toBe(0);
});
