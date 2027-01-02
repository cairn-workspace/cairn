import { expect, test } from "nsh/test";
import { type Foot, footOf, sameAsk, sameFoot, type WaitingQuestion } from "../src/lib/conversation-foot";
import type { QuestionCard } from "../src/lib/pending-question";

const card = (requestId: string, over: Partial<QuestionCard["questions"][number]> = {}): QuestionCard => ({
  requestId,
  status: "pending",
  questions: [{ header: "时间", question: "何时？", options: [{ label: "今天" }, { label: "明天" }], multiSelect: false, ...over }],
  answers: [], replaced: false, attachments: [],
});
const short: WaitingQuestion = { card: card("short"), threadId: "c1" };
const long: WaitingQuestion = { card: card("long", { multiSelect: true }), threadId: "c1" };
const approval: WaitingQuestion = { card: card("approval", { options: [{ label: "批准", decision: "approve" }, { label: "拒绝", decision: "refuse" }] }), threadId: null };

test("every combination of what waits shows one thing, and every question is a card", () => {
  const seen: string[] = [];
  for (const waiting of [[], [short], [long], [approval], [short, long], [long, short]])
    for (const replies of [[], ["好"]]) {
      const foot = footOf({ waiting, replies });
      const shown = foot.kind === "question" ? `question:${foot.card.requestId}+${foot.more}` : foot.kind;
      seen.push(`${waiting.map((one) => one.card.requestId).join(",") || "-"} ${replies.length} → ${shown}`);
    }
  expect(seen).toEqual([
    "- 0 → nothing",
    "- 1 → replies",
    "short 0 → question:short+0",
    "short 1 → question:short+0",
    "long 0 → question:long+0",
    "long 1 → question:long+0",
    "approval 0 → question:approval+0",
    "approval 1 → question:approval+0",
    "short,long 0 → question:short+1",
    "short,long 1 → question:short+1",
    "long,short 0 → question:long+1",
    "long,short 1 → question:long+1",
  ]);
});

test("a changed card is the same ask, another question is not", () => {
  const of = (...waiting: WaitingQuestion[]): Foot => footOf({ waiting, replies: [] });
  const edited: WaitingQuestion = { ...long, card: card("long", { multiSelect: true, question: "哪天？" }) };
  expect([sameAsk(of(long), of(edited)), sameFoot(of(long), of(edited))]).toEqual([true, false]);
  expect([sameAsk(of(long), of(long, short)), sameFoot(of(long), of(long, short))]).toEqual([true, false]);
  expect(sameAsk(of(long), of(short))).toBe(false);
  expect(sameAsk(of(long), of())).toBe(false);
  const replies = (...list: string[]) => footOf({ waiting: [], replies: list });
  expect([sameFoot(replies("好"), replies("好")), sameFoot(replies("好"), replies("不")), sameFoot(replies("好"), replies())]).toEqual([true, false, false]);
});
