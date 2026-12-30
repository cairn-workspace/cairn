import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertStableAcrossTransition } from "../assert-layout-stability";
import { open } from "../open-app";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("ConversationPane and TaskThreadTab both render through shared ConversationSurface", async () => {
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
              title: "Unify transcript surface",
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
            { id: "m1", role: "user", content: "Show current task progress", createdAt: now - 20_000 },
            { id: "m2", role: "assistant", content: "All checks are green on main.", createdAt: now - 19_000 },
          ],
        },
      },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions/s-worker-1/records*": {
        status: 200,
        body: {
          session: { id: "s-worker-1", status: "idle", queuedInputs: [] },
          records: [
            {
              globalSeq: 1,
              sessionId: "s-worker-1",
              runEpoch: 1,
              kind: "user",
              at: now - 9_000,
              payload: { text: "Verify unified ConversationSurface rendering" },
            },
            {
              globalSeq: 2,
              sessionId: "s-worker-1",
              runEpoch: 1,
              kind: "assistant",
              at: now - 8_000,
              payload: { text: "ConversationSurface rendered cleanly for Worker mode." },
            },
          ],
          hasEarlier: false,
        },
      },
      "GET *todos/t1/artifacts*": { status: 200, body: { artifacts: [] } },
    },
  });

  await app.waitFor("conversation-surface-main");
  await app.waitFor("All checks are green on main.");
  await sleep(500);
  await app.screenshot("dist/nsh-screenshots/01-conversation-surface-chief.png").catch(() => undefined);

  await app.press("worker-row-t1");
  await app.waitFor("conversation-surface-drawer");
  await app.waitFor("ConversationSurface rendered cleanly for Worker mode.");
  expect(app.shows("conversation-surface-main")).toBe(true);
  expect(app.shows("conversation-surface-drawer")).toBe(true);
  await assertStableAcrossTransition(
    app,
    {
      siblingTestIds: ["conversation-surface-main", "conversation-surface-drawer"],
      actionButtonTestIds: ["worker-row-t1"],
      tolerancePx: 1,
    },
    async () => {
      await app.press("worker-row-t1");
      await app.waitFor("ConversationSurface rendered cleanly for Worker mode.");
    },
  );
  await sleep(500);
  await app.screenshot("dist/nsh-screenshots/02-conversation-surface-worker-drawer.png").catch(() => undefined);
});
