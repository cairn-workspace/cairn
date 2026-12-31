import { expect, test } from "nsh/test";
import { formatMessageTime, phaseLabel } from "../../src/lib/format";
import { TOOL_NAMES } from "../../../../packages/shared/src/protocol/tool-names";
import { activityLabel, groupTitle, resolveTraceLocale, TRACE_TEXT, toolTitle, turnTitle } from "../../src/lib/trace-text";
import { shellTokens } from "../../src/lib/shell-tokens";
import { splitReply } from "../../src/lib/message-attachments";
import {
  childrenOf,
  describeTool,
  extractMessageWorkSteps,
  groupOarRecords,
  placeCoordinatorWork,
} from "../../src/lib/work-trace";
import { createRichTimelineFixture } from "./rich-timeline-fixture";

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
  expect(activityLabel({ phase: "tool", tool: "web_search" }, "zh")).toBe(toolTitle(describeTool("web_search"), "zh"));
  expect(activityLabel({ phase: "tool", tool: "ask_user" }, "zh")).toBe("");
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
  expect(steps[0].steps?.[0].exitCode).toBe(1);
  expect(steps[0].steps?.[0].detail).toBe("");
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
  expect(finished[1].durationMs).toBe(8000);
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

test("trace titles follow the chosen language, and Chinese like the rest of the app until one is chosen", () => {
  expect(resolveTraceLocale("en")).toBe("en");
  expect(resolveTraceLocale("zh")).toBe("zh");
  expect(resolveTraceLocale(null)).toBe("zh");
  expect([turnTitle(false, 88000, "zh"), turnTitle(false, 88000, "en")]).toEqual(["用时 1\u00a0分 28\u00a0秒", "Worked for 1m 28s"]);
  expect([turnTitle(false, 120000, "zh"), turnTitle(false, 120000, "en")]).toEqual(["用时 2\u00a0分", "Worked for 2m"]);
  const step = (name: string) => ({ key: name, kind: "tool" as const, detail: "", status: "done" as const, ...describeTool(name) });
  const mixed = [step("run_command"), step("call_helper"), step("LatestNews")];
  expect(groupTitle(mixed, false, "zh")).toBe("运行 1 条命令、调用助手和LatestNews");
  expect(groupTitle(mixed, false, "en")).toBe("Run a command, call helper and LatestNews");
  expect(Object.keys(TRACE_TEXT.zh.activity)).toEqual(Object.keys(TRACE_TEXT.en.activity));
});

const ran = (globalSeq: number, tool: string, input: unknown, output: unknown = "ok") => ({
  sessionId: "w",
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: globalSeq * 1000,
  kind: "tool" as const,
  payload: { callId: String(globalSeq), stage: "ended", result: "ok", tool, input, output },
});

test("every runtime's file tools name what they did and to which file", () => {
  const root = "/Users/me/.cairn/workspaces/AhuDW_oryUaZ/";
  const steps = groupOarRecords([
    ran(1, "view_file", { Path: `${root}apps/web/src/app.css` }),
    ran(2, "edit_file", { Path: `${root}apps/web/src/app.css`, Target: "a\nb", Replacement: "a\nc" }, [
      { type: "other", value: { type: "diff", path: `${root}apps/web/src/app.css`, newText: "whole file" } },
    ]),
    ran(3, "write_to_file", { TargetFile: `${root}notes.md`, CodeContent: "hello" }),
    ran(4, "call_mcp_tool", { ServerName: "cairn", ToolName: "attach_file", Arguments: { path: `${root}r.html` } }),
    ran(5, "call_mcp_tool", { ServerName: "linear", ToolName: "list_issues", Arguments: {} }),
    ran(6, "Read", { file_path: "/Users/me/Library/Application Support/tool/cache/steps/73/media_0.png" }),
  ])[0].steps;
  expect(steps?.map((s) => [toolTitle(s, "zh"), s.command ?? ""])).toEqual([
    ["读取", "apps/web/src/app.css"],
    ["编辑", "apps/web/src/app.css"],
    ["写入", "notes.md"],
    ["上传附件", "r.html"],
    ["Linear", "list_issues"],
    ["读取", "…/steps/73/media_0.png"],
  ]);
  expect(steps?.[1].input).toBe("apps/web/src/app.css\n- a\n- b\n+ a\n+ c");
  expect(steps?.[1].detail).toBe("");
  expect(steps?.[2].input).toBe("notes.md\nhello");
  expect(groupTitle(steps ?? [], false, "zh")).toBe("读取 2 个文件、编辑 1 个文件、写入 1 个文件、上传附件和调用 Linear");
});

