import { expect, test } from "nsh/test";
import { buildAppsAfterByMessage, buildConversationFindBlocks, buildConversationReadLines, placedWorkEqual, placedWorkMapEqual } from "../../src/features/conversation/conversation-timeline";
import {
  OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY,
  OAR_TOOL_PAYLOAD_TRUNCATED_KEY,
} from "../../../../packages/shared/src/protocol/stream";
import type { CairnMessage, OarStreamRecord } from "../../src/api/types";
import {
  groupOarRecords,
  interleaveCoordinatorWork,
  placeCoordinatorWork,
  projectConversationTimeline,
  projectWorkTrace,
} from "../../src/lib/work-trace";

const rec = (
  globalSeq: number,
  kind: OarStreamRecord["kind"],
  at: number,
  payload: Record<string, unknown>,
  sessionId = "sess-1",
  runEpoch = 1,
): OarStreamRecord => ({
  sessionId,
  runEpoch,
  oarSeq: globalSeq,
  globalSeq,
  at,
  kind,
  payload,
});

const msg = (
  id: string,
  role: CairnMessage["role"],
  createdAt: number,
  content: unknown,
): CairnMessage => ({
  id,
  role,
  content,
  createdAt: new Date(createdAt).toISOString(),
});

test("folds usage records onto Coordinator PlacedWork and projects tokenUsage identically to Worker", () => {
  const records: OarStreamRecord[] = [
    rec(1, "user", 1000, { text: "check status" }),
    rec(2, "tool", 1200, {
      toolCallId: "c1",
      toolName: "bash",
      arguments: { command: "ls" },
      status: "completed",
      output: "ok",
    }),
    rec(3, "usage", 1500, { inputTokens: 120, outputTokens: 40, cacheReadTokens: 30, cacheWriteTokens: 10 }),
    rec(4, "usage", 1800, { input: 80, output: 20 }),
    rec(5, "assistant", 2000, { text: "Done." }),
    rec(6, "lifecycle", 2100, { event: "turn_ended" }),
  ];
  const messages: CairnMessage[] = [
    msg("m-u1", "user", 1000, "check status"),
    msg("m-a1", "assistant", 2000, "Done."),
  ];

  const workerItems = groupOarRecords(records, false);
  const workerWork = workerItems.find((item) => item.kind === "work");
  const coord = placeCoordinatorWork(messages, records, false);
  const placed = coord.before.get("m-a1");

  expect(workerWork?.tokenUsage).toEqual({
    input: 200,
    output: 60,
    cacheRead: 30,
    cacheWrite: 10,
    total: 300,
  });
  expect(placed?.tokenUsage).toEqual(workerWork?.tokenUsage);
  expect(projectWorkTrace({ kind: "placed", work: placed! }).tokenUsage).toEqual(workerWork?.tokenUsage);
  expect(projectWorkTrace({ kind: "oar", item: workerWork! }).tokenUsage).toEqual(workerWork?.tokenUsage);
});

test("a wake that ends in silence leaves no work row; the owner's own turn keeps it", () => {
  const silentTurn = (from: number, at: number) => [
    rec(from, "user", at, { text: "[automation_wake] checks passed" }),
    rec(from + 1, "tool", at + 100, { toolCallId: `r${from}`, toolName: "read", arguments: { path: "a.md" }, status: "completed", output: "a" }),
    rec(from + 2, "tool", at + 200, {
      toolCallId: `n${from}`,
      toolName: "call_mcp_tool",
      arguments: { ServerName: "cairn-coordinator", ToolName: "no_action_needed", Arguments: { reason: "already_reported" } },
      status: "completed",
      output: "{}",
    }),
    rec(from + 3, "lifecycle", at + 300, { event: "turn_completed" }),
  ];
  const first = [msg("m-u1", "user", 1_000, "hi"), msg("m-a1", "assistant", 2_000, "Hello.")];
  const answered = [rec(1, "user", 1_000, { text: "hi" }), rec(2, "assistant", 2_000, { text: "Hello." })];

  const wake = placeCoordinatorWork(first, [...answered, ...silentTurn(3, 60_000)], false);
  expect(wake.trailing).toBeUndefined();

  const later = [...first, msg("m-a2", "assistant", 120_500, "Merged.")];
  const next = placeCoordinatorWork(
    later,
    [
      ...answered,
      ...silentTurn(3, 60_000),
      rec(7, "user", 120_000, { text: "[automation_wake] merged" }),
      rec(8, "tool", 120_100, { toolCallId: "s", toolName: "grep", arguments: { pattern: "x" }, status: "completed", output: "" }),
    ],
    false,
  );
  expect(next.before.get("m-a2")?.steps.map((step) => step.tool)).toEqual(["search"]);

  const asked = [...first, msg("m-u2", "user", 59_000, "and now?")];
  expect(placeCoordinatorWork(asked, [...answered, ...silentTurn(3, 60_000)], false).trailing).toBeDefined();
});

