import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("renders BackendUpdateNotice banner when busy sidecar defers restart on macOS", async () => {
  const now = 1_770_000_000_000;
  const app = await open("./BackendUpdateNoticeFixture.tsx", {
    platform: "macos",
    width: 1180,
    height: 760,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
    },
    network: {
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
  const captureDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await sleep(1500);
  await app.screenshot(`${captureDir}/01-backend-update-notice.png`).catch(() => undefined);
  await app.press("backend-update-switch-now");
  await sleep(1500);
  await app.screenshot(`${captureDir}/02-backend-update-switched.png`).catch(() => undefined);
  await app.keyboard.press("mod+,");
  await sleep(1200);
});
