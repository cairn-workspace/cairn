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

test("every combination of what waits shows one thing", () => {
  const seen: string[] = [];
  for (const waiting of [[], [short], [long], [approval], [short, long], [long, short]])
    for (const quick of [true, false])
      for (const replies of [[], ["好"]]) {
        const foot = footOf({ waiting, quick, replies });
        const shown = foot.kind === "question" ? `question:${foot.card.requestId}+${foot.more}` : foot.kind === "quick" ? `quick:${foot.card.requestId}` : foot.kind;
        seen.push(`${waiting.map((one) => one.card.requestId).join(",") || "-"} ${quick ? "quick" : "card"} ${replies.length} → ${shown}`);
      }
  expect(seen).toEqual([
    "- quick 0 → nothing",
    "- quick 1 → replies",
    "- card 0 → nothing",
    "- card 1 → replies",
    "short quick 0 → quick:short",
    "short quick 1 → quick:short",
    "short card 0 → question:short+0",
    "short card 1 → question:short+0",
    "long quick 0 → question:long+0",
    "long quick 1 → question:long+0",
    "long card 0 → question:long+0",
    "long card 1 → question:long+0",
    "approval quick 0 → question:approval+0",
    "approval quick 1 → question:approval+0",
    "approval card 0 → question:approval+0",
    "approval card 1 → question:approval+0",
    "short,long quick 0 → quick:short",
    "short,long quick 1 → quick:short",
    "short,long card 0 → question:short+1",
    "short,long card 1 → question:short+1",
    "long,short quick 0 → question:long+1",
    "long,short quick 1 → question:long+1",
    "long,short card 0 → question:long+1",
    "long,short card 1 → question:long+1",
  ]);
});

test("a changed card is the same ask, another question is not", () => {
  const of = (...waiting: WaitingQuestion[]): Foot => footOf({ waiting, quick: false, replies: [] });
  const edited: WaitingQuestion = { ...long, card: card("long", { multiSelect: true, question: "哪天？" }) };
  expect([sameAsk(of(long), of(edited)), sameFoot(of(long), of(edited))]).toEqual([true, false]);
  expect([sameAsk(of(long), of(long, short)), sameFoot(of(long), of(long, short))]).toEqual([true, false]);
  expect(sameAsk(of(long), of(short))).toBe(false);
  expect(sameAsk(of(long), of())).toBe(false);
  const replies = (...list: string[]) => footOf({ waiting: [], quick: true, replies: list });
  expect([sameFoot(replies("好"), replies("好")), sameFoot(replies("好"), replies("不")), sameFoot(replies("好"), replies())]).toEqual([true, false, false]);
});
