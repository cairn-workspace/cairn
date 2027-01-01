import { computed, effect } from "nsh";
import { expect, test } from "nsh/test";
import type { OarStreamRecord } from "../src/api/types";
import { createOarWsMultiplexer } from "../src/lib/oar-ws-multiplexer";
import {
  capLiveRecords,
  createOarRecordBatcher,
  isBatchableStreamRecord,
  joinNewestPage,
  mergeRecords,
  MAX_LIVE_OAR_RECORDS,
} from "../src/lib/record-stream";
import { forgetAllRecords, recallRecords, REMEMBERED_TASKS, rememberRecords, withinCap } from "../src/lib/record-memory";
import { foldRecords } from "../../../packages/shared/src/protocol/stream-fold";
import { groupOarRecords } from "../src/lib/work-trace";
import {
  followTaskSteps,
  taskSteps,
} from "../src/store/app-store/oar-streams";
import { hostConfig } from "../src/store/app-store/state";
import {
  disposeAllTaskThreads,
  taskThreadOf,
  taskThreads,
} from "../src/store/app-store/task-threads";

const BASE_AT = 1_798_700_000_000;

function mkRec(
  seq: number,
  kind: OarStreamRecord["kind"],
  payload: Record<string, unknown> = {},
  sessionId = "s-perf",
): OarStreamRecord {
  return {
    sessionId,
    runEpoch: 1,
    globalSeq: seq,
    oarSeq: seq,
    at: BASE_AT + seq * 10,
    kind,
    payload,
  } as OarStreamRecord;
}

test("capLiveRecords bounds live stream arrays while preserving hasEarlier globalSeq > 1", () => {
  expect(MAX_LIVE_OAR_RECORDS).toBe(1500);
  const input = Array.from({ length: 2500 }, (_, i) => mkRec(i + 1, "thinking", { text: `t${i}` }));
  const capped = capLiveRecords(input);
  expect(capped).toHaveLength(MAX_LIVE_OAR_RECORDS);
  expect(capped[0]?.globalSeq).toBe(1001);
  expect(capped.at(-1)?.globalSeq).toBe(2500);

  const small = input.slice(0, 100);
  expect(capLiveRecords(small)).toBe(small);
});

const word = (seq: number) =>
  mkRec(seq, "thinking", { frameType: "agent_thought_chunk", content: { kind: "text", text: `${seq} ` } });
const words = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => word(from + i));

test("a long thought does not push the conversation out of the live view", () => {
  let live = [mkRec(1, "user", { text: "ask" }), mkRec(2, "tool", { toolCallId: "a", stage: "started" })];
  for (let from = 3; from < 5000; from += 50) live = capLiveRecords(mergeRecords(live, words(from, from + 49)));
  expect(live.map((r) => r.kind)).toEqual(["user", "tool", "thinking"]);
});

test("a page that overlaps what is shown repeats no word and loses none", () => {
  const all = [mkRec(1, "user", { text: "ask" }), ...words(2, 60)];
  const whole = JSON.stringify(foldRecords(all));
  const shown = mergeRecords([], all.slice(0, 30));
  expect(JSON.stringify(joinNewestPage(shown, foldRecords(all)))).toBe(whole);
  expect(JSON.stringify(mergeRecords(foldRecords(all), all.slice(20, 40)))).toBe(whole);
  expect(JSON.stringify(mergeRecords(shown, all.slice(30)))).toBe(whole);
});

test("what a task showed is kept for the newest tasks, with a cursor that leaves no gap", () => {
  forgetAllRecords();
  const tools = (n: number) => Array.from({ length: n }, (_, i) => mkRec(i + 1, "tool", {}));
  rememberRecords("h", "long", { records: tools(2000), nextBeforeSeq: null, exhausted: true });
  const long = recallRecords("h", "long")!;
  expect(long.records).toHaveLength(MAX_LIVE_OAR_RECORDS);
  expect(long.nextBeforeSeq).toBe(long.records[0]!.globalSeq);
  expect(long.exhausted).toBe(false);
  const short = { records: tools(3), nextBeforeSeq: null, exhausted: true };
  expect(withinCap(short)).toBe(short);
  for (let i = 0; i < REMEMBERED_TASKS; i++) rememberRecords("h", `t${i}`, short);
  expect(recallRecords("h", "long")).toBeUndefined();
  expect(recallRecords("h", "t0")).toBeDefined();
  expect(recallRecords("other", "t0")).toBeUndefined();
  forgetAllRecords();
});

