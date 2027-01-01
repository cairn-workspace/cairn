import { expect, test } from "nsh/test";
import type { CairnMessage, OarStreamRecord } from "../../src/api/types";
import {
  extractMessageWorkSteps,
  groupOarRecords,
  placeCoordinatorWork,
} from "../../src/lib/work-trace";

const T0 = 1_700_000_000_000;

function rec(
  seq: number,
  offsetMs: number,
  kind: OarStreamRecord["kind"],
  payload: Record<string, unknown>,
): OarStreamRecord {
  return {
    sessionId: "sess-1",
    runEpoch: 1,
    globalSeq: seq,
    oarSeq: seq,
    kind,
    payload,
    at: T0 + offsetMs,
  };
}

function msg(id: string, role: "user" | "assistant", offsetMs: number, content: unknown = "ok"): CairnMessage {
  return {
    id,
    role,
    content,
    createdAt: T0 + offsetMs,
  };
}

test("groupOarRecords assigns systemKind for every kind of system input", () => {
  const items = groupOarRecords([
    rec(1, 0, "user", {
      text: "Scheduled follow-up you set earlier:\n\nFailed checks on PR #42",
      origin: "system",
    }),
    rec(2, 1000, "user", {
      text: "Check CI status now.",
      origin: { kind: "automation", source: "schedule" },
    }),
    rec(3, 2000, "user", {
      text: "Legacy scheduled wake",
      clientMessageId: "schedule-row-9",
    }),
    rec(4, 3000, "user", {
      text: "PR #42 check suite failed.",
      origin: { kind: "notification", source: "ci" },
    }),
    rec(5, 4000, "user", {
      text: "Automated watch event payload",
      origin: "system",
    }),
    rec(6, 5000, "user", {
      text: "The owner asked to merge this task, but main moved.",
      origin: { kind: "automation", source: "main-catch-up" },
    }),
    rec(7, 6000, "user", {
      text: "Owner reply",
      origin: { kind: "user", source: "owner" },
    }),
  ]);

  expect(items.map((item) => ({ sender: item.sender, systemKind: item.systemKind }))).toEqual([
    { sender: "system", systemKind: "schedule" },
    { sender: "system", systemKind: "schedule" },
    { sender: "system", systemKind: "schedule" },
    { sender: "system", systemKind: "notification" },
    { sender: "system", systemKind: "system" },
    { sender: "system", systemKind: "main-catch-up" },
    { sender: "owner", systemKind: undefined },
  ]);
});

test("placeCoordinatorWork drops trailing work row when wake closes with no_action_needed", () => {
  const messages: CairnMessage[] = [
    msg("u1", "user", 0, "Keep an eye on CI"),
    msg("a1", "assistant", 2000, "Watching CI."),
  ];
  const records: OarStreamRecord[] = [
    rec(1, 0, "user", { text: "Keep an eye on CI" }),
    rec(2, 1800, "assistant", { text: "Watching CI." }),
    rec(3, 2000, "lifecycle", { event: "turn_end", status: "completed" }),
    rec(4, 10_000, "user", { text: "[automation_wake]\nCheck CI status" }),
    rec(5, 10_500, "thinking", { text: "Checking current PR status..." }),
    rec(6, 11_000, "tool", { callId: "t1", name: "list_tasks", status: "running" }),
    rec(7, 12_000, "tool", { callId: "t1", name: "list_tasks", status: "completed", output: "[]" }),
    rec(8, 12_500, "tool", {
      callId: "t2",
      name: "no_action_needed",
      input: { reason: "nothing_new" },
      status: "running",
    }),
    rec(9, 13_000, "tool", { callId: "t2", status: "completed", output: { ok: true } }),
    rec(10, 13_100, "lifecycle", { event: "turn_end", status: "completed" }),
  ];

  const placed = placeCoordinatorWork(messages, records, false);
  expect(placed.trailing).toBeUndefined();
  expect(placed.before.size).toBe(0);
});

test("placeCoordinatorWork drops mid-conversation silent wake without attaching it to the next user message", () => {
  const messages: CairnMessage[] = [
    msg("u1", "user", 0, "Start"),
    msg("a1", "assistant", 2000, "Started."),
    msg("u2", "user", 20_000, "Any updates?"),
    msg("a2", "assistant", 24_000, "All green."),
  ];
  const records: OarStreamRecord[] = [
    rec(1, 0, "user", { text: "Start" }),
    rec(2, 2000, "lifecycle", { event: "turn_end", status: "completed" }),
    rec(3, 10_000, "user", { text: "[worker_completion]\nTask paused" }),
    rec(4, 11_000, "tool", { callId: "w1", name: "get_task", status: "completed", output: "{}" }),
    rec(5, 12_000, "tool", {
      callId: "w2",
      name: "mcp__cairn__no_action_needed",
      input: { reason: "internal_only" },
      status: "completed",
      output: { ok: true },
    }),
    rec(6, 12_100, "lifecycle", { event: "turn_end", status: "completed" }),
    rec(7, 20_000, "user", { text: "Any updates?" }),
    rec(8, 21_500, "tool", { callId: "q1", name: "list_tasks", status: "completed", output: "[]" }),
    rec(9, 24_000, "lifecycle", { event: "turn_end", status: "completed" }),
  ];

  const placed = placeCoordinatorWork(messages, records, false);
  expect(placed.before.get("u2")).toBeUndefined();
  expect(placed.before.get("a2")?.steps.length).toBe(1);
  expect(placed.trailing).toBeUndefined();
});

test("placeCoordinatorWork keeps turn work when no_action_needed failed and coordinator still replied", () => {
  const messages: CairnMessage[] = [
    msg("u1", "user", 0, "Check build"),
    msg("a1", "assistant", 5000, "Build failed on verify-core."),
  ];
  const records: OarStreamRecord[] = [
    rec(1, 0, "user", { text: "Check build" }),
    rec(2, 1000, "tool", { callId: "t1", name: "get_task", status: "completed", output: "{}" }),
    rec(3, 2000, "tool", {
      callId: "t2",
      name: "no_action_needed",
      status: "failed",
      isError: true,
      output: "error",
    }),
    rec(4, 5000, "lifecycle", { event: "turn_end", status: "completed" }),
  ];

  const placed = placeCoordinatorWork(messages, records, false);
  expect(placed.before.get("a1")?.steps.length).toBeGreaterThan(0);
});

test("extractMessageWorkSteps hides tool trace for silent assistant message ending in no_action_needed", () => {
  const silentMsg = msg("a-silent", "assistant", 1000, [
    { type: "tool_use", id: "c1", name: "list_tasks", input: {} },
    { type: "tool_result", id: "c1", content: "[]" },
    { type: "tool_use", id: "c2", name: "no_action_needed", input: { reason: "nothing_new" } },
    { type: "tool_result", id: "c2", content: "{\"ok\":true}" },
  ]);
  expect(extractMessageWorkSteps(silentMsg)).toEqual([]);
});
