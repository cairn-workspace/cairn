import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const BRIDGE = "http://127.0.0.1:4100";

test("renders BackendUpdateNotice banner when busy sidecar defers restart on macOS", async () => {
  const now = 1_770_000_000_000;
  let currentOrigin = "http://127.0.0.1:5001";
  let pending = true;
  let stops = 0;
  let starts = 0;

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1180,
    height: 760,
    storage: {
      [STORAGE_KEYS.HOST]: JSON.stringify({ source: "this-computer" }),
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
    },
    modules: {
      os: { homedir: () => "/nobody" },
      "cairn/native": {
        "LocalHost.available": true,
        "LocalHost.start": async () => {
          starts += 1;
          return { url: BRIDGE, token: "key" };
        },
        "LocalHost.stop": async () => {
          stops += 1;
          currentOrigin = "http://127.0.0.1:5002";
          pending = false;
        },
      },
    },
    network: {
      [`GET ${BRIDGE}/host/boot`]: () => ({
        status: 200,
        body: { origin: currentOrigin, serverRunning: true, lastBootError: null },
      }),
      [`GET ${BRIDGE}/health`]: () => ({
        status: 200,
        body: { hostState: "running", inFlightCount: pending ? 2 : 0, restartPendingOnIdle: pending },
      }),
      "GET *api/bootstrap*": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn", path: "/tmp/cairn", archivedAt: null }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [
            {
              id: "t1",
              teamId: "team-demo",
              projectId: "p1",
              title: "Active background build",
              phase: "in_progress",
              oarSessionId: "s-worker-1",
              originConversationId: "c1",
              createdAt: now - 10_000,
              updatedAt: now - 1_000,
            },
          ],
          machines: [],
          modelSources: { sources: [] },
        },
      },
      "GET *conversations/c1/messages*": {
        status: 200,
        body: {
          messages: [
            { id: "m1", role: "user", content: "Build status?", createdAt: now - 20_000 },
            { id: "m2", role: "assistant", content: "Task is actively building.", createdAt: now - 19_000 },
          ],
        },
      },
      "GET *oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor("backend-update-notice");
  await app.waitFor("backend-update-switch-now");
  expect(app.shows("backend-update-notice")).toBe(true);
  expect(app.shows("backend-update-switch-now")).toBe(true);
  await sleep(2500);
  const startsBefore = starts;
  await app.press("backend-update-switch-now");
  await app.waitUntil(() => !app.shows("backend-update-notice"));
  expect(stops).toBe(1);
  expect(starts).toBeGreaterThan(startsBefore);
  await sleep(1500);
});