test("a write cut short by the record limit still reads as a file, not as broken JSON", () => {
  const path = "/Users/me/.cairn/workspaces/Ahu/scripts/verify.mjs";
  const step = groupOarRecords([
    ran(1, "write_file", '{"Content":"import a from \'b\';\\nconst c = \\"d\\";\\nconst cut', [
      { type: "other", value: { type: "diff", path, newText: "…" } },
    ]),
  ])[0].steps?.[0];
  expect(step?.command).toBe("scripts/verify.mjs");
  expect(step?.input).toBe("scripts/verify.mjs\nimport a from 'b';\nconst c = \"d\";\nconst cut");
});

test("protocol labels a worker writes for the server never reach the owner", () => {
  const reply = (text: string, running = false) =>
    groupOarRecords([{ ...ran(1, "", {}), kind: "assistant" as const, payload: { text } }], running)[0]?.text;
  expect(reply("做完了。\n\nHAND_BACK: 不在范围\nHAND_BACK_SCOPE: part")).toBe("做完了。");
  expect(reply("结论\n\nNEEDS_OWNER: 请选一个方案")).toBe("结论\n\n请选一个方案");
  expect(reply("**NEEDS_OWNER:** 请选一个方案")).toBe("请选一个方案");
  expect(reply("**NEEDS_OWNER: 请选一个方案**")).toBe("**请选一个方案**");
  expect(reply("正在收尾\nHAND_BA", true)).toBe("正在收尾");
  expect(reply("```\nNEEDS_OWNER: x\n```")).toBe("```\nNEEDS_OWNER: x\n```");
  expect(reply("HAND_BACK: 不在范围")).toBe(undefined);
});

test("a file attached to a reply stands on its own between the words around it", () => {
  const parts = splitReply("报告：\n\n![验收报告](attachment:team/oar-1.html)\n\n- 完\n![图](attachment:team/oar-2.png)");
  expect(parts.map((p) => (p.kind === "text" ? p.text : p.kind === "diagram" ? p.source : p.kind === "ui" ? p.node.name : p.kind === "widget" ? p.title : `${p.kind}:${p.attachmentId}:${p.label}`))).toEqual([
    "报告：",
    "file:oar-1:验收报告",
    "- 完",
    "image:oar-2:图",
  ]);
});

const at = (globalSeq: number, time: number, kind: "user" | "assistant" | "lifecycle", payload: Record<string, unknown>) => ({
  sessionId: "w",
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: time,
  kind,
  payload,
});

test("a turn's time runs from its start to its end, not from its first tool", () => {
  const rows = groupOarRecords([
    at(1, 0, "user", { control: "prompt", text: "做" }),
    at(2, 10_000, "lifecycle", { event: "turn_started" }),
    { ...ran(3, "bash", { command: "ls" }), at: 40_000 },
    at(4, 50_000, "assistant", { text: "好了" }),
    at(5, 71_000, "lifecycle", { event: "turn_ended" }),
    at(6, 100_000, "user", { control: "prompt", text: "再做" }),
    { ...ran(7, "bash", { command: "ls" }), at: 130_000 },
    at(8, 131_000, "assistant", { text: "也好了" }),
    at(9, 158_000, "lifecycle", { event: "turn_ended" }),
  ]);
  expect(rows.filter((r) => r.kind === "work").map((r) => r.durationMs)).toEqual([61_000, 58_000]);
});

test("a turn whose start is not loaded yet claims no time", () => {
  const cut = [
    { ...ran(201, "bash", { command: "ls" }), at: 40_000 },
    at(202, 45_000, "assistant", { text: "好了" }),
    at(203, 71_000, "lifecycle", { event: "turn_ended" }),
  ];
  const row = groupOarRecords(cut)[0];
  expect(row.durationMs).toBe(undefined);
  expect(turnTitle(false, row.durationMs, "zh")).toBe("已处理");
  const whole = groupOarRecords([at(200, 1_000, "lifecycle", { event: "turn_started" }), ...cut]);
  expect(whole[0].durationMs).toBe(70_000);
});

