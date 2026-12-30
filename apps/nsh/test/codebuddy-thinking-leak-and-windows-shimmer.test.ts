import { expect, test } from "nsh/test";
import type { CairnMessage, OarStreamRecord } from "../src/api/types";
import { groupOarRecords, placeCoordinatorWork } from "../src/lib/work-trace";

function rec(
  globalSeq: number,
  kind: OarStreamRecord["kind"],
  payload: Record<string, unknown>,
  at: number,
  sessionId = "s-cb",
  runEpoch = 1,
): OarStreamRecord {
  return { sessionId, runEpoch, globalSeq, oarSeq: globalSeq, kind, payload, at };
}

test("placeCoordinatorWork hides settled CodeBuddy post-reply thinking rows even after user sends follow-up", () => {
  const messages: CairnMessage[] = [
    { id: "m-user-1", role: "user", content: "hi", createdAt: 1_000 },
    { id: "m-assistant-1", role: "assistant", content: "Done answering.", createdAt: 2_000 },
    { id: "local-user-2", role: "user", content: "next question", createdAt: 3_000 },
  ];

  const records: OarStreamRecord[] = [
    rec(1, "user", { text: "hi" }, 1_000),
    rec(2, "assistant", { text: "Done answering." }, 2_000),
  ];
  let seq = 3;
  for (let i = 0; i < 12; i += 1) {
    records.push(rec(seq++, "thinking", { text: `Post-reply thought ${i + 1}` }, 2_100 + i * 50));
    records.push(rec(seq++, "assistant", { text: "   " }, 2_120 + i * 50));
  }
  records.push(rec(seq++, "lifecycle", { event: "turn_ended" }, 2_800));

  const placed = placeCoordinatorWork(messages, records, true);
  const allSteps = [
    ...[...placed.before.values()].flatMap((g) => g.steps),
    ...(placed.trailing?.steps ?? []),
  ];
  const leakedThinking = allSteps.filter((s) => s.kind === "thinking");
  expect(leakedThinking.length).toBe(0);
});

test("groupOarRecords and placeCoordinatorWork coalesce consecutive thinking chunks across empty assistant payloads", () => {
  const records: OarStreamRecord[] = [
    rec(1, "user", { text: "analyze" }, 1_000),
    rec(2, "thinking", { text: "step A" }, 1_100),
    rec(3, "assistant", { text: "" }, 1_150),
    rec(4, "thinking", { text: "step B" }, 1_200),
    rec(5, "assistant", { text: "   " }, 1_250),
    rec(6, "thinking", { text: "step C" }, 1_300),
    rec(7, "lifecycle", { event: "turn_ended" }, 1_400),
  ];

  const grouped = groupOarRecords(records, false);
  const groupedThinking = grouped
    .filter((item) => item.kind === "work")
    .flatMap((item) => (item.steps ?? []).filter((s) => s.kind === "thinking"));
  expect(groupedThinking.length).toBe(1);
  expect(groupedThinking[0]?.detail).toContain("step A");
  expect(groupedThinking[0]?.detail).toContain("step C");

  const messages: CairnMessage[] = [
    { id: "m-u1", role: "user", content: "analyze", createdAt: 1_000 },
    { id: "m-a1", role: "assistant", content: "final reply", createdAt: 2_000 },
  ];
  const placed = placeCoordinatorWork(messages, records, false);
  const placedThinking = (placed.before.get("m-a1")?.steps ?? []).filter((s) => s.kind === "thinking");
  expect(placedThinking.length).toBe(1);
  expect(placedThinking[0]?.detail).toContain("step A");
  expect(placedThinking[0]?.detail).toContain("step C");
});

test("placeCoordinatorWork coalesces non-adjacent thinking steps when last step in group is thinking", () => {
  const records: OarStreamRecord[] = [
    rec(1, "user", { text: "analyze" }, 1_000),
    rec(2, "thinking", { text: "first chunk" }, 1_100),
    rec(3, "checkpoint", { text: "working" }, 1_150),
    rec(4, "thinking", { text: "second chunk" }, 1_200),
    rec(5, "lifecycle", { event: "turn_ended" }, 1_300),
  ];
  const messages: CairnMessage[] = [
    { id: "m-u1", role: "user", content: "analyze", createdAt: 1_000 },
    { id: "m-a1", role: "assistant", content: "done", createdAt: 2_000 },
  ];
  const placed = placeCoordinatorWork(messages, records, false);
  const thinkingSteps = (placed.before.get("m-a1")?.steps ?? []).filter((s) => s.kind === "thinking");
  expect(thinkingSteps.length).toBe(1);
  expect(thinkingSteps[0]?.detail).toContain("first chunk");
  expect(thinkingSteps[0]?.detail).toContain("second chunk");
});

test("groupOarRecords coalesces consecutive thinking steps across settled turn boundary in the same work group", () => {
  const records: OarStreamRecord[] = [
    rec(1, "user", { text: "analyze" }, 1_000),
    rec(2, "thinking", { text: "first thought" }, 1_100),
    rec(3, "lifecycle", { event: "turn_ended" }, 1_200),
    rec(4, "thinking", { text: "second thought" }, 1_300),
  ];

  const grouped = groupOarRecords(records, false);
  const thinkingSteps = grouped
    .filter((item) => item.kind === "work")
    .flatMap((item) => (item.steps ?? []).filter((s) => s.kind === "thinking"));
  expect(thinkingSteps.length).toBe(1);
  expect(thinkingSteps[0]?.detail).toContain("first thought");
  expect(thinkingSteps[0]?.detail).toContain("second thought");
});