test("preserves truncatedRecord sourceRef on Coordinator tool steps just like Worker", () => {
  const records: OarStreamRecord[] = [
    rec(1, "user", 1000, { text: "read big log" }),
    rec(2, "tool", 1300, {
      toolCallId: "c-trunc",
      toolName: "read",
      arguments: { path: "big.log" },
      status: "completed",
      output: "x".repeat(200),
      [OAR_TOOL_PAYLOAD_TRUNCATED_KEY]: true,
      [OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY]: 50000,
    }),
    rec(3, "assistant", 2000, { text: "Read it." }),
  ];
  const messages: CairnMessage[] = [
    msg("m-u1", "user", 1000, "read big log"),
    msg("m-a1", "assistant", 2000, "Read it."),
  ];

  const workerStep = groupOarRecords(records, false).find((i) => i.kind === "work")?.steps?.[0];
  const coordStep = placeCoordinatorWork(messages, records, false).before.get("m-a1")?.steps[0];

  expect(workerStep?.truncatedRecords).toEqual([
    { sessionId: "sess-1", globalSeq: 2, originalChars: 50000, hasInput: true, hasOutput: true },
  ]);
  expect(coordStep?.truncatedRecords).toEqual(workerStep?.truncatedRecords);
});

test("treats abort_requested/cancelled/stopped lifecycle events consistently as stopped across Coordinator and Worker", () => {
  const records: OarStreamRecord[] = [
    rec(1, "user", 1000, { text: "run build" }),
    rec(2, "tool", 1200, {
      toolCallId: "c-run",
      toolName: "bash",
      arguments: { command: "pnpm build" },
      status: "running",
    }),
    rec(3, "lifecycle", 1600, { event: "abort_requested" }),
  ];
  const messages: CairnMessage[] = [msg("m-u1", "user", 1000, "run build")];

  const workerWork = groupOarRecords(records, true).find((i) => i.kind === "work");
  const coord = placeCoordinatorWork(messages, records, true);

  expect(workerWork?.state).toBe("stopped");
  expect(coord.trailing?.state).toBe("stopped");
});

test("projectConversationTimeline exposes a single projection entry point for both worker and coordinator modes", () => {
  const records: OarStreamRecord[] = [
    rec(1, "user", 1000, { text: "hi" }),
    rec(2, "tool", 1200, { toolCallId: "c1", toolName: "bash", arguments: { command: "pwd" }, status: "completed", output: "/" }),
    rec(3, "assistant", 1500, { text: "at /" }),
  ];
  const messages: CairnMessage[] = [
    msg("m-u1", "user", 1000, "hi"),
    msg("m-a1", "assistant", 1500, "at /"),
  ];

  const worker = projectConversationTimeline({ mode: "worker", records, active: false });
  expect(worker.mode).toBe("worker");
  expect(worker.items.some((i) => i.kind === "work")).toBe(true);

  const coordinator = projectConversationTimeline({ mode: "coordinator", messages, records, running: false });
  expect(coordinator.mode).toBe("coordinator");
  expect(coordinator.before.get("m-a1")?.steps.length).toBe(1);

  const empty = projectConversationTimeline({ mode: "coordinator", messages: [], records: [], running: false });
  expect(empty.before.size).toBe(0);
  expect(empty.trailing).toBeUndefined();
});

