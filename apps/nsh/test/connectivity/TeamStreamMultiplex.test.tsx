import { expect, test, type StubResponse } from "nsh/test";
import { open } from "../open-app";

const makeTodo = (i: number) => ({
  id: `t-${i}`,
  title: `Worker Task ${i}`,
  projectId: "p1",
  section: "needs_input",
  phase: "running",
  seqNum: i,
  oarSessionId: `oar-${i}`,
});

const rec = (sessionId: string, globalSeq: number, text: string) => ({
  sessionId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: 1000 + globalSeq * 1000,
  kind: "assistant",
  payload: { text },
});

const page = (sessionId: string, text: string): StubResponse => ({
  status: 200,
  body: {
    records: [rec(sessionId, 1, text)],
    summary: {},
    latestGlobalSeq: 1,
  },
});

test("4 concurrent active worker tabs load and switch smoothly with zero per-session SSE requests", async () => {
  let sseHits = 0;
  let restHits = 0;
  const todos = [1, 2, 3, 4].map(makeTodo);
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
          todos,
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-1/records*": () => {
        restHits += 1;
        return page("oar-1", "Worker 1 multiplexed stream active");
      },
      "GET *api/oar/sessions/oar-2/records*": () => {
        restHits += 1;
        return page("oar-2", "Worker 2 multiplexed stream active");
      },
      "GET *api/oar/sessions/oar-3/records*": () => {
        restHits += 1;
        return page("oar-3", "Worker 3 multiplexed stream active");
      },
      "GET *api/oar/sessions/oar-4/records*": () => {
        restHits += 1;
        return page("oar-4", "Worker 4 multiplexed stream active");
      },
      "GET *api/oar/sessions/*/events*": () => {
        sseHits += 1;
        return { status: 500, body: { error: "per-session SSE retired" } };
      },
    },
  });

  await app.waitFor("worker-row-t-1");
  await app.press("worker-row-t-1");
  await app.waitFor("Worker 1 multiplexed stream active");
  await app.screenshot("dist/nsh-screenshots/01-worker-1-loaded.png").catch(() => {});

  await app.press("worker-row-t-2");
  await app.waitFor("Worker 2 multiplexed stream active");
  await app.screenshot("dist/nsh-screenshots/02-worker-2-switched.png").catch(() => {});

  await app.press("worker-row-t-3");
  await app.waitFor("Worker 3 multiplexed stream active");
  await app.press("worker-row-t-4");
  await app.waitFor("Worker 4 multiplexed stream active");
  await app.screenshot("dist/nsh-screenshots/03-worker-4-responsive.png").catch(() => {});

  expect(sseHits).toBe(0);
  expect(restHits).toBeGreaterThanOrEqual(4);
});