test("a question asked through a tool reads as the question and its options", () => {
  const step = groupOarRecords([
    ran(1, "call_mcp_tool", {
      ServerName: "cairn",
      ToolName: "ask_user",
      Arguments: {
        questions: [
          { question: "如何继续？", options: [{ label: "重试合并", description: "先修权限" }, { label: "暂缓" }] },
        ],
      },
    }),
  ])[0].steps?.[0];
  expect(toolTitle(step!, "zh")).toBe("向你提问");
  expect(step?.command).toBe("如何继续？");
  expect(step?.input).toBe("如何继续？\n1. 重试合并 — 先修权限\n2. 暂缓");
});

test("a shell command splits into the program, its arguments and its operators", () => {
  expect(shellTokens("A=1 printf 'a | b' | sort -r && ls").filter((t) => t.text.trim()).map((t) => [t.kind, t.text])).toEqual([
    ["argument", "A=1"],
    ["program", "printf"],
    ["argument", "'a | b'"],
    ["operator", "|"],
    ["program", "sort"],
    ["argument", "-r"],
    ["operator", "&&"],
    ["program", "ls"],
  ]);
});

test("the runtime's own wording around a command's output is left out, its exit code kept", () => {
  const shown = (output: string, tool = "run_command") => {
    const step = groupOarRecords([
      { ...ran(1, tool, { CommandLine: "ls" }), payload: { ...ran(1, tool, { CommandLine: "ls" }).payload, output } },
    ])[0].steps?.[0];
    return [step?.status, step?.exitCode, step?.detail];
  };
  expect(shown("Command exited with code 0.\n\nCommand output:\nfile\n")).toEqual(["done", undefined, "file\n"]);
  expect(shown("Command exited with code 2.\n\nCommand output:\nno such file")).toEqual(["failed", 2, "no such file"]);
  expect(shown("Command exited with code 0.")).toEqual(["done", undefined, ""]);
  expect(shown("Command exited with code 2.", "view_file")).toEqual(["done", undefined, "Command exited with code 2."]);
});

test("Coordinator steps: an interrupted one is marked stopped, memory housekeeping stays out, unfinished work goes last", () => {
  const at = (globalSeq: number, kind: string, payload: Record<string, unknown>) => ({ sessionId: "c", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: globalSeq * 1000, kind, payload }) as never;
  const messages = [{ id: "u", role: "user", content: "问", createdAt: 500 }, { id: "a", role: "assistant", content: "答", createdAt: 9000 }] as never;
  const run = (n: number, callId: string, stage: string) => at(n, "tool", { callId, stage, tool: "bash", input: { command: callId }, ...(stage === "ended" ? { result: "ok" } : {}) });
  const records = [run(1, "one", "started"), run(2, "one", "ended"), run(3, "cut", "started"), at(4, "lifecycle", { event: "turn_aborted" }), at(10, "user", { control: "prompt", input: [{ type: "text", text: "[memory_flush]\nSave" }] }), run(11, "flush", "ended"), at(12, "user", { text: "再来" }), run(13, "live", "started")];
  const placed = placeCoordinatorWork(messages, records, true);
  expect(placed.before.get("a")?.steps.map((s) => [s.command, s.status])).toEqual([["one", "done"], ["cut", "stopped"]]);
  expect(placed.before.get("a")?.state).toBe("stopped");
  expect(placed.trailing?.steps.map((s) => s.command)).toEqual(["live"]);
  expect(placed.trailing?.state).toBe("active");
  expect(placeCoordinatorWork(messages, records, false).trailing?.state).toBe("stopped");
});