test("placedWorkEqual and placedWorkMapEqual detect structural equality and step drift", () => {
  const base = projectConversationTimeline({
    mode: "coordinator",
    messages: [msg("m-u1", "user", 1000, "hi"), msg("m-a1", "assistant", 1500, "done")],
    records: [
      rec(1, "user", 1000, { text: "hi" }),
      rec(2, "tool", 1200, { toolCallId: "c1", toolName: "bash", arguments: { command: "ls" }, status: "completed", output: "ok" }),
      rec(3, "assistant", 1500, { text: "done" }),
    ],
    running: false,
  });
  const copy = projectConversationTimeline({
    mode: "coordinator",
    messages: [msg("m-u1", "user", 1000, "hi"), msg("m-a1", "assistant", 1500, "done")],
    records: [
      rec(1, "user", 1000, { text: "hi" }),
      rec(2, "tool", 1200, { toolCallId: "c1", toolName: "bash", arguments: { command: "ls" }, status: "completed", output: "ok" }),
      rec(3, "assistant", 1500, { text: "done" }),
    ],
    running: false,
  });
  expect(placedWorkMapEqual(base.before, copy.before)).toBe(true);

  const w1 = base.before.get("m-a1")!;
  const mutated = { ...w1, durationMs: w1.durationMs + 50 };
  expect(placedWorkEqual(w1, mutated)).toBe(false);
  expect(placedWorkMapEqual(base.before, new Map([["m-a1", mutated]]))).toBe(false);

  const appsMap = buildAppsAfterByMessage(
    [msg("m-1", "assistant", 1000, "a"), msg("m-2", "assistant", 2000, "b")],
    {
      forReply: new Map([["m-1", [{ todoId: "t-1" }]], ["m-2", [{ todoId: "t-1" }]]]),
      standaloneBefore: new Map([["m-1", [{ todoId: "t-2" }]]]),
    },
  );
  expect(appsMap.get("m-1")).toEqual(["t-2"]);
  expect(appsMap.get("m-2")).toEqual(["t-1"]);
});

test("buildConversationFindBlocks and buildConversationReadLines route by ConversationSurfaceMode", () => {
  const workerItems = projectConversationTimeline({
    mode: "worker",
    records: [
      rec(1, "user", 1000, { text: "worker prompt" }),
      rec(2, "assistant", 1500, { text: "worker reply" }),
    ],
    active: false,
  }).items;
  const visibleMessages: CairnMessage[] = [
    msg("m-u1", "user", 1000, "chief prompt"),
    msg("m-a1", "assistant", 1500, "chief reply"),
  ];

  const workerBlocks = buildConversationFindBlocks({ mode: "worker", groupedOar: workerItems, visibleMessages });
  expect(workerBlocks.some((b) => b.text.includes("worker reply"))).toBe(true);
  expect(workerBlocks.some((b) => b.text.includes("chief reply"))).toBe(false);

  const chiefBlocks = buildConversationFindBlocks({ mode: "chief", groupedOar: workerItems, visibleMessages });
  expect(chiefBlocks.some((b) => b.text.includes("chief reply"))).toBe(true);
  expect(chiefBlocks.some((b) => b.text.includes("worker reply"))).toBe(false);

  const workerLines = buildConversationReadLines({ mode: "worker", groupedOar: workerItems, visibleMessages });
  expect(workerLines).toEqual([
    { from: "owner", text: "worker prompt" },
    { from: "agent", text: "worker reply" },
  ]);

  const chiefLines = buildConversationReadLines({ mode: "chief", groupedOar: workerItems, visibleMessages });
  expect(chiefLines).toEqual([
    { from: "owner", text: "chief prompt" },
    { from: "agent", text: "chief reply" },
  ]);
});

