import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";
import { placeCoordinatorWork, groupOarRecords } from "../../src/lib/work-trace";
import { createCoordinatorChunkBatcher } from "../../src/store/app-store/oar-streams";
import type { CairnMessage, OarStreamRecord } from "../../src/api/types";

const SHOT_DIR = "dist/nsh-screenshots";
const HOST_URL = "https://cairn.test";
const BASE_AT = 1_760_000_000_000;

function makeMessages(count: number): CairnMessage[] {
  const out: CairnMessage[] = [];
  for (let i = 0; i < count; i += 1) {
    const isUser = i % 2 === 0;
    out.push({
      id: `m-${i}`,
      role: isUser ? "user" : "assistant",
      content: { text: isUser ? `User prompt ${i}` : `Assistant reply ${i} with steady content.` },
      createdAt: new Date(BASE_AT + i * 30_000).toISOString(),
    } as CairnMessage);
  }
  return out;
}

function makeCoordinatorRecords(count: number): OarStreamRecord[] {
  const out: OarStreamRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const at = BASE_AT + i * 15_000;
    const mod = i % 3;
    out.push({
      sessionId: "coord-s1",
      runEpoch: 1,
      globalSeq: i + 1,
      oarSeq: i + 1,
      at,
      kind: mod === 0 ? "user" : mod === 1 ? "thinking" : "tool",
      payload:
        mod === 0
          ? { text: `turn ${i}` }
          : mod === 1
            ? { text: `thinking step ${i}` }
            : { toolName: "read_file", callId: `c-${i}`, input: { path: `src/f${i}.ts` }, output: "ok", status: "done" },
    } as OarStreamRecord);
  }
  return out;
}

function makeOarRecords(count: number): OarStreamRecord[] {
  const out: OarStreamRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const at = BASE_AT + i * 5_000;
    const mod = i % 4;
    out.push({
      sessionId: "oar-t1",
      runEpoch: 1,
      globalSeq: i + 1,
      oarSeq: i + 1,
      at,
      kind: mod === 0 ? "user" : mod === 1 ? "thinking" : mod === 2 ? "tool" : "assistant",
      payload:
        mod === 0
          ? { text: `Follow-up ${i}` }
          : mod === 1
            ? { text: `Worker reasoning ${i}` }
            : mod === 2
              ? { toolName: "run_command", callId: `wc-${i}`, input: { command: `echo ${i}` }, output: `ok ${i}`, status: "done" }
              : { text: `Worker answer ${i}` },
    } as OarStreamRecord);
  }
  return out;
}

function measurePlaceCoordinatorWork(
  msgs: CairnMessage[],
  recs: OarStreamRecord[],
  deltas: number,
  baseAtOffset: number,
): number {
  const t0 = Date.now();
  for (let delta = 0; delta < deltas; delta += 1) {
    const updated = [
      ...recs,
      {
        sessionId: "coord-s1",
        runEpoch: 1,
        globalSeq: recs.length + 1 + delta,
        oarSeq: recs.length + 1 + delta,
        at: baseAtOffset + delta * 500,
        kind: "thinking" as const,
        payload: { text: `Streaming thought delta ${delta} `.repeat(4) },
      } as OarStreamRecord,
    ];
    placeCoordinatorWork(msgs, updated, true);
  }
  return Date.now() - t0;
}

test("placeCoordinatorWork handles 400 messages and 300 records without O(M^2) slowdown", () => {
  const smallMsgs = makeMessages(100);
  const smallRecs = makeCoordinatorRecords(75);
  const largeMsgs = makeMessages(600);
  const largeRecs = makeCoordinatorRecords(450);
  const deltas = 24;

  // Warm up both sizes so JIT/allocator overhead does not skew the first trial.
  measurePlaceCoordinatorWork(smallMsgs, smallRecs, 1, BASE_AT + smallRecs.length * 15_000);
  measurePlaceCoordinatorWork(largeMsgs, largeRecs, 1, BASE_AT + largeRecs.length * 15_000);

  const trials: { smallMs: number; largeMs: number }[] = [];
  for (let t = 0; t < 3; t += 1) {
    const smallMs = measurePlaceCoordinatorWork(smallMsgs, smallRecs, deltas, BASE_AT + smallRecs.length * 15_000);
    const largeMs = measurePlaceCoordinatorWork(largeMsgs, largeRecs, deltas, BASE_AT + largeRecs.length * 15_000);
    trials.push({ smallMs, largeMs });
  }

  const ratios = trials.map((trial) => trial.largeMs / Math.max(1, trial.smallMs)).sort((a, b) => a - b);
  const largeTimes = trials.map((trial) => trial.largeMs).sort((a, b) => a - b);
  const medianRatio = ratios[1];
  const medianLargeMs = largeTimes[1];
  console.log(
    JSON.stringify({
      bench: "placeCoordinatorWork",
      scale: 6,
      deltas,
      trials,
      medianRatio: Number(medianRatio.toFixed(2)),
      medianLargeMs,
    }),
  );
  // 6x input growth: O(M log M) scales ~6-7x while O(M^2) scales ~20-30x.
  expect(medianRatio).toBeLessThan(12);
  expect(medianLargeMs).toBeLessThan(1500);
});

