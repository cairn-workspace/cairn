import { expect, test } from "nsh/test";
import type { OarStreamRecord } from "../src/api/types";
import { groupOarRecords } from "../src/lib/work-trace";

const REPORT = "| 场景 | 改前 | 改后 |\n|---|---|---|\n| 常用模型 | 有 | 没有 |";

function turn(...parts: [OarStreamRecord["kind"], Record<string, unknown>][]): OarStreamRecord[] {
  return parts.map(([kind, payload], i) => ({
    sessionId: "s1",
    runEpoch: 1,
    oarSeq: i + 1,
    globalSeq: i + 1,
    at: 1_000 * (i + 1),
    kind,
    payload,
  }));
}
const call = (id: string, name: string, input: unknown, result = "ok"): [OarStreamRecord["kind"], Record<string, unknown>][] => [
  ["tool", { stage: "started", callId: id, tool: name, input: JSON.stringify(input) }],
  ["tool", { stage: "ended", callId: id, content: [{ type: "text", text: "done" }], result }],
];
const ask = { ServerName: "cairn-worker", ToolName: "ask_user", Arguments: { questions: [{ question: "怎么继续？", options: ["A", "B"] }] } };
const textsOf = (records: OarStreamRecord[]) => groupOarRecords(records).flatMap((item) => (item.kind === "assistant" ? [item.text] : []));

test("the report written before a question stays in the conversation", () => {
  const records = turn(
    ["user", { text: "继续" }],
    ...call("c1", "run_command", { CommandLine: "git log" }),
    ["assistant", { text: REPORT }],
    ...call("c2", "ask_user", { questions: [] }, "failed"),
    ...call("c3", "read_file", { Path: "ask_user.json" }),
    ...call("c4", "call_mcp_tool", ask),
    ["assistant", { text: "等待你的决定。" }],
    ["lifecycle", { event: "turn_ended", outcome: "completed" }],
  );
  expect(textsOf(records)).toEqual([REPORT, "等待你的决定。"]);
  expect(groupOarRecords(records).map((item) => item.kind)).toEqual(["user", "work", "assistant", "assistant"]);
});

test("the same holds when the question is asked through the tool bridge at once", () => {
  const records = turn(["user", { text: "继续" }], ["assistant", { text: REPORT }], ...call("c1", "call_mcp_tool", ask));
  expect(textsOf(records)).toEqual([REPORT]);
});

test("a remark before other work stays a step of that work", () => {
  const records = turn(
    ["user", { text: "继续" }],
    ["assistant", { text: "我先看提交记录。" }],
    ...call("c1", "run_command", { CommandLine: "git log" }),
    ...call("c2", "call_mcp_tool", ask),
    ["assistant", { text: "等待你的决定。" }],
    ["lifecycle", { event: "turn_ended", outcome: "completed" }],
  );
  expect(textsOf(records)).toEqual(["等待你的决定。"]);
});