test("keeps prior turn non-stopped across Coordinator and Worker on internal ACP steer restart (#8546)", () => {
  const records: OarStreamRecord[] = [
    rec(1, "user", 1000, { text: "inspect build" }),
    rec(2, "tool", 1200, {
      toolCallId: "c-acp-1",
      toolName: "bash",
      arguments: { command: "pnpm test" },
      status: "running",
    }),
    rec(3, "lifecycle", 1500, { event: "abort_requested", reason: "steer_restart", steerRestart: true }),
    rec(4, "lifecycle", 1550, { event: "turn_ended", outcome: "aborted", reason: "steer_restart", steerRestart: true }),
    rec(5, "user", 1600, { text: "focus on unit tests only", control: "steer" }),
    rec(6, "tool", 1700, {
      toolCallId: "c-acp-2",
      toolName: "bash",
      arguments: { command: "pnpm test:unit" },
      status: "running",
    }),
  ];
  const messages: CairnMessage[] = [
    msg("m-u1", "user", 1000, "inspect build"),
    msg("m-u2", "user", 1600, "focus on unit tests only"),
  ];

  const workerWork = groupOarRecords(records, true).filter((i) => i.kind === "work");
  const coord = placeCoordinatorWork(messages, records, true);

  expect(workerWork.length).toBeGreaterThan(0);
  expect(workerWork.some((w) => w.state === "stopped")).toBe(false);
  expect(coord.trailing?.state).not.toBe("stopped");
  expect([...coord.before.values()].some((w) => w.state === "stopped")).toBe(false);
});

test("interleaveCoordinatorWork keeps the same keyed work row across trailing -> before handoff", () => {
  const userMsg = msg("m-u1", "user", 1000, "check repo");
  const replyMsg = msg("m-a1", "assistant", 3000, "all green");
  const records: OarStreamRecord[] = [
    rec(1, "user", 1000, { text: "check repo" }),
    rec(2, "tool", 1200, {
      toolCallId: "c1",
      toolName: "read",
      arguments: { path: "README.md" },
      status: "completed",
      output: "hello",
    }),
  ];

  const live = placeCoordinatorWork([userMsg], records, true);
  const liveRows = interleaveCoordinatorWork([userMsg], live.before, live.trailing);
  const liveWorkRow = liveRows.find((r) => r.kind === "work");

  const settled = placeCoordinatorWork([userMsg, replyMsg], [...records, rec(3, "assistant", 3000, { text: "all green" })], false);
  const settledRows = interleaveCoordinatorWork([userMsg, replyMsg], settled.before, settled.trailing);
  const settledWorkRow = settledRows.find((r) => r.kind === "work");

  expect(liveWorkRow).toBeDefined();
  expect(settledWorkRow).toBeDefined();
  expect(settledWorkRow?.key).toBe(liveWorkRow?.key);
  expect(settledRows.map((r) => r.kind)).toEqual(["message", "work", "message"]);
});

test("placeCoordinatorWork keeps a stable PlacedWork key when a leading empty thinking step is filtered on settle", () => {
  const userMsg = msg("m-u1", "user", 1000, "inspect");
  const replyMsg = msg("m-a1", "assistant", 2200, "done");
  const liveRecords: OarStreamRecord[] = [
    rec(1, "user", 1000, { text: "inspect" }),
    rec(2, "thinking", 1050, { text: "" }),
  ];
  const live = placeCoordinatorWork([userMsg], liveRecords, true);
  expect(live.trailing?.key).toBe("sess-1-1-2");

  const settledRecords: OarStreamRecord[] = [
    ...liveRecords,
    rec(3, "tool", 1300, {
      toolCallId: "c1",
      toolName: "read",
      arguments: { path: "AGENTS.md" },
      status: "completed",
      output: "ok",
    }),
    rec(4, "assistant", 2200, { text: "done" }),
  ];
  const settled = placeCoordinatorWork([userMsg, replyMsg], settledRecords, false);
  expect(settled.before.get("m-a1")?.key).toBe("sess-1-1-2");
});
