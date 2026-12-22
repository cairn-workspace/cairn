import { expect, test } from "nsh/test";
import { phaseLabel } from "./src/lib/format";
import { groupTitle, resolveTraceLocale, TRACE_TEXT, turnTitle } from "./src/lib/trace-text";
import {
  activityLabel,
  childrenOf,
  extractMessageWorkSteps,
  groupOarRecords,
} from "./src/lib/work-trace";

test("coordinator keeps each parallel result on its own call", () => {
  const steps = extractMessageWorkSteps({
    id: "m",
    role: "assistant",
    content: [
      { type: "toolCall", id: "a", name: "grep", input: { pattern: "one" } },
      { type: "toolCall", id: "b", name: "grep", input: { pattern: "two" } },
      { type: "toolResult", toolCallId: "b", content: "B" },
      { type: "toolResult", toolCallId: "a", content: "A" },
    ],
  });
  expect(steps.map((s) => s.detail).join(",")).toBe("A,B");
});

test("helper identity is independent of todos and native agents", () => {
  const s = { id: "h", kind: "helper", runtime: "pi", status: "active", parentSessionId: "a" };
  expect(
    childrenOf("a", [
      s,
      { ...s, id: "h2", parentSessionId: "b" },
      { ...s, id: "w", kind: "worker" },
    ]).map((x) => x.id),
  ).toEqual(["h"]);
});
test("status stays separate from failure output and model activity", () => {
  expect(activityLabel({ phase: "tool", tool: "dispatch_task" }, "zh")).toBe("正在派发任务");
  expect(activityLabel({ phase: "retrying", attempt: 2 }, "zh")).toBe("正在重试 · 2");
  const r = {
    sessionId: "s",
    runEpoch: 1,
    oarSeq: 1,
    globalSeq: 1,
    at: 1,
    kind: "tool" as const,
    payload: { callId: "1", stage: "started", tool: "bash" },
  };
  const steps = groupOarRecords([
    r,
    { ...r, globalSeq: 2, payload: { callId: "1", stage: "ended", result: "failed", exitCode: 1 } },
    { ...r, globalSeq: 3, payload: { ...r.payload, agentPath: ["agent"] } },
    { ...r, globalSeq: 4, runEpoch: 2 },
  ]);
  expect(steps[0].steps?.length).toBe(2);
  expect(steps[0].steps?.[0].detail).toBe("Exit code: 1");
  expect(steps.length).toBe(2);
});
test("a thought chunk after a reply cannot absorb the final answer or reopen a settled trace", () => {
  const base = { sessionId: "w", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: 1 };
  const rows = groupOarRecords(
    [
      {
        ...base,
        kind: "tool",
        payload: { tool: "bash", stage: "ended", callId: "a", result: "ok" },
      },
      { ...base, globalSeq: 2, kind: "assistant", payload: { text: "完成" } },
      { ...base, globalSeq: 3, kind: "thinking", payload: { content: "unused" } },
      { ...base, globalSeq: 4, kind: "lifecycle", payload: { event: "turn_ended" } },
    ],
    true,
  );
  expect(rows.map((x) => x.kind).join(",")).toBe("work,assistant");
});
test("three overlapping calls produce three named rows with matched inputs and outputs", () => {
  const phases = ["started", "input", "ended"];
  const records = Array.from({ length: 9 }, (_, i) => {
    const stage = phases[Math.floor(i / 3)];
    const id = i % 3;
    const payload =
      stage === "started"
        ? { tool: "grep", input: "{}" }
        : stage === "input"
          ? {
              input: JSON.stringify({
                pattern: "briefing",
                path: ["apps/server/src", "packages/shared/src", "AGENTS.md"][id],
              }),
            }
          : { result: "ok", content: "Found " + [8, 7, 1][id] + " matches" };
    return {
      sessionId: "sample",
      runEpoch: 1,
      oarSeq: i + 1,
      globalSeq: i + 69,
      at: 100 + i,
      kind: "tool" as const,
      payload: { ...payload, stage, callId: "call" + id },
    };
  });
  const result = groupOarRecords(records, true);
  expect(result.length).toBe(1);
  expect(result[0].steps?.map((s) => [s.title, s.command, s.detail, s.status])).toEqual([
    ["Search", "apps/server/src", "Found 8 matches", "done"],
    ["Search", "packages/shared/src", "Found 7 matches", "done"],
    ["Search", "AGENTS.md", "Found 1 matches", "done"],
  ]);
});