test("createOarRecordBatcher coalesces streaming deltas and flushes immediately on boundaries", async () => {
  const flushes: OarStreamRecord[][] = [];
  const batcher = createOarRecordBatcher((recs) => flushes.push(recs), 40);

  expect(isBatchableStreamRecord(mkRec(1, "thinking"))).toBe(true);
  expect(isBatchableStreamRecord(mkRec(2, "usage"))).toBe(true);
  expect(isBatchableStreamRecord(mkRec(3, "raw"))).toBe(true);
  expect(isBatchableStreamRecord(mkRec(4, "tool", { stage: "input" }))).toBe(true);
  expect(isBatchableStreamRecord(mkRec(5, "tool", { stage: "output" }))).toBe(true);
  expect(isBatchableStreamRecord(mkRec(6, "assistant", { delta: "hi" }))).toBe(true);
  expect(isBatchableStreamRecord(mkRec(7, "assistant", { text: "done", final: true }))).toBe(false);
  expect(isBatchableStreamRecord(mkRec(8, "tool", { stage: "started" }))).toBe(true);
  expect(isBatchableStreamRecord(mkRec(9, "tool", { stage: "ended" }))).toBe(true);
  expect(isBatchableStreamRecord(mkRec(10, "tool"))).toBe(false);
  expect(isBatchableStreamRecord(mkRec(11, "lifecycle"))).toBe(false);
  expect(isBatchableStreamRecord(mkRec(12, "user"))).toBe(false);

  batcher.push([mkRec(1, "thinking")]);
  batcher.push([mkRec(2, "usage"), mkRec(3, "tool", { stage: "output" })]);
  expect(flushes).toHaveLength(0);
  await new Promise((r) => setTimeout(r, 70));
  expect(flushes).toHaveLength(1);
  expect(flushes[0]?.map((r) => r.globalSeq)).toEqual([1, 2, 3]);

  batcher.push([mkRec(4, "tool", { stage: "ended", callId: "c1" })]);
  batcher.push([mkRec(5, "tool", { stage: "started", callId: "c2" })]);
  expect(flushes).toHaveLength(1);
  await new Promise((r) => setTimeout(r, 70));
  expect(flushes).toHaveLength(2);
  expect(flushes[1]?.map((r) => r.globalSeq)).toEqual([4, 5]);

  batcher.push([mkRec(6, "thinking")]);
  expect(flushes).toHaveLength(2);
  batcher.push([mkRec(7, "lifecycle", { event: "turn_completed" })]);
  expect(flushes).toHaveLength(3);
  expect(flushes[2]?.map((r) => r.globalSeq)).toEqual([6, 7]);

  batcher.push([mkRec(8, "raw")]);
  batcher.close();
  expect(flushes).toHaveLength(4);
  expect(flushes[3]?.map((r) => r.globalSeq)).toEqual([8]);
});

test("taskThreadOf isolates reactive updates per todoId", () => {
  disposeAllTaskThreads();
  taskThreads.set({
    "todo-a": { ...taskThreadOf("todo-a"), sessionId: "sa", records: [mkRec(1, "thinking", { text: "a1" }, "sa")] },
    "todo-b": { ...taskThreadOf("todo-b"), sessionId: "sb", records: [mkRec(1, "thinking", { text: "b1" }, "sb")] },
  });

  let bReads = 0;
  const bRecords = computed(() => {
    bReads += 1;
    return taskThreadOf("todo-b").records;
  });
  effect(() => {
    void bRecords();
  });
  expect(bReads).toBe(1);

  // Update ONLY todo-a via taskThreads.update (same path patchThread uses)
  taskThreads.update((all) => ({
    ...all,
    "todo-a": {
      ...all["todo-a"]!,
      records: [...all["todo-a"]!.records, mkRec(2, "thinking", { text: "a2" }, "sa")],
    },
  }));
  expect(bReads).toBe(1);

  // Updating todo-b MUST still notify todo-b observers
  taskThreads.update((all) => ({
    ...all,
    "todo-b": {
      ...all["todo-b"]!,
      records: [...all["todo-b"]!.records, mkRec(2, "thinking", { text: "b2" }, "sb")],
    },
  }));
  expect(bReads).toBe(2);
  disposeAllTaskThreads();
});