test("one turn has one block of work: what the Coordinator said on the way is inside it, its last words stay outside", () => {
  const at = (globalSeq: number, kind: string, payload: Record<string, unknown>) => ({ sessionId: "c", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: globalSeq * 1000, kind, payload }) as never;
  const call = (n: number, callId: string, stage: string) => at(n, "tool", { callId, stage, tool: "bash", input: { command: callId }, ...(stage === "ended" ? { result: "ok" } : {}) });
  const said = (id: string, role: string, createdAt: number) => ({ id, role, content: id, createdAt });
  const records = [
    at(1, "user", { text: "拆成两个" }), at(2, "thinking", { content: { kind: "text", text: "先看" } }), at(3, "raw", { frameType: "message_update" }), at(3, "thinking", { content: { kind: "text", text: "清楚" } }), at(4, "assistant", { text: 'way\n<replies>["next"]</replies>' }),
    call(5, "one", "started"), call(6, "one", "ended"), call(8, "two", "started"), call(9, "two", "ended"),
    at(10, "thinking", { thinking: "收尾" }), at(11, "assistant", { text: "end" }), at(13, "thinking", { thinking: "多余" }), at(14, "lifecycle", { event: "turn_ended" }),
  ];
  const messages = [said("ask", "user", 900), said("way", "assistant", 5500), said("mid", "assistant", 7000), said("end", "assistant", 12_000)];
  const placed = placeCoordinatorWork(messages as never, records, false);
  expect([...placed.folded]).toEqual(["way", "mid"]);
  expect([...placed.before].map(([id, w]) => [id, w.steps.map((s) => s.command ?? s.detail)])).toEqual([["end", ["先看清楚", "way", "one", "mid", "two", "收尾"]]]);
  expect(placed.trailing).toBe(undefined);
  const live = placeCoordinatorWork(messages.slice(0, 2) as never, records.slice(0, 4), true);
  expect([...placed.folded].length > live.folded.size).toBe(true);
  expect(live.trailing?.state).toBe("active");
});

test("resuming a session replays its old calls, and none of them shows a second time", () => {
  const at = (globalSeq: number, runEpoch: number, kind: string, payload: Record<string, unknown>) => ({ sessionId: "c", runEpoch, oarSeq: globalSeq, globalSeq, at: globalSeq * 1000, kind, payload }) as never;
  const call = (n: number, epoch: number, callId: string, stage: string) => at(n, epoch, "tool", { callId, stage, tool: "bash", ...(stage === "ended" ? { result: "ok" } : {}) });
  const records = [
    at(1, 1, "user", { text: "一" }), call(2, 1, "a", "started"), call(3, 1, "a", "ended"), at(4, 1, "lifecycle", { event: "turn_ended" }),
    call(20, 2, "a", "started"), call(21, 2, "older", "started"), at(22, 2, "user", { text: "二" }), call(23, 2, "b", "started"), at(24, 2, "lifecycle", { event: "turn_ended", outcome: "completed" }),
  ];
  const said = (id: string, role: string, createdAt: number) => ({ id, role, content: id, createdAt });
  const placed = placeCoordinatorWork([said("u1", "user", 500), said("a1", "assistant", 5000), said("u2", "user", 19_000), said("a2", "assistant", 30_000)] as never, records, false);
  expect([...placed.before].map(([id, w]) => [id, w.steps.length, w.state, w.steps[0]!.status])).toEqual([["a1", 1, undefined, "done"], ["a2", 1, undefined, "done"]]);
});

test("the time on Coordinator steps leaves out the hours between turns, and older turns wait for their messages", () => {
  const at = (globalSeq: number, seconds: number, kind: string, payload: Record<string, unknown>) => ({ sessionId: "c", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: seconds * 1000, kind, payload }) as never;
  const call = (n: number, seconds: number, callId: string, stage: string) => at(n, seconds, "tool", { callId, stage, tool: "bash", ...(stage === "ended" ? { result: "ok" } : {}) });
  const records = [
    at(1, 1, "user", { text: "更早" }), call(2, 2, "old", "started"), call(3, 3, "old", "ended"),
    at(4, 100, "user", { text: "巡检" }), call(5, 101, "a", "started"), call(6, 103, "a", "ended"),
    at(7, 9000, "user", { text: "巡检" }), call(8, 9001, "b", "started"), call(9, 9005, "b", "ended"),
  ];
  const messages = [{ id: "m", role: "assistant", content: "早", createdAt: 50_000 }, { id: "n", role: "user", content: "在吗", createdAt: 9_100_000 }] as never;
  const placed = placeCoordinatorWork(messages, records, false);
  expect([...placed.before].map(([id, w]) => [id, w.steps.length, w.durationMs])).toEqual([["n", 2, 8000]]);
});