test("a dispatched prompt shows once, in the owner's own words, though the runtime echoes it", () => {
  const input = "[Forwarded verbatim from the owner]\n> 依次读取\n> 三个文件\n[End of forwarded owner message]\n\nBriefing for the worker";
  const at = (globalSeq: number, kind: "user" | "tool", payload: Record<string, unknown>) => ({
    sessionId: "w1", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: 1000 * globalSeq, kind, payload,
  });
  const rows = groupOarRecords([
    at(1, "user", { control: "prompt", input }),
    at(2, "tool", { stage: "started", callId: "c1", tool: "mcp__cairn__call_helper" }),
    at(3, "user", { event: "user_message", input }),
    at(4, "tool", { stage: "ended", callId: "c1", result: "ok" }),
    at(5, "user", { clientMessageId: "m1", text: "再看一遍" }),
    at(6, "user", { control: "prompt", input: "再看一遍" }),
    at(7, "user", { event: "user_message", input: "再看一遍" }),
  ]);
  expect(rows.map((r) => [r.kind, r.text])).toEqual([
    ["user", "依次读取\n三个文件"],
    ["work", ""],
    ["user", "再看一遍"],
  ]);
  expect(rows[1].steps?.map((s) => [s.title, s.status])).toEqual([["Call Helper", "done"]]);
});

test("a message sent mid-command leaves the command running, and the owner's stop marks it stopped", () => {
  const at = (globalSeq: number, kind: "user" | "tool" | "lifecycle", payload: Record<string, unknown>) => ({
    sessionId: "w1", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: 1000 * globalSeq, kind, payload,
  });
  const steered = [
    at(1, "user", { control: "prompt", input: "跑测试" }),
    at(2, "lifecycle", { event: "turn_active" }),
    at(3, "tool", { stage: "started", callId: "c1", tool: "Bash", input: { command: "sleep 60" } }),
    at(4, "user", { clientMessageId: "m1", text: "跑完告诉我" }),
    at(5, "user", { control: "steer", input: "跑完告诉我" }),
  ];
  const states = (records: Parameters<typeof groupOarRecords>[0], active: boolean) =>
    groupOarRecords(records, active).map((r) => [r.kind, r.state, r.steps?.map((s) => [s.title, s.status])]);
  expect(states(steered, true)).toEqual([
    ["user", undefined, undefined],
    ["work", "active", [["Run Command", "running"]]],
    ["user", undefined, undefined],
  ]);
  expect(states([...steered, at(6, "lifecycle", { event: "turn_aborted", reason: "owner_abort" })], true)).toEqual([
    ["user", undefined, undefined],
    ["work", "stopped", [["Run Command", "running"]]],
    ["user", undefined, undefined],
  ]);
  const finished = groupOarRecords([...steered, at(9, "tool", { stage: "ended", callId: "c1", result: "ok", output: "ok" })], true);
  expect(finished.map((r) => r.kind)).toEqual(["user", "work", "user"]);
  expect(finished[1].steps?.map((s) => [s.title, s.status, s.detail])).toEqual([["Run Command", "done", "ok"]]);
  expect(finished[1].durationMs).toBe(6000);
});

test("a stopped task is labelled in Chinese", () => {
  expect(phaseLabel("stopped")).toBe("已停止");
});

test("the git receipt written after a turn does not fold the final reply away", () => {
  const at = (globalSeq: number, kind: "assistant" | "tool" | "lifecycle", payload: Record<string, unknown>) => ({
    sessionId: "w1", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: 1000 * globalSeq, kind, payload,
  });
  const rows = groupOarRecords([
    at(1, "tool", { stage: "started", callId: "c1", tool: "Bash", input: { command: "ls" } }),
    at(2, "tool", { stage: "ended", callId: "c1", result: "ok" }),
    at(3, "assistant", { text: "三个文件都在。" }),
    at(4, "lifecycle", { event: "turn_ended", outcome: "completed" }),
    at(5, "tool", { type: "git_receipt", name: "git_receipt", title: "Git receipt", stage: "ended", result: "ok" }),
  ]);
  expect(rows.map((r) => [r.kind, r.text, r.steps?.length])).toEqual([
    ["work", "", 1],
    ["assistant", "三个文件都在。", undefined],
  ]);
});

test("trace titles follow the chosen language, and the system's until one is chosen", () => {
  expect(resolveTraceLocale("en", "zh-CN")).toBe("en");
  expect(resolveTraceLocale("zh", "en-US")).toBe("zh");
  expect(resolveTraceLocale(null, "zh-Hans-CN")).toBe("zh");
  expect(resolveTraceLocale(null, "ja-JP")).toBe("en");
  expect([turnTitle(false, 88000, "zh"), turnTitle(false, 88000, "en")]).toEqual(["用时 1 分 28 秒", "Worked for 1m 28s"]);
  expect([turnTitle(false, 120000, "zh"), turnTitle(false, 120000, "en")]).toEqual(["用时 2 分", "Worked for 2m"]);
  const step = (title: string) => ({ key: title, kind: "tool" as const, title, detail: "", status: "done", icon: "plug" as const });
  const mixed = [step("Run Command"), step("Call Helper"), step("ToolSearch")];
  expect(groupTitle(mixed, false, "zh")).toBe("运行命令 · 调用助手 · ToolSearch（3）");
  expect(groupTitle(mixed, false, "en")).toBe("Run Command · Call Helper · ToolSearch (3)");
  expect(Object.keys(TRACE_TEXT.zh.activity)).toEqual(Object.keys(TRACE_TEXT.en.activity));
});
