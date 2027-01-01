import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { richTimelineFixture } from "../conversation/rich-timeline-fixture";
import { open } from "../open-app";

/** Thinking, tool calls and long replies, then a last reply that names its task. */
const recordsOf = (n: number) => {
  const sessionId = `oar-t${n}`;
  const at = richTimelineFixture.now;
  const last = [
    { runEpoch: 1, oarSeq: 10, globalSeq: 10, at, kind: "user", payload: { text: "总结一下" } },
    { runEpoch: 1, oarSeq: 11, globalSeq: 11, at, kind: "assistant", payload: { text: `任务 ${n} 的回复` } },
  ];
  return [...richTimelineFixture.workerRecords, ...last].map((record) => ({ ...record, sessionId }));
};
const task = (n: number) => ({
  id: `t${n}`, title: `任务 ${n}`, projectId: "p1", section: "working", phase: "building", seqNum: n, oarSessionId: `oar-t${n}`,
  execution: { runtime: "claude", machineId: "m1" },
});

const bootstrap = {
  teamId: "team-demo", user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
  todos: [task(1), task(2)], machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }], coordinatorChief: { threadId: "coord-1", chief: {} },
};

async function start(view: unknown) {
  const reads: string[] = [];
  const streams: string[] = [];
  const records = (n: number) => (req: StubRequest): StubResponse => {
    reads.push(req.url);
    const fresh = req.url.includes("afterSeq=");
    return { status: 200, body: { records: fresh ? [] : recordsOf(n), summary: {}, latestGlobalSeq: 11, nativeAgents: [] } };
  };
  const app = await open("../../App.tsx", {
    platform: "macos", width: 1280, height: 820,
    storage: {
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({ cacheKey: "https://cairn.test", hostUrl: "https://cairn.test", data: bootstrap }),
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({ cacheKey: "https://cairn.test", view }),
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: bootstrap,
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-t1/records*": records(1),
      "GET *api/oar/sessions/oar-t2/records*": records(2),
      "GET *api/oar/sessions/*/events*": (req: StubRequest) => {
        streams.push(req.url);
        return { status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", parts: [], open: true };
      },
    },
  });
  const readsOf = (n: number) => reads.filter((url) => url.includes(`/oar-t${n}/`));
  return { app, readsOf };
}

test("a task that comes back to the main pane asks only for what is new", async () => {
  const { app, readsOf } = await start({ kind: "worker", todoId: "t1", projectId: "p1" });
  await app.waitFor("任务 1 的回复");
  const before = readsOf(1).length;
  await app.press("nav-coordinator");
  await app.waitUntil(() => !app.shows("任务 1 的回复"));
  await app.keyboard.press("mod+[");
  await app.waitFor("任务 1 的回复");
  const again = readsOf(1).slice(before);
  expect(again.length).toBeGreaterThan(0);
  expect(again.every((url) => url.includes("afterSeq="))).toBe(true);
});

test("the main pane and the right panel read one copy of the same task", async () => {
  const { app, readsOf } = await start({ kind: "worker", todoId: "t1", projectId: "p1" });
  await app.waitFor("任务 1 的回复");
  const before = readsOf(1).length;
  await app.press("worker-row-t1");
  await app.waitFor("task-thread-tab-t1");
  expect(app.count("任务 1 的回复")).toBe(2);
  expect(readsOf(1).length).toBe(before);
  await app.keyboard.press("mod+w");
  await app.waitUntil(() => !app.shows("task-thread-tab-t1"));
  expect(app.count("任务 1 的回复")).toBe(1);
});