test("the time on a Coordinator turn runs from its start to its answer, like a worker's", () => {
  const at = (globalSeq: number, seconds: number, kind: string, payload: Record<string, unknown>) => ({ sessionId: "c", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: seconds * 1000, kind, payload }) as never;
  const call = (n: number, seconds: number, callId: string, stage: string) => at(n, seconds, "tool", { callId, stage, tool: "bash", ...(stage === "ended" ? { result: "ok" } : {}) });
  const said = (id: string, role: string, seconds: number) => ({ id, role, content: id, createdAt: seconds * 1000 });
  const records = [
    at(1, 10, "user", { text: "一" }), call(2, 15, "a", "started"), call(3, 16, "a", "ended"), at(4, 37, "lifecycle", { event: "turn_ended" }),
    at(5, 100, "user", { text: "二" }), call(6, 104, "b", "started"), call(7, 105, "b", "ended"), at(8, 109, "lifecycle", { event: "turn_ended" }),
  ];
  const placed = placeCoordinatorWork([said("u1", "user", 9), said("a1", "assistant", 37), said("u2", "user", 99), said("a2", "assistant", 109)] as never, records, false);
  expect([...placed.before].map(([id, w]) => [id, w.durationMs])).toEqual([["a1", 27_000], ["a2", 9000]]);
});

test("a tool reached through a deferring wrapper goes by its own name", () => {
  const at = (globalSeq: number, kind: string, payload: Record<string, unknown>) => ({ sessionId: "c", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: globalSeq * 1000, kind, payload }) as never;
  const [work] = groupOarRecords([
    at(1, "tool", { callId: "a", stage: "started", tool: "DeferExecuteTool", input: { toolName: "mcp__cairn__dispatch_task", params: { title: "修复登录" } } }),
    at(2, "tool", { callId: "a", stage: "ended", result: "ok" }),
  ]);
  expect([work!.steps![0]!.title, work!.steps![0]!.command]).toEqual(["Dispatch Worker", "修复登录"]);
});

test("bookkeeping between two pieces of a thought leaves it one thought, and thoughts alone never read as still thinking", () => {
  const at = (globalSeq: number, kind: string, payload: Record<string, unknown>) => ({ sessionId: "c", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: globalSeq * 1000, kind, payload }) as never;
  const user = { id: "u", role: "user", content: "问", createdAt: 500 };
  const records = [
    at(1, "thinking", { text: "两个任务标题" }),
    at(2, "lifecycle", { event: "control_accepted" }),
    at(3, "thinking", { text: "一样" }),
    at(4, "tool", { callId: "look", stage: "started", tool: "bash", input: { command: "ls" } }),
  ];
  const steps = placeCoordinatorWork([user] as never, records, true).trailing?.steps ?? [];
  expect(steps.map((s) => [s.kind, s.detail, s.underway])).toEqual([["thinking", "两个任务标题一样", false], ["tool", "", undefined]]);
  expect(groupOarRecords(records, true)[0]?.steps?.length).toBe(2);
  const thought = (detail: string, durationMs: number) => ({ key: detail, kind: "thinking", title: "Thinking", detail, icon: "message", durationMs, underway: false }) as never;
  expect(groupTitle([thought("一", 2000), thought("二", 3000)], true, "zh")).toBe("思考了 5\u00a0秒");
});

test("a question shown as a card is not repeated among the steps", () => {
  const at = (globalSeq: number, payload: Record<string, unknown>) => ({ sessionId: "c", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: globalSeq * 1000, kind: "tool", payload }) as never;
  const card = { kind: "ask_user_question", requestId: "q1", status: "pending", questions: [{ header: "渠道", question: "走哪个渠道？", options: [{ label: "稳定版" }] }] };
  const user = { id: "u", role: "user", content: "问", createdAt: 500 };
  const records = [at(1, { callId: "look", stage: "ended", tool: "bash", input: { command: "ls" }, result: "ok" }), at(2, { callId: "ask", stage: "started", tool: "AskUserQuestion", input: {} })];
  const asked = placeCoordinatorWork([user, { id: "q", role: "assistant", content: JSON.stringify(card), createdAt: 2500 }] as never, records, true);
  expect(asked.before.get("q")?.steps.map((s) => s.command)).toEqual(["ls"]);
  expect(asked.trailing).toBe(undefined);
  expect(placeCoordinatorWork([user] as never, records, true).trailing?.steps.length).toBe(2);
});