test("taskThreads snapshot reflects updates to existing todoId without re-running sibling effects", () => {
  disposeAllTaskThreads();
  taskThreads.set({
    "todo-a": { ...taskThreadOf("todo-a"), sessionId: "sa", records: [mkRec(1, "thinking", { text: "a1" }, "sa")] },
    "todo-b": { ...taskThreadOf("todo-b"), sessionId: "sb", records: [mkRec(1, "thinking", { text: "b1" }, "sb")] },
  });

  let bReads = 0;
  const bRecords = computed(() => {
    bReads += 1;
    return taskThreadOf("todo-b").records;
  });
  effect(() => {
    void bRecords();
  });
  expect(bReads).toBe(1);

  // patchThread updates existing entries via taskThreads.update; direct taskThreads() reads must see the new state.
  taskThreads.update((all) => ({
    ...all,
    "todo-a": {
      ...all["todo-a"]!,
      sessionId: "sa-2",
      records: [...all["todo-a"]!.records, mkRec(2, "thinking", { text: "a2" }, "sa")],
    },
  }));
  expect(taskThreads()["todo-a"]?.sessionId).toBe("sa-2");
  expect(taskThreads()["todo-a"]?.records).toHaveLength(2);
  expect(taskThreadOf("todo-a").sessionId).toBe("sa-2");
  expect(bReads).toBe(1);
  disposeAllTaskThreads();
});

test("followTaskSteps prunes stale taskSteps entries when sessions leave wanted set", () => {
  hostConfig.set(null);
  taskSteps.set({ "s-active": "running", "s-stale": "old step" });
  followTaskSteps([]);
  expect("s-stale" in taskSteps()).toBe(false);
  expect("s-active" in taskSteps()).toBe(false);
});

test("groupOarRecords tracks last work item linearly and preserves usage/duration parity", () => {
  const recs: OarStreamRecord[] = [];
  let seq = 1;
  for (let i = 0; i < 400; i += 1) {
    recs.push(mkRec(seq++, "user", { text: `prompt-${i}` }));
    recs.push(mkRec(seq++, "lifecycle", { event: "turn_started" }));
    recs.push(mkRec(seq++, "thinking", { text: `step-${i}` }));
    recs.push(mkRec(seq++, "tool", { stage: "started", callId: `c-${i}`, tool: "bash", title: `run-${i}` }));
    recs.push(mkRec(seq++, "tool", { stage: "ended", callId: `c-${i}`, ok: true }));
    recs.push(mkRec(seq++, "usage", { inputTokens: 10, outputTokens: 5 }));
    recs.push(mkRec(seq++, "usage", { inputTokens: 2, outputTokens: 3 }));
    recs.push(mkRec(seq++, "usage", { inputTokens: 1, outputTokens: 1 }));
    recs.push(mkRec(seq++, "assistant", { text: `ok-${i}` }));
    recs.push(mkRec(seq++, "lifecycle", { event: "turn_completed" }));
    recs.push(mkRec(seq++, "raw", { note: "x" }));
  }
  const t0 = Date.now();
  const items = groupOarRecords(recs, false);
  const elapsed = Date.now() - t0;
  const works = items.filter((it) => it.kind === "work");
  expect(works).toHaveLength(400);
  expect(works[0]?.tokenUsage?.input).toBe(13);
  expect(works[0]?.tokenUsage?.output).toBe(9);
  expect(works[399]?.tokenUsage?.input).toBe(13);
  expect(works[399]?.steps?.some((s) => s.kind === "tool")).toBe(true);
  expect(elapsed).toBeLessThan(1000);
});

