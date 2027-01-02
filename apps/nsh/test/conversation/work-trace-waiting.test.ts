import { expect, test } from "nsh/test";
import type { CairnMessage, OarStreamRecord } from "../../src/api/types";
import { groupOarRecords, placeCoordinatorWork } from "../../src/lib/work-trace";
import { deriveWorkTraceDisclosure, INITIAL_WORK_TRACE_UI_STATE } from "../../src/lib/work-trace-disclosure";

type Part = [OarStreamRecord["kind"], Record<string, unknown>];
const turn = (...parts: Part[]): OarStreamRecord[] =>
  parts.map(([kind, payload], i) => ({ sessionId: "s1", runEpoch: 1, oarSeq: i + 1, globalSeq: i + 1, at: 1_000 * (i + 1), kind, payload }));
const call = (id: string, tool: string): Part[] => [
  ["tool", { stage: "started", callId: id, tool, input: "{}" }],
  ["tool", { stage: "ended", callId: id, content: [{ type: "text", text: "done" }], result: "ok" }],
];
const ended: Part = ["lifecycle", { event: "turn_ended", outcome: "completed" }];
const asked = turn(["user", { text: "继续" }], ...call("c1", "bash"), ...call("c2", "ask_user"), ["assistant", { text: "等待你的决定。" }], ended);
const workStates = (records: OarStreamRecord[], asking: boolean) =>
  groupOarRecords(records, false, undefined, asking).flatMap((row) => (row.kind === "work" ? [row.state] : []));

test("a turn that waits for an answer keeps its steps open and folds once it is over", () => {
  expect(workStates(asked, true)).toEqual(["waiting"]);
  expect(workStates(asked, false)).toEqual([undefined]);
  const inputs = { hasHeader: false, hasLabel: false, stepCount: 2, didWork: true, singleQuietStep: false };
  const waiting = deriveWorkTraceDisclosure({ ...inputs, state: "waiting" }, INITIAL_WORK_TRACE_UI_STATE);
  expect([waiting.open, waiting.hideTrigger]).toEqual([true, true]);
  const over = deriveWorkTraceDisclosure({ ...inputs, state: undefined, everActive: true }, INITIAL_WORK_TRACE_UI_STATE);
  expect([over.open, over.hideTrigger]).toEqual([false, false]);
});

test("only the turn that asked stays open, not the ones before it", () => {
  const later = [...turn(["user", { text: "先看看" }], ...call("a1", "bash"), ["assistant", { text: "看完了。" }], ended), ...asked].map((rec, i) => ({
    ...rec,
    oarSeq: i + 1,
    globalSeq: i + 1,
    at: 1_000 * (i + 1),
  }));
  expect(workStates(later, true)).toEqual([undefined, "waiting"]);
});

test("a turn held by an approval stays open until the approval is answered", () => {
  const approval: Part = ["approval", { stage: "requested", requestId: "r1", title: "运行 rm", options: [{ optionId: "allow", label: "允许" }] }];
  const held: Part[] = [["user", { text: "继续" }], ...call("c1", "bash"), approval];
  expect(workStates(turn(...held), false)).toEqual(["waiting"]);
  expect(workStates(turn(...held, ["approval", { stage: "answered", requestId: "r1", answerLabel: "允许" }]), false)).toEqual([undefined]);
  expect(workStates(turn(...held, ended), false)).toEqual([undefined]);
});

test("a stopped turn stays stopped even while its question is still listed", () => {
  const stopped = turn(["user", { text: "继续" }], ...call("c1", "bash"), ["lifecycle", { event: "turn_ended", outcome: "cancelled" }]);
  expect(workStates(stopped, true)).toEqual(workStates(stopped, false));
});

test("the Coordinator's steps before its own question stay open too", () => {
  const card = { kind: "ask_user_question", requestId: "q1", status: "pending", questions: [{ header: "渠道", question: "走哪个渠道？", options: [{ label: "稳定版" }] }] };
  const messages: CairnMessage[] = [
    { id: "u", role: "user", content: "问", createdAt: 500 },
    { id: "q", role: "assistant", content: JSON.stringify(card), createdAt: 4_500 },
  ];
  expect(placeCoordinatorWork(messages, asked, false, true).before.get("q")?.state ?? placeCoordinatorWork(messages, asked, false, true).trailing?.state).toBe("waiting");
  const over = placeCoordinatorWork(messages, asked, false, false);
  expect(over.before.get("q")?.state ?? over.trailing?.state).toBe(undefined);
});
