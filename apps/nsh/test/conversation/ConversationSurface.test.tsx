import { expect, test } from "nsh/test";
import { evalReadOnly } from "../../src/lib/eval-readonly";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertStableAcrossTransition } from "../assert-layout-stability";
import { open } from "../open-app";
import { createRichTimelineFixture } from "./rich-timeline-fixture";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("ConversationPane and TaskThreadTab render richTimelineFixture through shared ConversationSurface", async () => {
  const fixture = createRichTimelineFixture();
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1180,
    height: 760,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      ...fixture.network,
    },
  });

  await app.waitFor("conversation-surface-main");
  await app.waitFor("Queued steer bar and AskUserQuestion approval card are active in the Worker timeline.");
  expect(app.shows("conversation-surface-main")).toBe(true);
  await sleep(800);
  await app.screenshot(`${SHOT_DIR}/01-rich-timeline-coordinator.png`).catch(() => undefined);

  await app.press("worker-row-t1");
  await app.waitFor("conversation-surface-drawer");
  await app.waitFor("ConversationSurface rendered cleanly for Worker mode with rich timeline states.");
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
      await app.waitFor("ConversationSurface rendered cleanly for Worker mode with rich timeline states.");
    },
  );
  await sleep(800);
  await app.screenshot(`${SHOT_DIR}/02-rich-timeline-worker.png`).catch(() => undefined);
});

test("native eval replay hydrates richTimelineFixture read-only and disables suggested replies", async () => {
  const fixture = createRichTimelineFixture();
  const payload = {
    caseId: "G01",
    title: "Read-only replay",
    status: "pass",
    model: "test",
    durationMs: 1200,
    threadId: "c1",
    bootstrap: {
      teamId: "team-demo",
      user: { id: "u1", name: "Alex Chen", locale: "zh" },
      projects: [{ id: "p1", name: "cairn", path: "/tmp/cairn", archivedAt: null }],
      chiefThreads: [{ id: "c1", projectId: null, title: "Coordinator" }],
      todos: [
        {
          id: "t1",
          teamId: "team-demo",
          projectId: "p1",
          title: "Unify transcript surface",
          phase: "in_progress",
          oarSessionId: "s-worker-1",
          originConversationId: "c1",
          createdAt: fixture.now - 100_000,
          updatedAt: fixture.now - 10_000,
        },
      ],
      machines: [],
      modelSources: { sources: [] },
    },
    messages: [
      ...fixture.coordinatorMessages,
      {
        id: "quick-replies-step-1",
        role: "system",
        content: { kind: "quick_replies", stepId: "step-1", replies: ["继续合并"] },
        createdAt: fixture.now,
      },
      { id: "m-rich-11", role: "assistant", content: "请确认下一步。", createdAt: fixture.now + 1 },
    ],
    attachments: [],
    coordinatorSessions: [],
    taskThreads: { t1: { sessionId: "s-worker-1", records: fixture.workerRecords } },
  };
  const app = await open("../../EvalSessionApp.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *eval-sessions/G01.json*": { status: 200, body: payload },
    },
  });
  await app.waitFor("eval-session-scene");
  await app.waitFor("quick-reply-1");
  expect(app.accessibility("quick-reply-1")?.disabled).toBe(true);
  expect(app.shows("conversation-surface-main")).toBe(true);
  expect(app.shows("composer-input")).toBe(false);
});