test("multiplexer keeps single subscription when consumer closes before resubscribing", () => {
  const mux = createOarWsMultiplexer({ isConnected: () => false, send: () => false });
  const sub1 = mux.subscribe("sess-1", 10, { onRecords: () => {}, onReconnecting: () => {}, onExpired: () => {} });
  expect(mux.activeSessionCount()).toBe(1);
  sub1.close();
  expect(mux.activeSessionCount()).toBe(0);
  const sub2 = mux.subscribe("sess-1", 10, { onRecords: () => {}, onReconnecting: () => {}, onExpired: () => {} });
  expect(mux.activeSessionCount()).toBe(1);
  sub2.close();
  mux.dispose();
});

test("groupOarRecords preserves object identity for unchanged TraceItems and WorkSteps across flushes", () => {
  const recs: OarStreamRecord[] = [];
  let seq = 1;
  for (let i = 0; i < 40; i += 1) {
    recs.push(mkRec(seq++, "user", { text: `prompt-${i}` }));
    recs.push(mkRec(seq++, "lifecycle", { event: "turn_started" }));
    recs.push(mkRec(seq++, "tool", { stage: "started", callId: `c-${i}-1`, tool: "bash", title: `run-${i}-1` }));
    recs.push(mkRec(seq++, "tool", { stage: "ended", callId: `c-${i}-1`, ok: true, output: `out-${i}-1` }));
    recs.push(mkRec(seq++, "assistant", { text: `reply-${i}`, final: true }));
    recs.push(mkRec(seq++, "lifecycle", { event: "turn_completed" }));
  }
  recs.push(mkRec(seq++, "user", { text: "active-prompt" }));
  recs.push(mkRec(seq++, "lifecycle", { event: "turn_started" }));
  recs.push(mkRec(seq++, "tool", { stage: "started", callId: "active-1", tool: "bash", title: "step-1" }));
  recs.push(mkRec(seq++, "tool", { stage: "ended", callId: "active-1", ok: true, output: "done-1" }));
  recs.push(mkRec(seq++, "tool", { stage: "started", callId: "active-2", tool: "bash", title: "step-2" }));

  const first = groupOarRecords(recs, true);
  const unchanged = groupOarRecords(recs, true, first);
  expect(unchanged).toBe(first);

  const nextRecs = [
    ...recs,
    mkRec(seq++, "tool", { stage: "output", callId: "active-2", text: "streaming chunk" }),
  ];
  const second = groupOarRecords(nextRecs, true, first);
  expect(second).not.toBe(first);
  expect(second.length).toBe(first.length);
  for (let i = 0; i < first.length - 1; i += 1) {
    expect(second[i]).toBe(first[i]);
  }
  const firstActiveWork = first.at(-1)!;
  const secondActiveWork = second.at(-1)!;
  expect(secondActiveWork).not.toBe(firstActiveWork);
  expect(secondActiveWork.steps?.[0]).toBe(firstActiveWork.steps?.[0]);
  expect(secondActiveWork.steps?.[1]).not.toBe(firstActiveWork.steps?.[1]);
  expect(secondActiveWork.steps?.[1]?.detail).toContain("streaming chunk");

  const finalRecs = [
    ...nextRecs,
    mkRec(seq++, "tool", { stage: "ended", callId: "active-2", ok: true, output: "streaming chunk\ndone-2" }),
    mkRec(seq++, "tool", { stage: "started", callId: "active-3", tool: "bash", title: "step-3" }),
  ];
  const third = groupOarRecords(finalRecs, true, second);
  const thirdActiveWork = third.at(-1)!;
  expect(thirdActiveWork.steps?.[0]).toBe(firstActiveWork.steps?.[0]);
  expect(thirdActiveWork.steps?.[1]).not.toBe(secondActiveWork.steps?.[1]);
  expect(thirdActiveWork.steps?.[1]?.status).toBe("done");
  expect(thirdActiveWork.steps?.[2]?.status).toBe("running");
});
