import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { hostRestartPendingOnIdle } from "../../src/store/app-store";
import { open } from "../open-app";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("renders BackendUpdateNotice banner when busy sidecar defers restart on macOS", async () => {
  const now = 1_770_000_000_000;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1180,
    height: 760,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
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
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
    },
  });
  try {
    await sleep(400);
    hostRestartPendingOnIdle.set(true);
    await sleep(1200);
    expect(app.queryByTestID("backend-update-notice")).not.toBeNull();
    expect(app.queryByTestID("backend-update-switch-now")).not.toBeNull();
    await sleep(1200);
    hostRestartPendingOnIdle.set(false);
    await sleep(400);
    expect(app.queryByTestID("backend-update-notice")).toBeNull();
  } finally {
    hostRestartPendingOnIdle.set(false);
    await app.close();
  }
});