test("merges pre- and post-ask_user steps into one turn block with the card in chronological middle and excludes ask_user wait time", () => {
  const at = (globalSeq: number, seconds: number, kind: string, payload: Record<string, unknown>) =>
    ({ sessionId: "c", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: seconds * 1000, kind, payload }) as never;
  const call = (n: number, startSec: number, endSec: number, callId: string, tool: string, input: Record<string, unknown> = {}) => [
    at(n, startSec, "tool", { callId, stage: "started", tool, input }),
    at(n + 1, endSec, "tool", { callId, stage: "ended", result: "ok" }),
  ];
  const card = {
    kind: "ask_user_question",
    requestId: "q-g02",
    status: "answered",
    questions: [{ header: "离线", question: "等它上线还是改派？", options: [{ label: "等它上线" }] }],
    answers: [{ header: "离线", choices: ["等它上线"] }],
  };
  const records = [
    at(1, 0.8, "user", { text: "帮我派到 macmini" }),
    ...call(2, 2.0, 8.0, "pre", "bash", { command: "ls" }),
    ...call(4, 8.0, 11.0, "ask", "AskUserQuestion"),
    ...call(6, 13.0, 52.0, "post", "bash", { command: "pwd" }),
    at(8, 56.0, "lifecycle", { event: "turn_ended" }),
  ];
  const messages = [
    { id: "u", role: "user", content: "帮我派到 macmini", createdAt: 800 },
    { id: "q", role: "assistant", content: JSON.stringify(card), createdAt: 8900 },
    { id: "a", role: "assistant", content: "已挂起等待上线。", createdAt: 56_000 },
  ] as never;
  const placed = placeCoordinatorWork(messages, records, false);
  expect(placed.folded.has("q")).toBe(true);
  expect([...placed.before.keys()]).toEqual(["a"]);
  const group = placed.before.get("a")!;
  expect(group.steps.map((s) => (s.kind === "card" ? `card:${s.cardMessageId}` : s.command))).toEqual([
    "ls",
    "card:q",
    "pwd",
  ]);
  // Total wall time = 56000 - 800 = 55200ms; minus ask_user wait (11000 - 8000 = 3000ms) = 52200ms
  expect(group.durationMs).toBe(52_200);
});

test("excludes long ask_user park wait from elapsed duration when no post-card tools run", () => {
  const at = (globalSeq: number, seconds: number, kind: string, payload: Record<string, unknown>) =>
    ({ sessionId: "c", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: seconds * 1000, kind, payload }) as never;
  const call = (n: number, startSec: number, endSec: number, callId: string, tool: string, input: Record<string, unknown> = {}) => [
    at(n, startSec, "tool", { callId, stage: "started", tool, input }),
    at(n + 1, endSec, "tool", { callId, stage: "ended", result: "ok" }),
  ];
  const card = {
    kind: "ask_user_question",
    requestId: "q-g04",
    status: "answered",
    questions: [{ header: "频率", question: "多久查一次？", options: [{ label: "10 分钟" }] }],
    answers: [{ header: "频率", choices: ["10 分钟"] }],
  };
  const records = [
    at(1, 6.0, "user", { text: "盯着注册接口" }),
    ...call(2, 12.0, 22.0, "pre", "bash", { command: "ls" }),
    ...call(4, 22.0, 92.0, "ask", "AskUserQuestion"),
    at(6, 95.0, "lifecycle", { event: "turn_ended" }),
  ];
  const messages = [
    { id: "u", role: "user", content: "盯着注册接口", createdAt: 6000 },
    { id: "q", role: "assistant", content: JSON.stringify(card), createdAt: 22_500 },
    { id: "a", role: "assistant", content: "已按选项设好。", createdAt: 95_000 },
  ] as never;
  const placed = placeCoordinatorWork(messages, records, false);
  expect(placed.folded.has("q")).toBe(true);
  expect([...placed.before.keys()]).toEqual(["a"]);
  const group = placed.before.get("a")!;
  expect(group.steps.map((s) => (s.kind === "card" ? `card:${s.cardMessageId}` : s.command))).toEqual([
    "ls",
    "card:q",
  ]);
  // Wall time = 95000 - 6000 = 89000ms; minus 70000ms ask_user park wait = 19000ms
  expect(group.durationMs).toBe(19_000);
});