test("groupOarRecords + coordinator thinking burst stays responsive with 160 messages and 240 worker records", async () => {
  const msgs = makeMessages(160);
  const coordRecs = makeCoordinatorRecords(200);
  const workerRecs = makeOarRecords(240);

  const BOOTSTRAP = {
    teamId: "team-demo",
    user: { id: "u1", name: "xmon", email: "xmon@example.com", locale: "en" },
    projects: [{ id: "p1", name: "cairn" }],
    chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
    coordinatorChief: {
      threadId: "c1",
      chief: {
        conversationId: "c1",
        conversationModel: {
          choice: { provider: "antigravity", modelId: "gemini-neon", thinkingLevel: "low" },
        },
      },
    },
    todos: [
      { id: "t1", projectId: null, title: "Streaming worker task", status: "running", phase: "running", oarSessionId: "oar-t1", conversationId: "conv-t1", updatedAt: BASE_AT + 2_000_000 },
    ],
    machines: [],
    topModels: { models: [], updatedAt: 100 },
    routingSettings: { rules: [], ruleIssues: [] },
    modelSources: { sources: [] },
    providers: { providers: [] },
    automations: [],
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: HOST_URL, token: "tok-demo", source: "remote" }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: msgs } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [{ id: "coord-s1", kind: "coordinator", parentChiefThreadId: "c1", status: "running" }] } },
      "GET *oar/sessions/coord-s1/records*": { status: 200, body: { records: coordRecs, latestGlobalSeq: coordRecs.length, nativeAgents: [] } },
      "GET *oar/sessions/oar-t1/records*": { status: 200, body: { records: workerRecs, latestGlobalSeq: workerRecs.length, nativeAgents: [] } },
      "GET *oar/sessions/oar-t1": { status: 200, body: { id: "oar-t1", kind: "worker", status: "running", queuedInputs: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/*/artifacts*": { status: 200, body: { artifacts: [], notes: [] } },
    },
  });

  await app.waitFor("conversation-pane");
  await app.waitFor("worker-row-t1");
  await app.wait(300);

  const grouped = groupOarRecords(workerRecs, true);
  let beforeCoord: ReturnType<typeof app.workCounts> | null = null;
  try { beforeCoord = app.workCounts(); } catch { beforeCoord = null; }
  const tClick0 = Date.now();
  await app.press("sidebar-collapse-btn");
  const collapseMs = Date.now() - tClick0;
  await app.wait(100);
  const tClick1 = Date.now();
  await app.press("sidebar-expand-btn");
  const expandMs = Date.now() - tClick1;
  const afterCoord = beforeCoord ? app.workCounts() : null;
  await app.screenshot(`${SHOT_DIR}/01-thinking-freeze-coord.png`).catch(() => undefined);

  const tWorker0 = Date.now();
  await app.press("worker-row-t1");
  await app.waitFor("oar-work-group");
  const openWorkerMs = Date.now() - tWorker0;
  await app.wait(200);
  await app.screenshot(`${SHOT_DIR}/02-thinking-freeze-worker.png`).catch(() => undefined);

  console.log(
    JSON.stringify({
      bench: "ui-large-history",
      messages: msgs.length,
      coordRecords: coordRecs.length,
      workerRecords: workerRecs.length,
      groupedWorkerEntries: grouped.length,
      collapseMs,
      expandMs,
      openWorkerMs,
      coordWork: beforeCoord && afterCoord ? {
        commits: afterCoord.commits - beforeCoord.commits,
        layouts: afterCoord.layouts - beforeCoord.layouts,
        textMeasures: afterCoord.textMeasures - beforeCoord.textMeasures,
      } : null,
    }),
  );

  expect(collapseMs).toBeLessThan(850);
  expect(expandMs).toBeLessThan(850);
  expect(openWorkerMs).toBeLessThan(1500);
});

test("placeCoordinatorWork hides settled CodeBuddy post-reply thoughts when optimistic user follow-up starts running", () => {
  const t0 = BASE_AT;
  const msgs: CairnMessage[] = [
    { id: "u1", role: "user", content: { text: "First question" }, createdAt: new Date(t0).toISOString() } as CairnMessage,
    { id: "a1", role: "assistant", content: { text: "Here is the answer." }, createdAt: new Date(t0 + 2_000).toISOString() } as CairnMessage,
    { id: "u2-opt", role: "user", content: { text: "Follow-up question" }, createdAt: new Date(t0 + 20_000).toISOString() } as CairnMessage,
  ];
  const recs: OarStreamRecord[] = [
    { sessionId: "s1", runEpoch: 1, globalSeq: 1, oarSeq: 1, at: t0, kind: "user", payload: { text: "First question" } } as OarStreamRecord,
    { sessionId: "s1", runEpoch: 1, globalSeq: 2, oarSeq: 2, at: t0 + 500, kind: "thinking", payload: { text: "Initial plan" } } as OarStreamRecord,
    { sessionId: "s1", runEpoch: 1, globalSeq: 3, oarSeq: 3, at: t0 + 700, kind: "assistant", payload: { text: "   \n" } } as OarStreamRecord,
    { sessionId: "s1", runEpoch: 1, globalSeq: 4, oarSeq: 4, at: t0 + 900, kind: "thinking", payload: { text: " continued" } } as OarStreamRecord,
    { sessionId: "s1", runEpoch: 1, globalSeq: 5, oarSeq: 5, at: t0 + 2_000, kind: "assistant", payload: { text: "Here is the answer." } } as OarStreamRecord,
  ];
  let seq = 6;
  for (let i = 0; i < 12; i += 1) {
    recs.push({
      sessionId: "s1",
      runEpoch: 1,
      globalSeq: seq,
      oarSeq: seq,
      at: t0 + 2_500 + i * 200,
      kind: "thinking",
      payload: { text: `Post-reply tail thought ${i}` },
    } as OarStreamRecord);
    seq += 1;
    recs.push({
      sessionId: "s1",
      runEpoch: 1,
      globalSeq: seq,
      oarSeq: seq,
      at: t0 + 2_600 + i * 200,
      kind: "assistant",
      payload: { text: i % 2 === 0 ? "" : " \t\n " },
    } as OarStreamRecord);
    seq += 1;
  }
  recs.push({
    sessionId: "s1",
    runEpoch: 1,
    globalSeq: seq,
    oarSeq: seq,
    at: t0 + 6_000,
    kind: "lifecycle",
    payload: { event: "turn_ended" },
  } as OarStreamRecord);

  const placed = placeCoordinatorWork(msgs, recs, true);
  expect(placed.trailing).toBeUndefined();
  expect(placed.before.get("u2-opt")).toBeUndefined();
  const beforeReply = placed.before.get("a1");
  expect(beforeReply).toBeDefined();
  expect(beforeReply!.steps.filter((s) => s.kind === "thinking")).toHaveLength(1);
});

test("groupOarRecords coalesces consecutive thinking steps across empty assistant and non-content records", () => {
  const t0 = BASE_AT;
  const recs: OarStreamRecord[] = [
    { sessionId: "w1", runEpoch: 1, globalSeq: 1, oarSeq: 1, at: t0, kind: "user", payload: { text: "Run" } } as OarStreamRecord,
    { sessionId: "w1", runEpoch: 1, globalSeq: 2, oarSeq: 2, at: t0 + 100, kind: "thinking", payload: { text: "Step A" } } as OarStreamRecord,
    { sessionId: "w1", runEpoch: 1, globalSeq: 3, oarSeq: 3, at: t0 + 150, kind: "assistant", payload: { text: "" } } as OarStreamRecord,
    { sessionId: "w1", runEpoch: 1, globalSeq: 4, oarSeq: 4, at: t0 + 200, kind: "thinking", payload: { text: " Step B" } } as OarStreamRecord,
    { sessionId: "w1", runEpoch: 1, globalSeq: 5, oarSeq: 5, at: t0 + 250, kind: "assistant", payload: { text: "   " } } as OarStreamRecord,
    { sessionId: "w1", runEpoch: 1, globalSeq: 6, oarSeq: 6, at: t0 + 300, kind: "thinking", payload: { text: " Step C" } } as OarStreamRecord,
    { sessionId: "w1", runEpoch: 1, globalSeq: 7, oarSeq: 7, at: t0 + 400, kind: "assistant", payload: { text: "Done." } } as OarStreamRecord,
  ];
  const grouped = groupOarRecords(recs, false);
  const work = grouped.find((item) => item.kind === "work");
  expect(work).toBeDefined();
  expect(work!.steps!.filter((s) => s.kind === "thinking")).toHaveLength(1);
});

test("createCoordinatorChunkBatcher coalesces thinking/usage/raw/tool chunks and flushes immediately on a question or close", async () => {
  const flushes: OarStreamRecord[][] = [];
  const batcher = createCoordinatorChunkBatcher((records) => flushes.push(records), 40);
  const mk = (seq: number, kind: OarStreamRecord["kind"]) =>
    ({ sessionId: "s1", runEpoch: 1, globalSeq: seq, oarSeq: seq, at: BASE_AT + seq * 10, kind, payload: {} }) as OarStreamRecord;

  batcher.push([mk(1, "thinking")]);
  batcher.push([mk(2, "usage"), mk(3, "tool")]);
  expect(flushes).toHaveLength(0);
  await new Promise((resolve) => setTimeout(resolve, 70));
  expect(flushes).toHaveLength(1);
  expect(flushes[0]!.map((r) => r.globalSeq)).toEqual([1, 2, 3]);

  batcher.push([mk(4, "thinking")]);
  expect(flushes).toHaveLength(1);
  batcher.push([mk(5, "question")]);
  expect(flushes).toHaveLength(2);
  expect(flushes[1]!.map((r) => r.globalSeq)).toEqual([4, 5]);

  batcher.push([mk(6, "thinking")]);
  expect(flushes).toHaveLength(2);
  batcher.close();
  expect(flushes).toHaveLength(3);
  expect(flushes[2]!.map((r) => r.globalSeq)).toEqual([6]);
});

test("Windows disables ShimmerText dual motion overlay while keeping thinking text visible", async () => {
  const t0 = BASE_AT;
  const app = await open("../../App.tsx", {
    platform: "windows",
    width: 1120,
    height: 760,
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: HOST_URL, token: "tok-demo", source: "remote" }),
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "xmon", email: "xmon@example.com", locale: "en" },
          projects: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "c1", chief: { conversationId: "c1" } },
          todos: [
            { id: "t1", projectId: null, title: "Worker thinking", status: "running", phase: "running", oarSessionId: "oar-t1", conversationId: "conv-t1", updatedAt: t0 },
          ],
          machines: [],
          topModels: { models: [], updatedAt: 100 },
          routingSettings: { rules: [], ruleIssues: [] },
          modelSources: { sources: [] },
          providers: { providers: [] },
          automations: [],
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions/oar-t1/records*": {
        status: 200,
        body: {
          records: [
            { sessionId: "oar-t1", runEpoch: 1, globalSeq: 1, oarSeq: 1, at: t0, kind: "user", payload: { text: "Check" } },
            { sessionId: "oar-t1", runEpoch: 1, globalSeq: 2, oarSeq: 2, at: t0 + 100, kind: "thinking", payload: { text: "Reasoning..." } },
          ],
          latestGlobalSeq: 2,
          nativeAgents: [],
        },
      },
      "GET *oar/sessions/oar-t1": { status: 200, body: { id: "oar-t1", kind: "worker", status: "running", queuedInputs: [] } },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/*/artifacts*": { status: 200, body: { artifacts: [], notes: [] } },
    },
  });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("oar-work-group");
  expect(app.count("shimmer-overlay")).toBe(0);
});
