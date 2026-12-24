import { expect, test, type StubRequest, type StubResponse } from "nsh/test";
import { open } from "./test/open-app";

const rec = (sessionId: string, globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: 1000 + globalSeq * 1000,
  kind,
  payload,
});

const page = (...records: ReturnType<typeof rec>[]): StubResponse => ({
  status: 200,
  body: { records, summary: {}, latestGlobalSeq: records[records.length - 1]?.globalSeq ?? 0 },
});

const emptySse: StubResponse = {
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
};

type Route = StubResponse | ((req: StubRequest) => StubResponse);

const makeBootstrap = (machineId: string, offlineOnline = false) => ({
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
  todos: [
    {
      id: "t1",
      title: "Offline worker task",
      projectId: "p1",
      section: "needs_input",
      phase: "running",
      seqNum: 1,
      oarSessionId: "oar-1",
      execution: { machineId, runtime: "claude" },
    },
  ],
  machines: [
    { id: "m-offline", name: "MacBook Pro", online: offlineOnline },
    { id: "m-studio", name: "Mac Studio", online: true },
    { id: "m-linux", name: "Linux Box", online: true },
  ],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
});

const start = (network: Record<string, Route>) =>
  open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-1/records*": page(rec("oar-1", 1, "assistant", { text: "Working on task" })),
      "GET *api/oar/sessions/oar-1/events*": emptySse,
      ...network,
    },
  });

test("does not show handoff banner or fetch targets when original machine is online", async () => {
  let targetFetches = 0;
  const app = await start({
    "GET *api/bootstrap": { status: 200, body: makeBootstrap("m-studio", true) },
    "GET *api/oar/sessions/oar-1/handoff-targets": () => {
      targetFetches += 1;
      return { status: 200, body: { targets: [] } };
    },
  });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("Working on task");
  expect(app.shows("machine-handoff-banner")).toBe(false);
  expect(targetFetches).toBe(0);
});

test("shows offline banner with available online target machines and completes one-click handoff", async () => {
  let currentMachineId = "m-offline";
  const handoffPosts: StubRequest[] = [];
  let recordReads = 0;
  const app = await start({
    "GET *api/bootstrap": () => ({ status: 200, body: makeBootstrap(currentMachineId) }),
    "GET *api/oar/sessions/oar-1/records*": () => {
      recordReads += 1;
      return page(rec("oar-1", 1, "assistant", { text: "Working on task" }));
    },
    "GET *api/oar/sessions/oar-1/handoff-targets": {
      status: 200,
      body: {
        targets: [
          { machineId: "m-studio", name: "Mac Studio" },
          { machineId: "m-linux", name: "Linux Box" },
        ],
      },
    },
    "POST *api/oar/sessions/oar-1/handoff": (req) => {
      handoffPosts.push(req);
      currentMachineId = "m-studio";
      return {
        status: 200,
        body: {
          sessionId: "oar-1",
          runEpoch: 2,
          machineId: "m-studio",
          status: "active",
          summaryKind: "deterministic",
          brief: "Resumed on Mac Studio",
        },
      };
    },
  });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("machine-handoff-banner");
  await app.waitFor("machine-handoff-target-m-studio");
  expect(app.shows("machine-handoff-target-m-linux")).toBe(true);
  await app.press("machine-handoff-target-m-studio");
  await app.waitFor("已换到 Mac Studio 继续");
  expect(handoffPosts.length).toBe(1);
  expect(JSON.parse(handoffPosts[0].body ?? "{}")).toEqual({ machineId: "m-studio" });
  expect(app.shows("machine-handoff-banner")).toBe(false);
  expect(recordReads).toBeGreaterThanOrEqual(2);
});

test("shows a clear inline error when handoff fails and keeps the banner available for retry", async () => {
  const app = await start({
    "GET *api/bootstrap": { status: 200, body: makeBootstrap("m-offline") },
    "GET *api/oar/sessions/oar-1/handoff-targets": {
      status: 200,
      body: { targets: [{ machineId: "m-studio", name: "Mac Studio" }] },
    },
    "POST *api/oar/sessions/oar-1/handoff": {
      status: 409,
      body: { error: "Runner workspace unreachable" },
    },
  });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("machine-handoff-target-m-studio");
  await app.press("machine-handoff-target-m-studio");
  await app.waitFor("machine-handoff-error");
  expect(app.shows("machine-handoff-banner")).toBe(true);
  expect(app.shows("machine-handoff-target-m-studio")).toBe(true);
});

test("shows empty target state when original machine is offline and no online targets exist", async () => {
  const app = await start({
    "GET *api/bootstrap": { status: 200, body: makeBootstrap("m-offline") },
    "GET *api/oar/sessions/oar-1/handoff-targets": {
      status: 200,
      body: { targets: [] },
    },
  });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("machine-handoff-banner");
  await app.waitFor("暂无其他可用的在线执行机");
  expect(app.shows("machine-handoff-targets")).toBe(false);
});