test("a message's time names the day once it is no longer today", () => {
  const now = new Date(2026, 11, 22, 20, 0).getTime();
  const shown = [
    new Date(2026, 11, 22, 7, 5),
    new Date(2026, 11, 21, 23, 59),
    new Date(2026, 11, 16, 9, 30),
    new Date(2026, 11, 15, 9, 30),
    new Date(2025, 11, 15, 9, 30),
  ].map((d) => formatMessageTime(d.getTime(), now));
  expect(shown).toEqual(["07:05", "昨天 23:59", "周三 09:30", "12 月 15 日 09:30", "2025 年 12 月 15 日 09:30"]);
  expect(formatMessageTime(undefined, now)).toBe("");
});

test("tool outputs unwrap double-encoded MCP envelopes and pretty-print JSON while keeping shell output raw", () => {
  const rec = (globalSeq: number, kind: string, payload: Record<string, unknown>) =>
    ({ sessionId: "c", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: globalSeq * 1000, kind, payload }) as never;
  const user = { id: "u", role: "user", content: "check", createdAt: 500 };
  const doubleWrapped = JSON.stringify({
    content: [{ type: "text", text: JSON.stringify({ action: "search", results: [], total: 0 }) }],
  });
  const records = [
    rec(1, "user", { text: "check" }),
    rec(2, "tool", { callId: "c1", stage: "started", tool: "cairn / memory_search", input: { action: "search", query: "release" } }),
    rec(3, "tool", { callId: "c1", stage: "ended", result: "ok", content: [{ type: "text", text: doubleWrapped }] }),
    rec(4, "tool", { callId: "c2", stage: "started", tool: "cairn / list_tasks", input: {} }),
    rec(5, "tool", { callId: "c2", stage: "ended", result: "ok", content: [{ type: "text", text: '{"summary":"1 up_next","total":1}' }] }),
    rec(6, "tool", { callId: "c3", stage: "started", tool: "bash", input: { command: "echo ok" } }),
    rec(7, "tool", { callId: "c3", stage: "ended", result: "ok", content: [{ type: "text", text: '{"ok":true}' }] }),
    rec(8, "tool", { callId: "c4", stage: "started", tool: "cairn / read_doc", input: {} }),
    rec(9, "tool", { callId: "c4", stage: "ended", result: "ok", content: [{ type: "text", text: "Found 3 matches" }] }),
    rec(10, "tool", { callId: "c5", stage: "started", tool: "cairn / broken_json", input: {} }),
    rec(11, "tool", { callId: "c5", stage: "ended", result: "ok", content: [{ type: "text", text: '{"broken":' }] }),
  ];
  const steps = placeCoordinatorWork([user] as never, records, true).trailing?.steps ?? [];
  expect(steps.map((s) => s.detail)).toEqual([
    JSON.stringify({ action: "search", results: [], total: 0 }, null, 2),
    JSON.stringify({ summary: "1 up_next", total: 1 }, null, 2),
    '{"ok":true}',
    "Found 3 matches",
    '{"broken":',
  ]);
});

test("resolveTraceLocale normalizes BCP-47 English locales and describeTool formats MCP tools (#7260)", () => {
  expect(resolveTraceLocale("en")).toBe("en");
  expect(resolveTraceLocale("en-US")).toBe("en");
  expect(resolveTraceLocale("en-GB")).toBe("en");
  expect(resolveTraceLocale("zh-CN")).toBe("zh");
  expect(resolveTraceLocale(undefined)).toBe("zh");
  expect(describeTool("mcp__github__create_issue")).toEqual({ title: "GitHub · create_issue", icon: "plug" });
  expect(describeTool("connector_linear__list_issues")).toEqual({ title: "Linear · list_issues", icon: "plug" });
  expect(describeTool("connector_google_calendar__list_events")).toEqual({ title: "Google Calendar · list_events", icon: "plug" });
  expect(describeTool("mcp__github__github_create_pull_request").title).toBe("GitHub · create_pull_request");
  expect(describeTool("connector_google_calendar__google-calendar-list-events").title).toBe("Google Calendar · list-events");
  expect(describeTool("mcp__git__github_search").title).toBe("Git · github_search");
  expect(describeTool("mcp__linear__linear_").title).toBe("Linear · linear_");
  expect(describeTool("connector__notion__search_pages")).toEqual({ title: "Notion · search_pages", icon: "plug" });
  expect(describeTool("mcp__google_drive__search_files")).toEqual({ title: "Google Drive · search_files", icon: "plug" });
  expect(describeTool("mcp__cairn__dispatch_task")).toEqual({ tool: "dispatchTask", title: "Dispatch Worker", icon: "git-branch" });
  expect(describeTool("memory_write")).toEqual({ tool: "remember", title: "Remembered", icon: "sparkles" });
});

