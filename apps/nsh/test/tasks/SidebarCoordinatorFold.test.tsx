import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const NOW = Date.now();

test("coordinator row matches project row hover chevron swap, fold/expand, count badge, and hover card", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "light",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "tok", source: "remote" }),
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "rocket", baseBranch: "main" }],
          todos: [
            {
              id: "coord-1",
              projectId: null,
              title: "总管等待确认的任务",
              phase: "needs_input",
              section: "needs_input",
              seqNum: 2,
              lastRunAt: NOW - 10_000,
              phaseAt: NOW - 10_000,
            },
            {
              id: "coord-2",
              projectId: null,
              title: "总管进行中的任务",
              phase: "building",
              section: "working",
              seqNum: 1,
              lastRunAt: NOW - 60_000,
              phaseAt: NOW - 60_000,
            },
          ],
          machines: [],
          chiefThreads: [{ id: "chief-1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "chief-1" },
        },
      },
      "GET *conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor("coordinator-row");
  await app.waitFor("coordinator-fold");
  await app.waitFor("worker-row-coord-1");
  await app.waitFor("worker-row-coord-2");

  // At rest, only the default project group fold chevron exists (keeps Fold.test.tsx invariant).
  expect(app.count("id:fold-chevron")).toBe(1);
  // Task count badge matches project row convention.
  expect(app.shows("coordinator-task-count")).toBe(true);
  expect(app.texts().some((line) => line === "2")).toBe(true);
  // Waiting indicator renders when a coordinator task needs input.
  expect(app.shows("coordinator-waiting-dot")).toBe(true);

  // Aligns text start X with project row.
  const coordLabel = app.layout("id:nav-coordinator >> text:Coordinator")!;
  const projectLabel = app.layout("id:project-open-p1 >> text:cairn")!;
  expect(Math.abs(coordLabel.x - projectLabel.x)).toBeLessThanOrEqual(1);

  // Hovering coordinator row swaps CairnMark to FoldChevron.
  await app.hover("coordinator-row");
  await app.waitUntil(() => app.count("id:fold-chevron") === 2);

  // Pressing the icon button collapses coordinator tasks.
  await app.press("coordinator-fold");
  await app.waitUntil(() => !app.shows("worker-row-coord-1"));
  expect(app.shows("worker-row-coord-2")).toBe(false);

  // Pressing again expands coordinator tasks.
  await app.press("coordinator-fold");
  await app.waitFor("worker-row-coord-1");
  expect(app.shows("worker-row-coord-2")).toBe(true);

  // Hovering the nav button itself still preserves EntityHover card for Mentions.test.tsx.
  await app.hover("nav-coordinator");
  await app.waitFor("hover-coordinator");
});
