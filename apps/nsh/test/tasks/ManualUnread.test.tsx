import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const NOW = Date.now();
const DAY_MS = 86_400_000;

async function startApp(storage: Record<string, string> = {}) {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", ...storage },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [
            { id: "p1", name: "orbit", icon: "rocket", color: "teal", group: null },
            { id: "p2", name: "atlas", icon: "compass", color: "blue", group: null },
          ],
          todos: [
            { id: "t1", title: "Fix auth", projectId: "p1", section: "working", phase: "building" },
            { id: "t2", title: "Confirm API", projectId: "p2", section: "needs_input", phase: "waiting_input" },
            { id: "t3", title: "Shipped yesterday", projectId: "p1", section: "resolved", phase: "done", lastRunAt: NOW - DAY_MS },
            { id: "t4", title: "Shipped last month", projectId: "p1", section: "resolved", phase: "done", lastRunAt: NOW - 20 * DAY_MS },
          ],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions/*/records*": { status: 200, body: { records: [], summary: {}, latestGlobalSeq: 0 } },
      "GET *api/oar/sessions/*/events*": { status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", open: true },
    },
  });
  await app.waitFor("worker-row-t1");
  return app;
}

async function pickMenu(
  app: Awaited<ReturnType<typeof startApp>>,
  trigger: () => Promise<void>,
  itemPath: string,
) {
  await app.waitUntil(() => app.menu() === null);
  await trigger();
  await app.waitUntil(() => app.menu() !== null);
  await app.chooseMenuItem(itemPath);
  await app.waitUntil(() => app.menu() === null);
}

test("the sidebar lists open tasks by project, with nothing to filter them", async () => {
  const app = await startApp();
  expect(app.shows("worker-row-t1")).toBe(true);
  expect(app.shows("project-open-p2")).toBe(true);
  expect(app.shows("worker-row-t3")).toBe(false);
  expect(app.shows("project-open-p1")).toBe(true);
  expect(app.shows("sidebar-list-options-btn")).toBe(false);
});

test("thread context menu marks a task as unread manually and opening clears it", async () => {
  const app = await startApp();
  expect(app.shows("worker-unread-dot-t1")).toBe(false);

  await pickMenu(app, () => app.rightClick("Fix auth >> nth=0"), "标为未读");
  await app.waitFor("worker-unread-dot-t1");

  await pickMenu(app, () => app.rightClick("Fix auth >> nth=0"), "标为已读");
  await app.waitUntil(() => !app.shows("worker-unread-dot-t1"));

  await pickMenu(app, () => app.rightClick("Fix auth >> nth=0"), "标为未读");
  await app.waitFor("worker-unread-dot-t1");

  await app.press("worker-row-t1");
  await app.waitUntil(() => !app.shows("worker-unread-dot-t1"));
});
