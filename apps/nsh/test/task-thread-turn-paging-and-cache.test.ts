import { expect, test } from "nsh/test";
import type { CairnTodo, HostConfig, OarStreamRecord } from "../src/api/types";
import { bootstrapData, hostConfig } from "../src/store/app-store/state";
import {
  disposeAllTaskThreads,
  disposeTaskThread,
  ensureTaskThreadLoaded,
  loadEarlierTaskThreadRecords,
  taskThreadOf,
} from "../src/store/app-store/task-threads";

const BASE_AT = 1_798_700_000_000;
const TEST_HOST: HostConfig = {
  id: "h-9207",
  name: "Test Host",
  url: "http://127.0.0.1:4199",
  token: "tok",
  source: "manual",
};

function mkRec(
  seq: number,
  kind: OarStreamRecord["kind"],
  payload: Record<string, unknown> = {},
  sessionId = "s-9207",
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

function mkTodo(id: string, oarSessionId: string): CairnTodo {
  return {
    id,
    title: "Test task",
    phase: "building",
    oarSessionId,
    projectId: "proj-1",
  };
}

test("task thread uses turn-aware paging without limit=200 and reopens instantly with afterSeq delta", async () => {
  const origFetch = globalThis.fetch;
  const origHost = hostConfig();
  const origBoot = bootstrapData();
  const requestedUrls: string[] = [];
  let latestServerRecords: OarStreamRecord[] = [
    mkRec(501, "user", { text: "What broke?" }),
    ...Array.from({ length: 240 }, (_, i) => mkRec(502 + i, "thinking", { text: `thought-${i}` })),
    mkRec(742, "assistant", { text: "Fixed it.", final: true }),
  ];
  const reopenGate: { resolve: (() => void) | null } = { resolve: null };
  let holdNextRecordsFetch = false;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(url);
    if (url.includes("/records")) {
      if (holdNextRecordsFetch) {
        holdNextRecordsFetch = false;
        await new Promise<void>((resolve) => {
          reopenGate.resolve = resolve;
        });
      }
      const parsed = new URL(url);
      const afterSeqParam = parsed.searchParams.get("afterSeq");
      const beforeSeqParam = parsed.searchParams.get("beforeSeq");
      if (afterSeqParam !== null) {
        const afterSeq = Number(afterSeqParam);
        const delta = latestServerRecords.filter((r) => r.globalSeq > afterSeq);
        return new Response(
          JSON.stringify({
            records: delta,
            latestGlobalSeq: latestServerRecords.at(-1)?.globalSeq ?? 0,
            nextBeforeSeq: null,
            summary: { subagentPaths: [] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (beforeSeqParam !== null) {
        const beforeSeq = Number(beforeSeqParam);
        const earlier = [
          mkRec(1, "user", { text: "Earlier ask" }),
          mkRec(Math.max(2, beforeSeq - 1), "assistant", { text: "Earlier answer", final: true }),
        ];
        return new Response(
          JSON.stringify({
            records: earlier,
            latestGlobalSeq: latestServerRecords.at(-1)?.globalSeq ?? 0,
            nextBeforeSeq: null,
            summary: { subagentPaths: [] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          records: latestServerRecords,
          latestGlobalSeq: latestServerRecords.at(-1)?.globalSeq ?? 0,
          nextBeforeSeq: 501,
          summary: { subagentPaths: [] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/api/oar/sessions/s-9207")) {
      return new Response(JSON.stringify({ id: "s-9207", status: "running" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ sessions: [], pages: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;

  try {
    disposeAllTaskThreads();
    hostConfig.set(TEST_HOST);
    bootstrapData.set({ projects: [], todos: [mkTodo("todo-9207", "s-9207")] } as never);

    await ensureTaskThreadLoaded("todo-9207");
    const firstRecordsUrl = requestedUrls.find((u) => u.includes("/records"));
    expect(firstRecordsUrl).toBeDefined();
    expect(new URL(firstRecordsUrl!).searchParams.get("limit")).toBeNull();
    expect(taskThreadOf("todo-9207").records[0]?.kind).toBe("user");
    expect(taskThreadOf("todo-9207").records.at(-1)?.globalSeq).toBe(742);

    requestedUrls.length = 0;
    await loadEarlierTaskThreadRecords("todo-9207");
    const earlierUrl = requestedUrls.find((u) => u.includes("/records"));
    expect(earlierUrl).toBeDefined();
    expect(new URL(earlierUrl!).searchParams.get("beforeSeq")).toBe("501");
    expect(new URL(earlierUrl!).searchParams.get("limit")).toBeNull();

    disposeTaskThread("todo-9207");

    latestServerRecords = [
      ...latestServerRecords,
      mkRec(743, "assistant", { text: "New update while closed", final: true }),
    ];
    requestedUrls.length = 0;
    holdNextRecordsFetch = true;
    const reopenPromise = ensureTaskThreadLoaded("todo-9207");

    const immediate = taskThreadOf("todo-9207");
    expect(immediate.recordsLoading).toBe(false);
    const thought = JSON.stringify(immediate.records.filter((r) => r.kind === "thinking"));
    for (let i = 0; i < 240; i += 1) expect(thought.includes(`thought-${i}`)).toBe(true);
    expect(immediate.records.at(-1)?.globalSeq).toBe(742);

    reopenGate.resolve?.();
    await reopenPromise;

    const reopenRecordsUrl = requestedUrls.find((u) => u.includes("/records"));
    expect(reopenRecordsUrl).toBeDefined();
    expect(new URL(reopenRecordsUrl!).searchParams.get("afterSeq")).toBe("742");
    expect(taskThreadOf("todo-9207").records.at(-1)?.globalSeq).toBe(743);
    expect(taskThreadOf("todo-9207").earlierExhausted).toBe(true);
  } finally {
    disposeAllTaskThreads();
    globalThis.fetch = origFetch;
    hostConfig.set(origHost);
    bootstrapData.set(origBoot);
  }
});

import {
  clearCachedOarSessions,
  getCachedOarSession,
  OAR_SESSION_CACHE_MAX,
  saveCachedOarSession,
} from "../src/lib/oar-session-cache";

test("oar-session-cache enforces LRU eviction and falls back to full reload when server seq resets", async () => {
  clearCachedOarSessions();
  for (let i = 0; i <= OAR_SESSION_CACHE_MAX; i += 1) {
    saveCachedOarSession({
      hostUrl: "http://127.0.0.1:4199",
      sessionId: `s-lru-${i}`,
      records: [mkRec(1, "user", { text: `u-${i}` }, `s-lru-${i}`)],
      latestGlobalSeq: 1,
      nativeAgents: [],
      session: null,
      earlierNextBeforeSeq: null,
      earlierExhausted: true,
      loadedEarlier: false,
    });
  }
  expect(getCachedOarSession("http://127.0.0.1:4199", "s-lru-0")).toBeNull();
  expect(getCachedOarSession("http://127.0.0.1:4199", `s-lru-${OAR_SESSION_CACHE_MAX}`)).not.toBeNull();

  const origFetch = globalThis.fetch;
  const origHost = hostConfig();
  const origBoot = bootstrapData();
  const requestedUrls: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(url);
    if (url.includes("/records")) {
      const parsed = new URL(url);
      if (parsed.searchParams.get("afterSeq") !== null) {
        return new Response(
          JSON.stringify({ records: [], latestGlobalSeq: 2, nextBeforeSeq: null, summary: { subagentPaths: [] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          records: [mkRec(1, "user", { text: "fresh" }, "s-reset"), mkRec(2, "assistant", { text: "ok", final: true }, "s-reset")],
          latestGlobalSeq: 2,
          nextBeforeSeq: null,
          summary: { subagentPaths: [] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ id: "s-reset", status: "running", sessions: [], pages: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;

  try {
    disposeAllTaskThreads();
    saveCachedOarSession({
      hostUrl: "http://127.0.0.1:4199",
      sessionId: "s-reset",
      records: [mkRec(50, "user", { text: "stale" }, "s-reset")],
      latestGlobalSeq: 50,
      nativeAgents: [],
      session: null,
      earlierNextBeforeSeq: 50,
      earlierExhausted: false,
      loadedEarlier: false,
    });
    hostConfig.set(TEST_HOST);
    bootstrapData.set({ projects: [], todos: [mkTodo("todo-reset", "s-reset")] } as never);

    await ensureTaskThreadLoaded("todo-reset");
    const recordUrls = requestedUrls.filter((u) => u.includes("/records"));
    expect(recordUrls).toHaveLength(2);
    expect(new URL(recordUrls[0]!).searchParams.get("afterSeq")).toBe("50");
    expect(new URL(recordUrls[1]!).searchParams.get("afterSeq")).toBeNull();
    expect(new URL(recordUrls[1]!).searchParams.get("limit")).toBeNull();
    expect(taskThreadOf("todo-reset").records.map((r) => r.globalSeq)).toEqual([1, 2]);
  } finally {
    disposeAllTaskThreads();
    clearCachedOarSessions();
    globalThis.fetch = origFetch;
    hostConfig.set(origHost);
    bootstrapData.set(origBoot);
  }
});