test("every tool Cairn has reads as words in both languages", () => {
  const unread = Object.values(TOOL_NAMES).filter((name) => {
    const called = describeTool(name);
    return called.title === name || toolTitle(called, "zh") === called.title;
  });
  expect(unread).toEqual([]);
  expect(activityLabel({ phase: "tool", tool: "open_thread" }, "zh")).toBe("新建对话");
  expect(activityLabel({ phase: "tool", tool: "ask_user" }, "zh")).toBe("");
});

test("merges rich timeline fixture steps around a mid-turn ask_user card and groups worker records", () => {
  const fixture = createRichTimelineFixture();
  const askCard = {
    kind: "ask_user_question",
    requestId: fixture.pendingQuestion.id,
    status: "answered",
    questions: fixture.pendingQuestion.questions,
    answers: [{ header: "Visual gate check", choices: ["Approve and capture"] }],
  };
  const messages = [
    fixture.coordinatorMessages[0],
    { id: "m-rich-ask", role: "assistant", content: JSON.stringify(askCard), createdAt: fixture.now - 117_000 },
    ...fixture.coordinatorMessages.slice(1),
  ] as never;
  const rec = (globalSeq: number, offsetMs: number, kind: string, payload: Record<string, unknown>) =>
    ({ sessionId: "c1", runEpoch: 1, oarSeq: globalSeq, globalSeq, at: fixture.now - offsetMs, kind, payload }) as never;
  const records = [
    rec(1, 120_000, "user", { text: fixture.coordinatorMessages[0].content }),
    rec(2, 119_000, "tool", { callId: "pre", stage: "started", tool: "bash", input: { command: "ls" } }),
    rec(3, 118_000, "tool", { callId: "pre", stage: "ended", result: "ok" }),
    rec(4, 117_500, "tool", { callId: "ask", stage: "started", tool: "AskUserQuestion", input: {} }),
    rec(5, 116_500, "tool", { callId: "ask", stage: "ended", result: "ok" }),
    rec(6, 116_000, "tool", { callId: "post", stage: "started", tool: "bash", input: { command: "pwd" } }),
    rec(7, 115_500, "tool", { callId: "post", stage: "ended", result: "ok" }),
    rec(8, 115_000, "lifecycle", { event: "turn_ended" }),
  ];
  const placed = placeCoordinatorWork(messages, records, false);
  expect(placed.folded.has("m-rich-ask")).toBe(true);
  const group = placed.before.get("m-rich-2")!;
  expect(group.steps.map((s) => (s.kind === "card" ? `card:${s.cardMessageId}` : s.command))).toEqual([
    "ls",
    "card:m-rich-ask",
    "pwd",
  ]);
  expect(group.durationMs).toBe(4_000);
  const workerGroups = groupOarRecords(fixture.workerRecords as never, true);
  expect(workerGroups.filter((g) => g.kind === "work").map((g) => g.steps?.length)).toEqual([3, 2]);
});

test("never folds standalone or cancelled ask_user cards when the turn has no work steps", () => {
  const cancelledCard = {
    kind: "ask_user_question",
    requestId: "ask-old-1",
    status: "cancelled",
    cancelKind: "superseded_by_message",
    questions: [{ header: "旧确认", question: "上一版方向是否继续？", options: [{ label: "继续" }] }],
    answers: null,
  };
  const answeredCard = {
    kind: "ask_user_question",
    requestId: "ask-standalone-1",
    status: "answered",
    questions: [{ header: "合并确认", question: "是否合并改动？", options: [{ label: "合并" }] }],
    answers: [{ header: "合并确认", text: "合并" }],
  };
  const messages = [
    { id: "m-u", role: "user", content: "核对进度", createdAt: 1_000 },
    { id: "q-cancel", role: "assistant", content: JSON.stringify(cancelledCard), createdAt: 2_000 },
    { id: "q-ans", role: "assistant", content: JSON.stringify(answeredCard), createdAt: 3_000 },
    { id: "m-a", role: "assistant", content: "已收到。", createdAt: 4_000 },
  ] as never;
  const placed = placeCoordinatorWork(messages, [], false);
  expect(placed.folded.size).toBe(0);
  expect(placed.before.size).toBe(0);
});
